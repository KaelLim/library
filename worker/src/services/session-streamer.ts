import { query } from '@anthropic-ai/claude-agent-sdk';
import { getSupabase } from './supabase.js';
import { checkAiTimeout, resolveTimeoutConfig } from './ai-timeout.js';
import type { RealtimeChannel } from '@supabase/supabase-js';
import { isLocalDelivery, publishEvent } from './event-hub.js';

// 原本 import '../server.js' 的 updateAiActivity（已是 no-op）。不可再 import server.js：
// CLI（npm run import）經 worker.ts → ai-parser → 本檔載入時會連帶啟動整個 HTTP server 並
// enableLocalDelivery()，導致 CLI 的進度事件只在 CLI 行程內派送、dashboard 收不到。
function updateAiActivity(): void {}

// Type definitions for Claude Agent SDK query messages
interface QueryStreamEvent {
  type: 'stream_event';
  event: {
    type: string;
    delta?: { type: string; text?: string };
  };
}

interface QueryResult {
  type: 'result';
  subtype: string; // 'success' | 'error_*'
  result?: string;
  stop_reason?: string | null;
}

type QueryMessage = QueryStreamEvent | QueryResult | { type: string };

export interface SessionStreamOptions {
  weeklyId: number;
  model?: string; // 預設 DEFAULT_MODEL
  allowedTools?: string[];
  maxTurns?: number; // Claude 最多來回幾次，預設 1
  chunkSize?: number; // 每多少字元廣播一次，預設 100
  systemPrompt?: string; // NEW — custom system prompt (skill body)
  logTag?: string; // NEW — e.g. 'parse-weekly'; prefixed to console logs
  effort?: EffortLevel; // 思考深度，預設 DEFAULT_EFFORT
}

export type EffortLevel = 'low' | 'medium' | 'high' | 'xhigh' | 'max';
// 'opus' 是 alias，自動對應現行最新 Opus（不寫死版本號）；帳號預設模型可能是 Sonnet，品質優先故明確指定。
export const DEFAULT_MODEL = 'opus';
// 匯入的 AI 步驟（解析、改寫、摘要）以 medium 兼顧品質與速度；個別呼叫可覆寫。
export const DEFAULT_EFFORT: EffortLevel = 'medium';

export interface SessionResult {
  text: string;
  /** 實際使用的模型（取自 SDK system/init 訊息）；取不到時為 null */
  model: string | null;
}

export interface SessionMessage {
  type: 'user' | 'assistant' | 'system';
  message?: {
    content?: string;
  };
  timestamp?: string;
}

// 快取 channel 避免重複建立/銷毀導致的訂閱問題
const channelCache = new Map<number, RealtimeChannel>();

/**
 * 取得或建立指定 weeklyId 的 channel
 */
async function getOrCreateChannel(weeklyId: number, logTag?: string): Promise<RealtimeChannel> {
  const logPrefix = logTag ? `[Query:${logTag}]` : '[Query]';
  const existing = channelCache.get(weeklyId);
  if (existing) {
    return existing;
  }

  const channel = getSupabase().channel(`import:${weeklyId}`);

  await new Promise<void>((resolve) => {
    const timeout = setTimeout(() => {
      console.log(`${logPrefix} Channel subscribe timeout for weekly ${weeklyId}, proceeding with REST fallback`);
      resolve();
    }, 5000);

    channel.subscribe((status) => {
      if (status === 'SUBSCRIBED') {
        clearTimeout(timeout);
        console.log(`${logPrefix} Channel subscribed for weekly ${weeklyId}`);
        resolve();
      } else if (status === 'CHANNEL_ERROR') {
        clearTimeout(timeout);
        console.log(`${logPrefix} Channel error for weekly ${weeklyId}, proceeding with REST fallback`);
        resolve();
      }
    });
  });

  channelCache.set(weeklyId, channel);
  return channel;
}

/**
 * 清除指定 weeklyId 的 channel（匯入完成後呼叫）
 */
