import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';


import { __setSupabaseForTests } from '../../src/services/supabase.js';
import { makeFakeSupabase, opArgs, type QueryCall, type QueryResult } from '../helpers/fake-supabase.js';
import { weeklyRoutes } from '../../src/routes/weekly.js';
import { articleRoutes } from '../../src/routes/articles.js';
import { bookRoutes } from '../../src/routes/books.js';
import { logRoutes } from '../../src/routes/logs.js';

const AUTH = { authorization: 'Bearer data-ok' };
let handler: (c: QueryCall) => QueryResult = () => ({ data: [], error: null });
const storageLists: Record<string, { name: string; id: string | null }[]> = {};
const removed: string[][] = [];

const fake = makeFakeSupabase({
  users: { 'data-ok': { email: 'ed@example.org', is_active: true } },
  query: (c) => handler(c),
  storage: {
    list: (_b, prefix, o: any) => ({ data: (storageLists[prefix] ?? []).slice(o.offset, o.offset + o.limit), error: null }),
    remove: (_b, paths) => {
      removed.push(paths);
      return { data: paths, error: null };
    },
  },
});

let app: FastifyInstance;
beforeAll(async () => {
  __setSupabaseForTests(fake.client);
  app = Fastify();
  await app.register(articleRoutes);
  await app.register(bookRoutes, { prefix: '/books' });
  await app.register(weeklyRoutes, { prefix: '/weekly' });
  await app.register(logRoutes, { prefix: '/logs' });
  await app.ready();
});
afterAll(() => app.close());
beforeEach(() => {
  fake.calls.length = 0;
  removed.length = 0;
  for (const k of Object.keys(storageLists)) delete storageLists[k];
});

const auditInserts = () => fake.calls.filter((c) => c.table === 'audit_logs' && opArgs(c, 'insert'));

