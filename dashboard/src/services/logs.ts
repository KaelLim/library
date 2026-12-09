import { fetchWorker } from './worker.js';
import type { AuditLog, AuditAction } from '../types/database.js';

export interface LogsFilter {
  action?: AuditAction;
  days?: number;
  limit?: number;
  offset?: number;
}

export interface LogsStats {
  todayCount: number;
  lastImport: { weeklyId: number; time: string } | null;
  lastError: { message: string; time: string } | null;
}

/**
 * 取得日誌列表（分頁 + 篩選）
 */
export async function getAuditLogs(filter: LogsFilter = {}): Promise<AuditLog[]> {
  const { action, days, limit = 50, offset = 0 } = filter;

  const params = new URLSearchParams({ limit: String(limit), offset: String(offset) });
  if (action) {
    params.set('action', action);
  }
  if (days) {
    params.set('days', String(days));
  }

  return fetchWorker<AuditLog[]>(`/logs?${params}`);
}

interface LogsStatsResponse {
  today_count: number;
  last_import: AuditLog | null;
  last_error: AuditLog | null;
}

/**
 * 取得統計摘要
 * 「今日」以瀏覽器本地午夜為準（worker 容器為 UTC，故由前端算好傳入）
 */
export async function getLogsStats(): Promise<LogsStats> {
  const todayStart = new Date();
  todayStart.setHours(0, 0, 0, 0);

  const params = new URLSearchParams({ today_start: todayStart.toISOString() });
  const { today_count, last_import: lastImport, last_error: lastError } =
    await fetchWorker<LogsStatsResponse>(`/logs/stats?${params}`);

  return {
    todayCount: today_count ?? 0,
    lastImport: lastImport
      ? {
          weeklyId: lastImport.record_id ?? (lastImport.metadata as Record<string, unknown>)?.weekly_id as number ?? 0,
          time: lastImport.created_at,
        }
      : null,
    lastError: lastError
      ? {
          message: ((lastError.metadata as Record<string, unknown>)?.error as string) || '未知錯誤',
          time: lastError.created_at,
        }
      : null,
  };
}

/**
 * 取得各 action 的 count（用於 tabs）；worker 以 head count 計算，不受 max-rows 截斷
 */
export async function getActionCounts(days?: number): Promise<Record<string, number>> {
  const qs = days ? `?days=${days}` : '';
  const counts = await fetchWorker<Record<string, number>>(`/logs/action-counts${qs}`);
  return { ...counts, all: counts.all ?? 0 };
}