export async function cleanupChannel(weeklyId: number, logTag?: string): Promise<void> {
  const logPrefix = logTag ? `[Query:${logTag}]` : '[Query]';
  // server 行程（local delivery）不建 Realtime channel → no-op
  if (isLocalDelivery()) return;
  const channel = channelCache.get(weeklyId);
  if (channel) {
    try {
      await getSupabase().removeChannel(channel);
    } catch (err) {
      // @supabase/realtime-js 的 phoenix socket adapter 在某些狀況會丟
      // `connToClose.close is not a function`，吞掉避免整個 worker crash
      console.error(`${logPrefix} removeChannel error (ignored):`, err);
    }
    channelCache.delete(weeklyId);
    console.log(`${logPrefix} Channel cleaned up for weekly ${weeklyId}`);
  }
}

/**
 * 執行 Claude query 並即時串流輸出到 Supabase channel
 * 使用 includePartialMessages: true 取得 token-level streaming
 */
export async function runSessionWithStreaming(
  prompt: string,
  options: SessionStreamOptions
): Promise<SessionResult> {
  const {
    weeklyId,
    model = DEFAULT_MODEL,
    allowedTools = [],
    maxTurns = 1,
    chunkSize = 100,
    systemPrompt,
    logTag,
    effort = DEFAULT_EFFORT,
  } = options;
  let resolvedModel: string | null = null;
  const logPrefix = logTag ? `[Query:${logTag}]` : '[Query]';

  // server 行程：經 event hub（SSE）派送；CLI 行程：取得或建立 Realtime channel（使用快取避免重複建立）
  const local = isLocalDelivery();
  const channel = local ? null : await getOrCreateChannel(weeklyId, logTag);

  // 廣播函數
  const broadcast = async (data: SessionMessage) => {
    const payload = { data, timestamp: new Date().toISOString() };
    try {
      if (!channel) {
        await publishEvent(`import:${weeklyId}`, 'session_output', payload);
        return;
      }
      await channel.send({
        type: 'broadcast',
        event: 'session_output',
        payload,
      });
    } catch (err) {
      console.error(`${logPrefix} Broadcast error:`, err);
    }
  };

  // 建立 async generator 來發送 prompt
  async function* generateMessages() {
    yield {
      type: 'user' as const,
      message: {
        role: 'user' as const,
        content: prompt,
      },
    };
  }

  let result = '';
  let fullText = '';
  let accumulatedText = '';
  let streamEventCount = 0;
  // 逾時分兩段：首個內容 token 前用較寬鬆預算（thinking + 長輸入 prefill 較慢），之後用較緊的
  // idle 上限。見 ai-timeout.ts 說明。可用 AI_FIRST_TOKEN_TIMEOUT_MS / AI_IDLE_TIMEOUT_MS 覆蓋。
  const timeoutConfig = resolveTimeoutConfig(process.env);
  let lastActivityTime = Date.now();
  let sawFirstContent = false;

  try {
    console.log(`${logPrefix} Starting with prompt length:`, prompt.length);
    updateAiActivity();

    // 廣播開始
    await broadcast({
      type: 'system',
      message: { content: 'AI 處理開始' },
      timestamp: new Date().toISOString(),
    });

    // 使用 query() 進行串流，啟用 includePartialMessages
    for await (const msg of query({
      prompt: generateMessages() as any,
      options: {
        model,
        allowedTools,
        maxTurns,
        includePartialMessages: true, // 關鍵！啟用 token-level streaming
        // ── Tool-free：這幾個步驟都是「輸入→JSON/文字」的純生成，不需任何工具。
        // allowedTools:[] 只是「不預先核准」（權限層），工具仍在 context → 模型仍會 tool_use
        // → maxTurns:1 撞 error_max_turns。必須從「可用性層」把工具移出 context：
        disallowedTools: ['*'], // 封鎖所有工具（含 claude.ai 連接器帶進來的 MCP 工具）
        mcpServers: {}, // 不掛任何 MCP
        settingSources: [], // 不載入 user/project 的 .claude 設定（skill 由我們手動當 systemPrompt 傳）
        // display:'summarized' 讓 extended thinking 期間持續吐 thinking_delta，
        // 避免長 thinking 的靜默期把兩層看門狗（本檔 + SDK CLAUDE_STREAM_IDLE_TIMEOUT_MS）觸發。
        thinking: { type: 'adaptive', display: 'summarized' },
        effort,
        // SDK 自身的 idle/總請求逾時預設 5min/10min，拉高到與 first-token 預算對齊，
        // 讓真正需要長 thinking 的解析不被 SDK 傳輸層先砍。
        env: {
          ...process.env,
          CLAUDE_STREAM_IDLE_TIMEOUT_MS: process.env.CLAUDE_STREAM_IDLE_TIMEOUT_MS ?? '600000', // 10 分鐘
          API_TIMEOUT_MS: process.env.API_TIMEOUT_MS ?? '900000', // 15 分鐘總請求上限，留 first-token 後輸出空間
          ENABLE_CLAUDEAI_MCP_SERVERS: process.env.ENABLE_CLAUDEAI_MCP_SERVERS ?? 'false', // 關掉 claude.ai OAuth 連接器工具
        },
        ...(systemPrompt ? { systemPrompt } : {}),
      },
    })) {
      // Check timeout：首個內容 token 前用 first-token 預算，之後用 idle 上限
      const timeoutError = checkAiTimeout(Date.now(), lastActivityTime, sawFirstContent, timeoutConfig);
      if (timeoutError) {
        throw new Error(timeoutError);
      }

      // 處理 stream_event (partial messages - token level)
      const message = msg as QueryMessage;
      lastActivityTime = Date.now();

      // 一次性記錄實際可用的工具，確認 tool-free 生效（正式機 log 應為 []）
      if ((message as { type?: string; subtype?: string }).type === 'system' &&
          (message as { subtype?: string }).subtype === 'init') {
        console.log(`${logPrefix} init available tools:`, JSON.stringify((message as { tools?: unknown }).tools ?? []));
        const initModel = (message as { model?: unknown }).model;
        if (typeof initModel === 'string' && initModel) {
          resolvedModel = initModel;
          console.log(`${logPrefix} model:`, initModel);
        }
      }
      updateAiActivity();
      if (message.type === 'stream_event') {
        streamEventCount++;
        const event = (message as QueryStreamEvent).event;

        // content_block_delta 包含實際的 text delta
        if (event?.type === 'content_block_delta') {
          const delta = event.delta;
          if (delta?.type === 'text_delta' && delta?.text) {
            sawFirstContent = true; // 收到第一個內容 token 後改用較緊的 idle 上限
            fullText += delta.text;
            accumulatedText += delta.text;

            // 累積到指定大小就廣播
            if (accumulatedText.length >= chunkSize) {
              await broadcast({
                type: 'assistant',
                message: { content: accumulatedText },
                timestamp: new Date().toISOString(),
              });
              accumulatedText = '';
            }
          }
        }
      }

      // 處理結果
      if (message.type === 'result') {
        // 廣播剩餘的文字
        if (accumulatedText) {
          await broadcast({
            type: 'assistant',
            message: { content: accumulatedText },
            timestamp: new Date().toISOString(),
          });
        }

        const resultMsg = message as QueryResult;
        console.log(`${logPrefix} Result subtype:`, resultMsg.subtype);
        console.log(`${logPrefix} Stream events:`, streamEventCount);

        if (resultMsg.stop_reason === 'max_tokens') {
          // 輸出被長度上限截斷：JSON 必然不完整，明確告知而不是留給下游籠統的 parse error
          throw new Error(`AI 輸出超過長度上限被截斷（stop_reason=max_tokens，已輸出 ${fullText.length} 字元）`);
        }
        if (resultMsg.subtype === 'success') {
          result = resultMsg.result || fullText;
          console.log(
            `${logPrefix} Success, result length:`,
            result?.length || 0,
            resultMsg.result ? '(from result)' : '(fallback to streamed text)'
          );
        } else {
          throw new Error(`Query failed: ${JSON.stringify(message)}`);
        }
      }
    }

    console.log(`${logPrefix} Completed`);
  } catch (error) {
    console.error(`${logPrefix} Error:`, error);
    throw error;
  } finally {
    // 廣播結束（不在這裡清理 channel，由 cleanupChannel() 統一處理）
    await broadcast({
      type: 'system',
      message: { content: 'AI 處理完成' },
      timestamp: new Date().toISOString(),
    });
  }

  return { text: result, model: resolvedModel };
}
