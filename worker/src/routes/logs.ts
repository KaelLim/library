import type { FastifyPluginAsync } from 'fastify';
import { requireAuth } from '../middleware/auth.js';
import { getSupabase } from '../services/supabase.js';
import { AUDIT_ACTIONS, READ_RATE_LIMIT, parseNonNegativeInt, parsePositiveInt } from './route-utils.js';

const ACTION_SET = new Set<string>(AUDIT_ACTIONS);
const MAX_LIMIT = 200;

function sinceIso(days: number): string {
  return new Date(Date.now() - days * 86_400_000).toISOString();
}

/** prefix /logs：系統日誌（取代 dashboard 直查 audit_logs） */
export const logRoutes: FastifyPluginAsync = async (fastify) => {
  // GET /logs?action=&days=&limit=50&offset=0 → AuditLog[]
  fastify.get<{ Querystring: { action?: string; days?: string; limit?: string; offset?: string } }>(
    '/',
    { preHandler: [requireAuth], config: READ_RATE_LIMIT },
    async (request, reply) => {
      const q = request.query;
      if (q.action !== undefined && !ACTION_SET.has(q.action)) {
        return reply.status(400).send({ error: 'INVALID_PARAM', message: 'Invalid action' });
      }
      let days: number | null = null;
      if (q.days !== undefined) {
        days = parsePositiveInt(q.days);
        if (days === null) return reply.status(400).send({ error: 'INVALID_PARAM', message: 'Invalid days' });
      }
      let limit = 50;
      if (q.limit !== undefined) {
        const l = parsePositiveInt(q.limit);
        if (l === null) return reply.status(400).send({ error: 'INVALID_PARAM', message: 'Invalid limit' });
        limit = Math.min(l, MAX_LIMIT);
      }
      let offset = 0;
      if (q.offset !== undefined) {
        const o = parseNonNegativeInt(q.offset);
        if (o === null) return reply.status(400).send({ error: 'INVALID_PARAM', message: 'Invalid offset' });
        offset = o;
      }

      let query = getSupabase().from('audit_logs').select('*').order('created_at', { ascending: false });
      if (q.action) query = query.eq('action', q.action);
      if (days) query = query.gte('created_at', sinceIso(days));
      query = query.range(offset, offset + limit - 1);

      const { data, error } = await query;
      if (error) throw error;
      return data ?? [];
    },
  );

  // GET /logs/stats?today_start=<ISO8601>（瀏覽器本地午夜；容器是 UTC 不可在 server 算）
  fastify.get<{ Querystring: { today_start?: string } }>(
    '/stats',
    { preHandler: [requireAuth], config: READ_RATE_LIMIT },
    async (request, reply) => {
      const ts = request.query.today_start;
      const parsed = typeof ts === 'string' && ts.length <= 40 ? Date.parse(ts) : NaN;
      if (!Number.isFinite(parsed)) {
        return reply.status(400).send({ error: 'INVALID_PARAM', message: 'today_start must be ISO8601' });
      }
      const todayStart = new Date(parsed).toISOString();
      const sb = getSupabase();

      const [todayResult, lastImportResult, lastErrorResult] = await Promise.all([
        sb.from('audit_logs').select('id', { count: 'exact', head: true }).gte('created_at', todayStart),
        sb
          .from('audit_logs')
          .select('*')
          .eq('action', 'import')
          .eq('metadata->>step', 'completed')
          .order('created_at', { ascending: false })
          .limit(1),
        sb
          .from('audit_logs')
          .select('*')
          .eq('action', 'import')
          .eq('metadata->>step', 'failed')
          .order('created_at', { ascending: false })
          .limit(1),
      ]);
      if (todayResult.error) throw todayResult.error;
      if (lastImportResult.error) throw lastImportResult.error;
      if (lastErrorResult.error) throw lastErrorResult.error;

      return {
        today_count: todayResult.count ?? 0,
        last_import: lastImportResult.data?.[0] ?? null,
        last_error: lastErrorResult.data?.[0] ?? null,
      };
    },
  );

  // GET /logs/action-counts?days=N → { all, <action>: n (>0 only) }（head count，避免 max-rows 截斷）
  fastify.get<{ Querystring: { days?: string } }>(
    '/action-counts',
    { preHandler: [requireAuth], config: READ_RATE_LIMIT },
    async (request, reply) => {
      let days: number | null = null;
      if (request.query.days !== undefined) {
        days = parsePositiveInt(request.query.days);
        if (days === null) return reply.status(400).send({ error: 'INVALID_PARAM', message: 'Invalid days' });
      }
      const since = days ? sinceIso(days) : null;
      const sb = getSupabase();
      const countQuery = (action?: string) => {
        let q = sb.from('audit_logs').select('id', { count: 'exact', head: true });
        if (action) q = q.eq('action', action);
        if (since) q = q.gte('created_at', since);
        return q;
      };

      const results = await Promise.all([countQuery(), ...AUDIT_ACTIONS.map((a) => countQuery(a))]);
      for (const r of results) if (r.error) throw r.error;

      const counts: Record<string, number> = { all: results[0].count ?? 0 };
      AUDIT_ACTIONS.forEach((a, i) => {
        const c = results[i + 1].count ?? 0;
        if (c > 0) counts[a] = c;
      });
      return counts;
    },
  );
};
