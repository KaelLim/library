/**
 * 事件中樞：取代 dashboard 直接訂閱 Supabase Realtime。
 *
 * - server 行程（server.ts 啟動時呼叫 enableLocalDelivery()）：publishEvent 只在行程內派送 + 寫 buffer，
 *   由 SSE（routes/events.ts）轉給 dashboard；不再送 Supabase Realtime。
 * - 其他行程（CLI `npm run import`，未呼叫 enable）：維持舊行為，經 Supabase Realtime broadcast。
 *   server 行程的 ingress 會在有 SSE 訂閱者時訂閱同名 Realtime channel，把外部 producer 的事件接進來。
 *
 * topic 命名與舊 channel 相同：`import:{n}`、`audio:{n}`、`book-upload:{uuid}`、`image-replace:{uuid}`。
 */
import { createClient, type RealtimeChannel, type SupabaseClient } from '@supabase/supabase-js';
import WebSocket from 'ws';
import { getSupabase } from './supabase.js';

export interface HubEvent {
  id: number;
  event: string;
  payload: unknown;
}

export type HubListener = (evt: HubEvent) => void;

/** 每種 event 在每個 topic 的 buffer 上限 */
const BUFFER_LIMITS: Record<string, number> = {
  progress: 100,
  session_output: 300,
};
const DEFAULT_BUFFER_LIMIT = 100;
/** topic 最後一筆事件後多久整個清掉 */
export const TOPIC_TTL_MS = 30 * 60 * 1000;
const SWEEP_INTERVAL_MS = 60 * 1000;
/** 最後一個訂閱者離開後多久移除 ingress channel */
export const INGRESS_LINGER_MS = 60 * 1000;
const INGRESS_SUBSCRIBE_TIMEOUT_MS = 10_000;

/** task 專屬 topic：沒給 Last-Event-ID 時重送整個 buffer（解 202 後才訂閱的 race） */
const REPLAY_ALL_KINDS = new Set(['book-upload', 'image-replace']);

interface TopicState {
  /** event name → ring buffer（依 id 遞增） */
  buffers: Map<string, HubEvent[]>;
  listeners: Set<HubListener>;
  lastEventAt: number;
}

interface IngressState {
  channel: RealtimeChannel | null;
  removeTimer: NodeJS.Timeout | null;
}

let nextId = 1;
const topics = new Map<string, TopicState>();
const ingress = new Map<string, IngressState>();

let localDelivery = false;
let ingressFactory: (() => SupabaseClient) | null = null;
let ingressClient: SupabaseClient | null = null;
let sweepTimer: NodeJS.Timeout | null = null;

function getTopic(topic: string, create: true): TopicState;
function getTopic(topic: string, create: false): TopicState | undefined;
function getTopic(topic: string, create: boolean): TopicState | undefined {
  let t = topics.get(topic);
  if (!t && create) {
    t = { buffers: new Map(), listeners: new Set(), lastEventAt: Date.now() };
    topics.set(topic, t);
  }
  return t;
}

export interface EnableLocalDeliveryOptions {
  /**
   * 建立 Realtime ingress 用的獨立 client。預設以 SUPABASE_URL + SUPABASE_SERVICE_KEY 建立；
   * 傳 null 停用 ingress（測試用）。
   */
  ingressClientFactory?: (() => SupabaseClient) | null;
}

function defaultIngressFactory(): SupabaseClient {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_KEY;
  if (!url || !key) throw new Error('Missing SUPABASE_URL or SUPABASE_SERVICE_KEY');
  // 獨立 client：不可與 getSupabase() 共用（避免 removeChannel / channel 去重 / self:false 互相干擾）
  // realtime.transport：worker image 為 node:20，沒有全域 WebSocket；不指定時 realtime-js 連不上（channel TIMED_OUT）
  return createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
    realtime: { transport: WebSocket as never },
  });
}

/** server 行程啟動時呼叫：事件改在行程內派送，並啟用 Realtime ingress。 */
export function enableLocalDelivery(opts: EnableLocalDeliveryOptions = {}): void {
  localDelivery = true;
  ingressFactory = opts.ingressClientFactory === undefined ? defaultIngressFactory : opts.ingressClientFactory;
  if (!sweepTimer) {
    sweepTimer = setInterval(() => sweepExpiredTopics(), SWEEP_INTERVAL_MS);
    sweepTimer.unref();
  }
}

export function isLocalDelivery(): boolean {
  return localDelivery;
}

/**
 * 發佈事件。server 行程：行程內派送；其他行程：Supabase Realtime broadcast（未 subscribe 的 channel 走 HTTP）。
 */
export async function publishEvent(topic: string, event: string, payload: unknown): Promise<void> {
  if (localDelivery) {
    deliver(topic, event, payload);
    return;
  }
  const channel = getSupabase().channel(topic);
  await channel.send({ type: 'broadcast', event, payload });
}

/** 寫 buffer 並派送給目前的 listener。ingress 收到的外部事件也走這裡。 */
export function deliver(topic: string, event: string, payload: unknown): HubEvent {
  const t = getTopic(topic, true);
  const evt: HubEvent = { id: nextId++, event, payload };
  let buf = t.buffers.get(event);
  if (!buf) {
    buf = [];
    t.buffers.set(event, buf);
  }
  buf.push(evt);
  const limit = BUFFER_LIMITS[event] ?? DEFAULT_BUFFER_LIMIT;
  if (buf.length > limit) buf.splice(0, buf.length - limit);
  t.lastEventAt = Date.now();

  for (const listener of [...t.listeners]) {
    try {
      listener(evt);
    } catch (err) {
      console.error(`[EventHub] listener error on ${topic}:`, err);
    }
  }
  return evt;
}