describe('weekly', () => {
  it('GET /weekly：article_count 分頁抓到盡（不被 1000 截斷）', async () => {
    handler = (c) => {
      if (c.table === 'weekly') return { data: [{ week_number: 2 }, { week_number: 1 }], error: null };
      if (c.table === 'articles') {
        const [from] = opArgs(c, 'range') as [number, number];
        // 共 1500 筆 docs 文章：1200 屬第 2 期、300 屬第 1 期
        const total = 1500;
        const rows = [];
        for (let i = from; i < Math.min(from + 1000, total); i++) rows.push({ weekly_id: i < 1200 ? 2 : 1 });
        return { data: rows, error: null };
      }
      return { data: [], error: null };
    };
    const res = await app.inject({ method: 'GET', url: '/weekly', headers: AUTH });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual([
      { week_number: 2, article_count: 1200 },
      { week_number: 1, article_count: 300 },
    ]);
  });

  it('GET /weekly?status=bad → 400；GET /weekly/abc → 400', async () => {
    expect((await app.inject({ method: 'GET', url: '/weekly?status=bad', headers: AUTH })).statusCode).toBe(400);
    expect((await app.inject({ method: 'GET', url: '/weekly/abc', headers: AUTH })).statusCode).toBe(400);
  });

  it('GET /weekly/next-number：空表 1、否則 max+1', async () => {
    handler = () => ({ data: [], error: null });
    expect((await app.inject({ method: 'GET', url: '/weekly/next-number', headers: AUTH })).json()).toEqual({ week_number: 1 });
    handler = () => ({ data: [{ week_number: 124 }], error: null });
    expect((await app.inject({ method: 'GET', url: '/weekly/next-number', headers: AUTH })).json()).toEqual({ week_number: 125 });
  });

  it('GET /weekly/:id 不存在 → 404 NOT_FOUND', async () => {
    handler = () => ({ data: null, error: null });
    const res = await app.inject({ method: 'GET', url: '/weekly/99', headers: AUTH });
    expect(res.statusCode).toBe(404);
    expect(res.json().error).toBe('NOT_FOUND');
  });

  it('PATCH /weekly/:id：body 驗證 + 寫 audit（update）', async () => {
    expect(
      (await app.inject({ method: 'PATCH', url: '/weekly/5', headers: AUTH, payload: { status: 'bogus' } })).statusCode,
    ).toBe(400);

    handler = (c) => {
      if (c.table === 'weekly' && opArgs(c, 'update')) {
        return { data: { week_number: 5, status: 'published', publish_date: '2026-12-10' }, error: null };
      }
      if (c.table === 'weekly') return { data: { week_number: 5, status: 'draft', publish_date: null }, error: null };
      return { data: null, error: null };
    };
    const res = await app.inject({
      method: 'PATCH',
      url: '/weekly/5',
      headers: AUTH,
      // 多餘欄位（fastify ajv removeAdditional）會被剝掉，不會寫進 DB
      payload: { status: 'published', publish_date: '2026-12-10', import_step: 'x' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ week_number: 5, status: 'published', publish_date: '2026-12-10' });
    const upd = fake.calls.find((c) => c.table === 'weekly' && opArgs(c, 'update'))!;
    expect(opArgs(upd, 'update')![0]).toMatchObject({ status: 'published', publish_date: '2026-12-10' });
    expect(Object.keys(opArgs(upd, 'update')![0] as object).sort()).toEqual(['publish_date', 'status', 'updated_at']);
    const [audit] = auditInserts();
    expect(opArgs(audit, 'insert')![0]).toMatchObject({
      user_email: 'ed@example.org',
      action: 'update',
      table_name: 'weekly',
      record_id: 5,
      old_data: { status: 'draft', publish_date: null },
      new_data: { status: 'published', publish_date: '2026-12-10' },
    });
  });

  it('DELETE /weekly/:id：遞迴清 Storage + 刪列 + audit', async () => {
    storageLists['articles/7'] = [
      { name: 'original.md', id: 'f1' },
      { name: 'images', id: null },
      { name: 'mp3', id: null },
    ];
    storageLists['articles/7/images'] = [
      { name: '1-1-1.jpg', id: 'f2' },
      { name: 'nested', id: null },
    ];
    storageLists['articles/7/images/nested'] = [{ name: 'z.png', id: 'f3' }];
    storageLists['articles/7/mp3'] = [{ name: '1.mp3', id: 'f4' }];
    handler = (c) => {
      if (c.table === 'weekly' && !opArgs(c, 'delete')) {
        return { data: { week_number: 7, status: 'draft', publish_date: null }, error: null };
      }
      return { data: null, error: null };
    };
    const res = await app.inject({ method: 'DELETE', url: '/weekly/7', headers: AUTH });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ success: true, removed_files: 4 });
    expect(removed.flat().sort()).toEqual(
      ['articles/7/original.md', 'articles/7/images/1-1-1.jpg', 'articles/7/images/nested/z.png', 'articles/7/mp3/1.mp3'].sort(),
    );
    expect(fake.calls.some((c) => c.table === 'weekly' && opArgs(c, 'delete'))).toBe(true);
    expect(opArgs(auditInserts()[0], 'insert')![0]).toMatchObject({
      action: 'delete',
      table_name: 'weekly',
      record_id: 7,
      metadata: { removed_files: 4 },
    });
  });
});

