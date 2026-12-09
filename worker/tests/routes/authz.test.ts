import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';


import { __setSupabaseForTests } from '../../src/services/supabase.js';
import { makeFakeSupabase } from '../helpers/fake-supabase.js';
import { weeklyRoutes } from '../../src/routes/weekly.js';
import { articleRoutes } from '../../src/routes/articles.js';
import { bookRoutes } from '../../src/routes/books.js';
import { logRoutes } from '../../src/routes/logs.js';
import { sessionRoutes } from '../../src/routes/session.js';
import { eventRoutes } from '../../src/routes/events.js';

const USERS = {
  'tok-active': { email: 'active@example.org', is_active: true, role: 'editor' },
  'tok-inactive': { email: 'inactive@example.org', is_active: false },
  'tok-stranger': { email: 'stranger@example.org', is_active: null },
};

/** 本次新增/調整的 dashboard 端點（worker 內路徑） */
const ENDPOINTS: { method: 'GET' | 'PATCH' | 'DELETE'; url: string; payload?: unknown }[] = [
  { method: 'GET', url: '/me' },
  { method: 'GET', url: '/weekly' },
  { method: 'GET', url: '/weekly?status=draft' },
  { method: 'GET', url: '/weekly/next-number' },
  { method: 'GET', url: '/weekly/12' },
  { method: 'PATCH', url: '/weekly/12', payload: { status: 'published' } },
  { method: 'DELETE', url: '/weekly/12' },
  { method: 'GET', url: '/articles?weekly_id=12' },
  { method: 'GET', url: '/articles/counts?weekly_id=12&platform=docs' },
  { method: 'GET', url: '/articles/5' },
  { method: 'PATCH', url: '/articles/5', payload: { title: 'x' } },
  { method: 'GET', url: '/categories' },
  { method: 'GET', url: '/books' },
  { method: 'GET', url: '/books/counts' },
  { method: 'GET', url: '/books/categories' },
  { method: 'DELETE', url: '/books/3' },
  { method: 'GET', url: '/logs' },
  { method: 'GET', url: '/logs/stats?today_start=2026-12-08T16:00:00.000Z' },
  { method: 'GET', url: '/logs/action-counts' },
  { method: 'GET', url: '/events/import/12' },
];

let app: FastifyInstance;
const { client, calls } = makeFakeSupabase({ users: USERS });

beforeAll(async () => {
  __setSupabaseForTests(client);
  app = Fastify();
  await app.register(articleRoutes);
  await app.register(bookRoutes, { prefix: '/books' });
  await app.register(weeklyRoutes, { prefix: '/weekly' });
  await app.register(logRoutes, { prefix: '/logs' });
  await app.register(sessionRoutes);
  await app.register(eventRoutes);
  await app.ready();
});

afterAll(async () => {
  await app.close();
});

describe('authz：所有新端點都需要 active allowed user', () => {
  for (const ep of ENDPOINTS) {
    it(`${ep.method} ${ep.url} 無 token → 401`, async () => {
      const res = await app.inject({ method: ep.method, url: ep.url, payload: ep.payload as any });
      expect(res.statusCode).toBe(401);
    });

    it(`${ep.method} ${ep.url} 壞 token → 401`, async () => {
      const res = await app.inject({
        method: ep.method,
        url: ep.url,
        payload: ep.payload as any,
        headers: { authorization: 'Bearer nope' },
      });
      expect(res.statusCode).toBe(401);
    });

    it(`${ep.method} ${ep.url} inactive user → 403`, async () => {
      const res = await app.inject({
        method: ep.method,
        url: ep.url,
        payload: ep.payload as any,
        headers: { authorization: 'Bearer tok-inactive' },
      });
      expect(res.statusCode).toBe(403);
    });

    it(`${ep.method} ${ep.url} 不在 allowed_users → 403`, async () => {
      const res = await app.inject({
        method: ep.method,
        url: ep.url,
        payload: ep.payload as any,
        headers: { authorization: 'Bearer tok-stranger' },
      });
      expect(res.statusCode).toBe(403);
    });
  }

  it('未授權請求不會碰到任何業務資料表', () => {
    const touched = calls.filter((c) => c.table !== 'allowed_users');
    expect(touched).toEqual([]);
  });

  it('GET /me active user → 200 含 role', async () => {
    const res = await app.inject({ method: 'GET', url: '/me', headers: { authorization: 'Bearer tok-active' } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ email: 'active@example.org', is_active: true, role: 'editor' });
  });

  it('active user 通過 auth（非 401/403）', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/categories',
      headers: { authorization: 'Bearer tok-active' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual([]);
  });
});
