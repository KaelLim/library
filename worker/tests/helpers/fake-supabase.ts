/**
 * 極簡假 Supabase client：from() 回傳可鏈式、可 await 的 builder，結果由 handler 決定。
 * 只實作 worker 路由會用到的部分。
 */
export interface QueryCall {
  table: string;
  ops: { m: string; args: unknown[] }[];
}

export type QueryResult = { data?: unknown; error?: unknown; count?: number | null };
export type QueryHandler = (call: QueryCall) => QueryResult | Promise<QueryResult>;

export interface FakeUser {
  email: string;
  is_active: boolean | null; // null = 不在 allowed_users
  role?: string;
}

export interface FakeSupabaseOptions {
  /** access token → user */
  users?: Record<string, FakeUser>;
  /** 其他表的查詢 */
  query?: QueryHandler;
  storage?: {
    list?: (bucket: string, prefix: string, opts: unknown) => QueryResult | Promise<QueryResult>;
    remove?: (bucket: string, paths: string[]) => QueryResult | Promise<QueryResult>;
  };
}

function hasOp(call: QueryCall, m: string): boolean {
  return call.ops.some((o) => o.m === m);
}
export function opArgs(call: QueryCall, m: string): unknown[] | undefined {
  return call.ops.find((o) => o.m === m)?.args;
}

export function makeFakeSupabase(opts: FakeSupabaseOptions = {}) {
  const users = opts.users ?? {};
  const calls: QueryCall[] = [];

  const resolveCall = async (call: QueryCall): Promise<QueryResult> => {
    calls.push(call);
    if (call.table === 'allowed_users') {
      const email = opArgs(call, 'eq')?.[1];
      const u = Object.values(users).find((x) => x.email === email);
      if (!u || u.is_active === null) {
        return { data: null, error: { code: 'PGRST116', message: 'no rows' } };
      }
      return { data: { is_active: u.is_active, role: u.role ?? 'viewer' }, error: null };
    }
    if (opts.query) return opts.query(call);
    return { data: hasOp(call, 'single') || hasOp(call, 'maybeSingle') ? null : [], error: null, count: 0 };
  };

  const builder = (table: string) => {
    const call: QueryCall = { table, ops: [] };
    const b: any = new Proxy(
      {},
      {
        get(_t, prop) {
          if (prop === 'then') {
            return (onF: any, onR: any) => resolveCall(call).then(onF, onR);
          }
          return (...args: unknown[]) => {
            call.ops.push({ m: String(prop), args });
            return b;
          };
        },
      },
    );
    return b;
  };

  const client: any = {
    auth: {
      async getUser(token: string) {
        const u = users[token];
        if (!u) return { data: { user: null }, error: { message: 'invalid token' } };
        return { data: { user: { email: u.email } }, error: null };
      },
    },
    from: (table: string) => builder(table),
    storage: {
      from: (bucket: string) => ({
        list: async (prefix: string, o: unknown) =>
          opts.storage?.list ? opts.storage.list(bucket, prefix, o) : { data: [], error: null },
        remove: async (paths: string[]) =>
          opts.storage?.remove ? opts.storage.remove(bucket, paths) : { data: [], error: null },
      }),
    },
    channel: () => ({ send: async () => 'ok' }),
  };
  return { client, calls };
}