describe('articles', () => {
  it('GET /articles 需 weekly_id；查詢鏈與原 dashboard 相同', async () => {
    expect((await app.inject({ method: 'GET', url: '/articles', headers: AUTH })).statusCode).toBe(400);
    handler = () => ({ data: [{ id: 1 }], error: null });
    const res = await app.inject({ method: 'GET', url: '/articles?weekly_id=3&platform=docs&category_id=2', headers: AUTH });
    expect(res.json()).toEqual([{ id: 1 }]);
    const c = fake.calls.find((x) => x.table === 'articles')!;
    expect(opArgs(c, 'select')).toEqual(['*, category(*)']);
    expect(c.ops.filter((o) => o.m === 'eq').map((o) => o.args)).toEqual([
      ['weekly_id', 3],
      ['platform', 'docs'],
      ['category_id', 2],
    ]);
  });

  it('GET /articles/counts → { category_id: n }', async () => {
    handler = () => ({ data: [{ category_id: 1 }, { category_id: 1 }, { category_id: 4 }], error: null });
    const res = await app.inject({ method: 'GET', url: '/articles/counts?weekly_id=3&platform=digital', headers: AUTH });
    expect(res.json()).toEqual({ '1': 2, '4': 1 });
    expect((await app.inject({ method: 'GET', url: '/articles/counts?weekly_id=3', headers: AUTH })).statusCode).toBe(400);
  });

  it('GET /articles/:id 不存在 → 404 ARTICLE_NOT_FOUND', async () => {
    handler = () => ({ data: null, error: null });
    const res = await app.inject({ method: 'GET', url: '/articles/9', headers: AUTH });
    expect(res.statusCode).toBe(404);
    expect(res.json().error).toBe('ARTICLE_NOT_FOUND');
  });

  it('PATCH /articles/:id：空 body 400、audit 不存全文', async () => {
    expect((await app.inject({ method: 'PATCH', url: '/articles/9', headers: AUTH, payload: {} })).statusCode).toBe(400);
    handler = (c) => {
      if (c.table === 'articles' && opArgs(c, 'update')) {
        return { data: { id: 9, title: 'new', content: 'abcdef' }, error: null };
      }
      if (c.table === 'articles') return { data: { id: 9, weekly_id: 3, platform: 'docs', title: 'old', content: 'abc' }, error: null };
      return { data: null, error: null };
    };
    const res = await app.inject({ method: 'PATCH', url: '/articles/9', headers: AUTH, payload: { title: 'new', content: 'abcdef' } });
    expect(res.statusCode).toBe(200);
    expect(opArgs(auditInserts()[0], 'insert')![0]).toEqual({
      user_email: 'ed@example.org',
      action: 'update',
      table_name: 'articles',
      record_id: 9,
      old_data: { title: 'old' },
      new_data: { title: 'new' },
      metadata: { weekly_id: 3, platform: 'docs', content_changed: true, old_length: 3, new_length: 6 },
    });
  });
});

