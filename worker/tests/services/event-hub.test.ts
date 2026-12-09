import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  __resetEventHubForTests,
  enableLocalDelivery,
  publishEvent,
  deliver,
  subscribe,
  listenerCount,
  getBuffered,
  sweepExpiredTopics,
  hasIngress,
  INGRESS_LINGER_MS,
  TOPIC_TTL_MS,
  type HubEvent,
} from '../../src/services/event-hub.js';
import { __setSupabaseForTests } from '../../src/services/supabase.js';

beforeEach(() => {
  __resetEventHubForTests();
  vi.useRealTimers();
});

function collect() {
  const got: HubEvent[] = [];
  return { got, fn: (e: HubEvent) => got.push(e) };
}

describe('event-hub local delivery', () => {
  it('publishEvent 在 local 模式派送給 listener，不呼叫 Supabase', async () => {
    const send = vi.fn();
    __setSupabaseForTests({ channel: () => ({ send }) } as any);
    enableLocalDelivery({ ingressClientFactory: null });
    const c = collect();
    subscribe('import:1', c.fn);
    await publishEvent('import:1', 'progress', { step: 'ai_parsing' });
    expect(c.got).toHaveLength(1);
    expect(c.got[0]).toMatchObject({ event: 'progress', payload: { step: 'ai_parsing' } });
    expect(send).not.toHaveBeenCalled();
  });

  it('非 local 模式（CLI）走 Supabase Realtime broadcast', async () => {
    const send = vi.fn().mockResolvedValue('ok');
    const channel = vi.fn(() => ({ send }));
    __setSupabaseForTests({ channel } as any);
    await publishEvent('import:7', 'progress', { step: 'x' });
    expect(channel).toHaveBeenCalledWith('import:7');
    expect(send).toHaveBeenCalledWith({ type: 'broadcast', event: 'progress', payload: { step: 'x' } });
  });

  it('id 全域遞增', () => {
    const a = deliver('import:1', 'progress', 1);
    const b = deliver('audio:2', 'progress', 2);
    expect(b.id).toBe(a.id + 1);
  });
});

describe('replay 規則', () => {
  beforeEach(() => enableLocalDelivery({ ingressClientFactory: null }));

  it('import / audio：沒給 Last-Event-ID 不重送', () => {
    deliver('import:1', 'progress', 'old');
    deliver('audio:2', 'progress', 'old');
    const a = collect();
    const b = collect();
    subscribe('import:1', a.fn);
    subscribe('audio:2', b.fn);
    expect(a.got).toEqual([]);
    expect(b.got).toEqual([]);
  });

  it('book-upload / image-replace：沒給 Last-Event-ID 重送整個 buffer（依 id 排序）', () => {
    const t1 = 'book-upload:11111111-1111-1111-1111-111111111111';
    const t2 = 'image-replace:22222222-2222-2222-2222-222222222222';
    deliver(t1, 'progress', 'a');
    deliver(t1, 'progress', 'b');
    deliver(t2, 'progress', 'c');
    const a = collect();
    const b = collect();
    subscribe(t1, a.fn);
    subscribe(t2, b.fn);
    expect(a.got.map((e) => e.payload)).toEqual(['a', 'b']);
    expect(b.got.map((e) => e.payload)).toEqual(['c']);
  });

  it('Last-Event-ID：只重送 id 更大的事件（跨 event 類型依 id 排序）', () => {
    const e1 = deliver('import:3', 'progress', 'p1');
    deliver('import:3', 'session_output', 's1');
    deliver('import:3', 'progress', 'p2');
    const c = collect();
    subscribe('import:3', c.fn, { lastEventId: e1.id });
    expect(c.got.map((e) => [e.event, e.payload])).toEqual([
      ['session_output', 's1'],
      ['progress', 'p2'],
    ]);
  });

  it('replay 之後接 live', () => {
    const t = 'book-upload:33333333-3333-3333-3333-333333333333';
    deliver(t, 'progress', 'old');
    const c = collect();
    subscribe(t, c.fn);
    deliver(t, 'progress', 'new');
    expect(c.got.map((e) => e.payload)).toEqual(['old', 'new']);
  });
});

