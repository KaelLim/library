import type { FastifyPluginAsync } from 'fastify';
import { requireAuth } from '../middleware/auth.js';
import { getSupabase } from '../services/supabase.js';

const ROLES = new Set(['admin', 'editor', 'viewer']);

/**
 * GET /me — dashboard 登入後判定是否在 allowed_users（取代瀏覽器直查 allowed_users）。
 * 401/403/503 由 requireAuth 回；200 代表 active allowed user。role 僅供顯示，不做授權。
 */
export const sessionRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.get(
    '/me',
    { preHandler: [requireAuth], config: { rateLimit: { max: 600, timeWindow: '1 minute' } } },
    async (request) => {
      const email = (request as any).user.email as string;
      let role = 'viewer';
      try {
        const { data } = await getSupabase()
          .from('allowed_users')
          .select('role')
          .eq('email', email)
          .single();
        if (data && typeof data.role === 'string' && ROLES.has(data.role)) role = data.role;
      } catch (err) {
        request.log.warn({ err }, '[me] role lookup failed');
      }
      return { email, is_active: true as const, role };
    },
  );
};