describe('books', () => {
  it('GET /books → { success, books, total }，limit 上限 100', async () => {
    handler = () => ({ data: [{ id: 1 }], error: null, count: 42 });
    const res = await app.inject({ method: 'GET', url: '/books?limit=500&offset=10', headers: AUTH });
    expect(res.json()).toEqual({ success: true, books: [{ id: 1 }], total: 42 });
    const c = fake.calls.find((x) => x.table === 'books')!;
    expect(opArgs(c, 'range')).toEqual([10, 109]);
    expect(opArgs(c, 'order')).toEqual(['publish_date', { ascending: false }]);
  });

  it('GET /books/counts：每個分類都有 key', async () => {
    handler = (c) => {
      if (c.table === 'books_category') return { data: [{ id: 1 }, { id: 2 }], error: null };
      const eq = opArgs(c, 'eq');
      return { data: null, error: null, count: eq ? (eq[1] === 1 ? 5 : 0) : 5 };
    };
    const res = await app.inject({ method: 'GET', url: '/books/counts', headers: AUTH });
    expect(res.json()).toEqual({ all: 5, '1': 5, '2': 0 });
  });

  it('DELETE /books/:id：不存在 404、成功寫 audit', async () => {
    handler = () => ({ data: null, error: null });
    expect((await app.inject({ method: 'DELETE', url: '/books/4', headers: AUTH })).statusCode).toBe(404);
    handler = (c) =>
      c.table === 'books' && !opArgs(c, 'delete')
        ? { data: { id: 4, title: 'T', book_id: 'u', pdf_path: 'books/u.pdf', thumbnail_url: '/t' }, error: null }
        : { data: null, error: null };
    const res = await app.inject({ method: 'DELETE', url: '/books/4', headers: AUTH });
    expect(res.json()).toEqual({ success: true, message: 'Book deleted' });
    expect(opArgs(auditInserts()[0], 'insert')![0]).toMatchObject({
      action: 'delete',
      table_name: 'books',
      record_id: 4,
      old_data: { title: 'T', book_id: 'u', pdf_path: 'books/u.pdf', thumbnail_url: '/t' },
    });
  });

  it('DELETE /books/:id：查詢錯誤 → 500（不誤報 404）', async () => {
    handler = () => ({ data: null, error: { message: 'connection refused' } });
    const res = await app.inject({ method: 'DELETE', url: '/books/4', headers: AUTH });
    expect(res.statusCode).toBe(500);
  });

  it('PUT /books/:id：只寫入白名單欄位（mass-assignment 防護），500 不外洩 DB 訊息', async () => {
    handler = (c) => (c.table === 'books' ? { data: { id: 4, title: 'New' }, error: null } : { data: null, error: null });
    const res = await app.inject({
      method: 'PUT',
      url: '/books/4',
      headers: AUTH,
      payload: { title: 'New', turn_page: 'right', id: 99, book_id: 'evil', pdf_path: 'x', hits: 1e9, created_at: '2000-01-01' },
    });
    expect(res.statusCode).toBe(200);
    const upd = fake.calls.find((c) => c.table === 'books' && opArgs(c, 'update'))!;
    expect(Object.keys(opArgs(upd, 'update')![0] as object).sort()).toEqual(['title', 'turn_page', 'updated_at']);

    expect((await app.inject({ method: 'PUT', url: '/books/4', headers: AUTH, payload: { turn_page: 'up' } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'PUT', url: '/books/abc', headers: AUTH, payload: { title: 'x' } })).statusCode).toBe(400);

    handler = () => ({ data: null, error: { message: 'secret db detail' } });
    const err = await app.inject({ method: 'PUT', url: '/books/4', headers: AUTH, payload: { title: 'x' } });
    expect(err.statusCode).toBe(500);
    expect(err.body).not.toContain('secret db detail');
  });
});

describe('logs', () => {
  it('GET /logs：action 白名單、limit 上限 200', async () => {
    expect((await app.inject({ method: 'GET', url: '/logs?action=hack', headers: AUTH })).statusCode).toBe(400);
    handler = () => ({ data: [], error: null });
    await app.inject({ method: 'GET', url: '/logs?action=import&limit=999&offset=5', headers: AUTH });
    const c = fake.calls.find((x) => x.table === 'audit_logs')!;
    expect(opArgs(c, 'range')).toEqual([5, 204]);
    expect(opArgs(c, 'eq')).toEqual(['action', 'import']);
  });

  it('GET /logs/stats：today_start 必填', async () => {
    expect((await app.inject({ method: 'GET', url: '/logs/stats', headers: AUTH })).statusCode).toBe(400);
    expect((await app.inject({ method: 'GET', url: '/logs/stats?today_start=nope', headers: AUTH })).statusCode).toBe(400);
    handler = (c) => {
      if (opArgs(c, 'limit')) {
        const step = c.ops.filter((o) => o.m === 'eq')[1].args[1];
        return { data: step === 'completed' ? [{ id: 1, created_at: 'a' }] : [], error: null };
      }
      return { data: null, error: null, count: 12 };
    };
    const res = await app.inject({ method: 'GET', url: '/logs/stats?today_start=2026-12-08T16:00:00.000Z', headers: AUTH });
    expect(res.json()).toEqual({ today_count: 12, last_import: { id: 1, created_at: 'a' }, last_error: null });
  });

  it('GET /logs/action-counts：只列 >0、all 必有', async () => {
    handler = (c) => {
      const eq = opArgs(c, 'eq');
      if (!eq) return { data: null, error: null, count: 7 };
      return { data: null, error: null, count: eq[1] === 'import' ? 4 : eq[1] === 'update' ? 3 : 0 };
    };
    const res = await app.inject({ method: 'GET', url: '/logs/action-counts?days=7', headers: AUTH });
    expect(res.json()).toEqual({ all: 7, import: 4, update: 3 });
  });
});
