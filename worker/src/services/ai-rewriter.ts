import { runSessionWithStreaming } from './session-streamer.js';
import { loadSkillSystemPrompt } from './skill-loader.js';
import { parseAiJson } from './ai-json.js';
import { ensureImagesPreserved } from './markdown-images.js';

export interface RewrittenArticle {
  title: string;
  /** 模型漏給時改由 generateDescription 補；補也失敗則為 null（之後可用批次補摘要） */
  description: string | null;
  content: string;
  /** 改寫實際使用的模型（audit 用） */
  model: string | null;
}

export async function rewriteForDigital(
  originalTitle: string,
  originalContent: string,
  weeklyId: number,
  categoryName: string
): Promise<RewrittenArticle> {
  const systemPrompt = await loadSkillSystemPrompt('rewrite-for-digital');

  const userPrompt = `請將以下週報原稿改寫為數位版內容。

## 分類
${categoryName}

只輸出 JSON 格式：
{
  "title": "改寫後的標題",
  "description": "50-100字的文章摘要，適合用於 meta description 和社群分享",
  "content": "改寫後的 markdown 內容"
}

不要有其他文字。

---

## 原稿標題
${originalTitle}

## 原稿內容
${originalContent}`;

  const { text: resultText, model } = await runSessionWithStreaming(userPrompt, {
    weeklyId,
    systemPrompt,
    logTag: 'rewrite-for-digital',
  });

  if (!resultText) {
    throw new Error('No result from AI');
  }

  let raw: { title?: unknown; description?: unknown; content?: unknown };
  try {
    raw = parseAiJson(resultText);
  } catch (e) {
    console.error('[AI Rewriter] JSON parse failed. AI response preview (first 500 chars):');
    console.error(resultText.substring(0, 500));
    console.error('[AI Rewriter] AI response tail (last 200 chars):');
    console.error(resultText.substring(Math.max(0, resultText.length - 200)));
    throw new Error(`Failed to parse AI rewrite response as JSON: ${e instanceof Error ? e.message : e}`);
  }

  const title = typeof raw.title === 'string' ? raw.title.trim() : '';
  const rawContent = typeof raw.content === 'string' ? raw.content.trim() : '';
  if (!title || !rawContent) {
    throw new Error('AI rewrite response missing required fields: title, content');
  }

  const { content, restored } = ensureImagesPreserved(originalContent, rawContent);
  if (restored > 0) {
    console.log(`[AI Rewriter] 補回 ${restored} 張遺漏圖片（以 URL 比對）`);
  }

  let description = typeof raw.description === 'string' ? sanitizeDescription(raw.description) : '';
  if (!description) {
    console.warn(`[AI Rewriter] 改寫結果缺少 description，改用 generate-description 補產生：${title.slice(0, 40)}`);
    try {
      description = await generateDescription(title, content, categoryName);
    } catch (err) {
      console.error('[AI Rewriter] 補產生 description 失敗，先留空（可用批次補摘要）：', err);
    }
  }

  return { title, description: description || null, content, model };
}

/**
 * 清理摘要輸出（純函式）：去掉 code fence、「摘要：」類前綴、成對引號、markdown 粗體，換行併成一行。
 */
export function sanitizeDescription(raw: string): string {
  let s = raw.trim();
  const fence = s.match(/^```[a-zA-Z]*\s*\n?([\s\S]*?)\n?\s*```$/);
  if (fence) s = fence[1].trim();
  s = s.replace(/^(?:摘要|描述|description)\s*[:：]\s*/i, '');
  s = s.replace(/\*\*/g, '');
  s = s.replace(/([A-Za-z0-9])\s*\n+\s*(?=[A-Za-z0-9])/g, '$1 '); // 英文單字間換行 → 空白
  s = s.replace(/\s*\n+\s*/g, '');
  const pairs: Array<[string, string]> = [['"', '"'], ["'", "'"], ['「', '」'], ['『', '』'], ['“', '”'], ['‘', '’']];
  for (const [open, close] of pairs) {
    if (s.length >= 2 && s.startsWith(open) && s.endsWith(close)) {
      const inner = s.slice(open.length, s.length - close.length);
      // 只剝「整段被包住」的情況；「A」與「B」這種內文引用不動
      if (!inner.includes(open) && !inner.includes(close)) s = inner.trim();
      break;
    }
  }
  return s.trim();
}

/**
 * 產生文章摘要。清理後為空字串時丟錯（不回傳 ''：DB 補摘要只撈 description IS NULL）。
 */
export async function generateDescription(
  title: string,
  content: string,
  categoryName: string,
  weeklyId = 0
): Promise<string> {
  const systemPrompt = await loadSkillSystemPrompt('generate-description');

  const userPrompt = `## 分類
${categoryName}

## 文章標題
${title}

## 文章內容
${content.substring(0, 2000)}`;

  const { text: resultText } = await runSessionWithStreaming(userPrompt, {
    weeklyId,
    systemPrompt,
    logTag: 'generate-description',
  });

  const description = sanitizeDescription(resultText || '');
  if (!description) {
    throw new Error('AI returned empty description');
  }
  return description;
}