describe('buffer 與清理', () => {
  beforeEach(() => enableLocalDelivery({ ingressClientFactory: null }));

  it('progress 上限 100、session_output 上限 300', () => {
    for (let i = 0; i < 150; i++) deliver('import:9', 'progress', i);
    for (let i = 0; i < 350; i++) deliver('import:9', 'session_output', i);
    const buf = getBuffered('import:9');
    expect(buf.filter((e) => e.event === 'progress')).toHaveLength(100);
    expect(buf.filter((e) => e.event === 'session_output')).toHaveLength(300);
    expect(buf.find((e) => e.event === 'progress')!.payload).toBe(50);
  });

  it('unsubscribe 移除 listener 且可重複呼叫', () => {
    const c = collect();
    const off = subscribe('import:4', c.fn);
    expect(listenerCount('import:4')).toBe(1);
    off();
    off();
    expect(listenerCount('import:4')).toBe(0);
    deliver('import:4', 'progress', 'x');
    expect(c.got).toEqual([]);
  });

  it('topic 最後事件 30 分鐘後（無訂閱者）被清掉', () => {
    deliver('import:5', 'progress', 'x');
    sweepExpiredTopics(Date.now() + TOPIC_TTL_MS - 1000);
    expect(getBuffered('import:5')).toHaveLength(1);
    sweepExpiredTopics(Date.now() + TOPIC_TTL_MS + 1000);
    expect(getBuffered('import:5')).toHaveLength(0);
  });

  it('listener 丟錯不影響其他 listener', () => {
    const c = collect();
    subscribe('import:6', () => {
      throw new Error('boom');
    });
    subscribe('import:6', c.fn);
    deliver('import:6', 'progress', 'ok');
    expect(c.got).toHaveLength(1);
  });
});

describe('Realtime ingress（mock realtime）', () => {
  function fakeRealtime() {
    const handlers = new Map<string, (m: { event: string; payload: unknown }) => void>();
    const removeChannel = vi.fn().mockResolvedValue('ok');
    const channelFn = vi.fn((topic: string) => {
      const ch: any = {
        topic,
        on: (_type: string, _filter: unknown, cb: (m: any) => void) => {
          handlers.set(topic, cb);
          return ch;
        },
        subscribe: (cb: (s: string) => void) => {
          cb('SUBSCRIBED');
          return ch;
        },
      };
      return ch;
    });
    return { client: { channel: channelFn, removeChannel } as any, handlers, channelFn, removeChannel };
  }

  it('第一個訂閱者連上時訂閱 Realtime，外部 broadcast 會派送給 listener', () => {
    const rt = fakeRealtime();
    enableLocalDelivery({ ingressClientFactory: () => rt.client });
    const c = collect();
    subscribe('import:42', c.fn);
    subscribe('import:42', () => {});
    expect(rt.channelFn).toHaveBeenCalledTimes(1);
    expect(rt.channelFn).toHaveBeenCalledWith('import:42');
    rt.handlers.get('import:42')!({ event: 'progress', payload: { step: 'ai_parsing' } });
    expect(c.got).toHaveLength(1);
    expect(c.got[0]).toMatchObject({ event: 'progress', payload: { step: 'ai_parsing' } });
  });

  it('refcount 歸零 60s 後 removeChannel；期間重新訂閱則保留', () => {
    vi.useFakeTimers();
    const rt = fakeRealtime();
    enableLocalDelivery({ ingressClientFactory: () => rt.client });
    const off1 = subscribe('import:43', () => {});
    off1();
    vi.advanceTimersByTime(INGRESS_LINGER_MS / 2);
    const off2 = subscribe('import:43', () => {});
    vi.advanceTimersByTime(INGRESS_LINGER_MS * 2);
    expect(rt.removeChannel).not.toHaveBeenCalled();
    expect(rt.channelFn).toHaveBeenCalledTimes(1);
    off2();
    vi.advanceTimersByTime(INGRESS_LINGER_MS + 10);
    expect(rt.removeChannel).toHaveBeenCalledTimes(1);
    expect(hasIngress('import:43')).toBe(false);
  });

  it('ingress client 建立失敗只 log，本地事件照常', () => {
    enableLocalDelivery({
      ingressClientFactory: () => {
        throw new Error('no env');
      },
    });
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const c = collect();
    subscribe('import:44', c.fn);
    deliver('import:44', 'progress', 'local');
    expect(c.got).toHaveLength(1);
    err.mockRestore();
  });
});