function topicKind(topic: string): string {
  const i = topic.indexOf(':');
  return i === -1 ? topic : topic.slice(0, i);
}

/** buffer 中該 topic 的事件，依 id 排序 */
export function getBuffered(topic: string): HubEvent[] {
  const t = topics.get(topic);
  if (!t) return [];
  const all: HubEvent[] = [];
  for (const buf of t.buffers.values()) all.push(...buf);
  return all.sort((a, b) => a.id - b.id);
}

export interface SubscribeOptions {
  /** Last-Event-ID；有給 → 重送 id 大於它的事件 */
  lastEventId?: number;
}

/**
 * 訂閱 topic。依 replay 規則**同步**先把 buffer 事件送給 listener，之後接 live。
 * 回傳 unsubscribe（可重複呼叫）。
 */
export function subscribe(topic: string, listener: HubListener, opts: SubscribeOptions = {}): () => void {
  const t = getTopic(topic, true);

  let replay: HubEvent[] = [];
  if (opts.lastEventId !== undefined && Number.isFinite(opts.lastEventId)) {
    const after = opts.lastEventId;
    replay = getBuffered(topic).filter((e) => e.id > after);
  } else if (REPLAY_ALL_KINDS.has(topicKind(topic))) {
    replay = getBuffered(topic);
  }
  for (const evt of replay) {
    try {
      listener(evt);
    } catch (err) {
      console.error(`[EventHub] replay listener error on ${topic}:`, err);
    }
  }

  t.listeners.add(listener);
  // 訂閱者仍在時 topic 不過期
  t.lastEventAt = Math.max(t.lastEventAt, Date.now());
  if (t.listeners.size === 1) ingressAcquire(topic);

  let active = true;
  return () => {
    if (!active) return;
    active = false;
    const cur = topics.get(topic);
    if (!cur) return;
    cur.listeners.delete(listener);
    if (cur.listeners.size === 0) ingressRelease(topic);
  };
}

export function listenerCount(topic: string): number {
  return topics.get(topic)?.listeners.size ?? 0;
}

/** 清掉最後事件超過 TTL 且無訂閱者的 topic（每分鐘一次）。 */
export function sweepExpiredTopics(now = Date.now()): void {
  for (const [name, t] of topics) {
    if (t.listeners.size === 0 && now - t.lastEventAt > TOPIC_TTL_MS) topics.delete(name);
  }
}

// ---------------------------------------------------------------------------
// Realtime ingress（外部 producer，例如 CLI 匯入）
// ---------------------------------------------------------------------------

function getIngressClient(): SupabaseClient | null {
  if (!ingressFactory) return null;
  if (!ingressClient) {
    try {
      ingressClient = ingressFactory();
    } catch (err) {
      console.error('[EventHub] ingress client init failed:', err);
      ingressFactory = null;
      return null;
    }
  }
  return ingressClient;
}

function ingressAcquire(topic: string): void {
  if (!localDelivery) return;
  const existing = ingress.get(topic);
  if (existing) {
    if (existing.removeTimer) {
      clearTimeout(existing.removeTimer);
      existing.removeTimer = null;
    }
    return;
  }
  const client = getIngressClient();
  if (!client) return;

  const state: IngressState = { channel: null, removeTimer: null };
  ingress.set(topic, state);
  try {
    const channel = client
      .channel(topic)
      .on('broadcast', { event: '*' }, (msg: { event: string; payload?: unknown }) => {
        deliver(topic, msg.event, msg.payload);
      });
    state.channel = channel;
    const timer = setTimeout(() => {
      console.warn(`[EventHub] ingress subscribe timeout for ${topic}`);
    }, INGRESS_SUBSCRIBE_TIMEOUT_MS);
    timer.unref();
    channel.subscribe((status) => {
      if (status === 'SUBSCRIBED') {
        clearTimeout(timer);
      } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
        clearTimeout(timer);
        console.warn(`[EventHub] ingress ${status} for ${topic}`);
      }
    });
  } catch (err) {
    console.error(`[EventHub] ingress subscribe failed for ${topic}:`, err);
  }
}

function ingressRelease(topic: string): void {
  const state = ingress.get(topic);
  if (!state || state.removeTimer) return;
  state.removeTimer = setTimeout(() => {
    ingress.delete(topic);
    if (listenerCount(topic) > 0) {
      // 不應發生（acquire 會清 timer），保險起見重新掛上
      ingressAcquire(topic);
      return;
    }
    const client = ingressClient;
    if (client && state.channel) {
      // removeChannel 可能 reject 或同步丟（phoenix bug，見 session-streamer.ts cleanupChannel）
      try {
        Promise.resolve(client.removeChannel(state.channel)).catch((err) => {
          console.error(`[EventHub] removeChannel error (ignored) for ${topic}:`, err);
        });
      } catch (err) {
        console.error(`[EventHub] removeChannel error (ignored) for ${topic}:`, err);
      }
    }
  }, INGRESS_LINGER_MS);
  state.removeTimer.unref();
}

export function hasIngress(topic: string): boolean {
  return ingress.has(topic);
}

/** 測試用：重置所有狀態 */
export function __resetEventHubForTests(): void {
  for (const s of ingress.values()) if (s.removeTimer) clearTimeout(s.removeTimer);
  ingress.clear();
  topics.clear();
  nextId = 1;
  localDelivery = false;
  ingressFactory = null;
  ingressClient = null;
  if (sweepTimer) {
    clearInterval(sweepTimer);
    sweepTimer = null;
  }
}
