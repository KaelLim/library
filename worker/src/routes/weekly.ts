import type { FastifyPluginAsync } from 'fastify';
import { randomUUID } from 'node:crypto';
import { requireAuth } from '../middleware/auth.js';
import {
  getWeekly,
  setWeeklyDriveFolderUrl,
  insertAuditLog,
  broadcastImageReplaceProgress,
  getSupabase,
} from '../services/supabase.js';
import { READ_RATE_LIMIT, WRITE_RATE_LIMIT, parsePositiveInt, userEmail } from './route-utils.js';
import { extractFolderId, listImagesRecursive, type DriveFile } from '../services/google-drive.js';
import {
  getServiceAccessToken,
  isServiceAccountConfigured,
} from '../services/google-drive-auth.js';
import { replaceWithDriveHighRes } from '../services/image-matcher.js';
import { parseDrivePrefix, tripleKey } from '../services/image-code.js';

const FOLDER_URL_RE = /\/folders\/([a-zA-Z0-9_-]+)/;
const WEEKLY_STATUSES = ['draft', 'published', 'archived'] as const;
const PAGE_SIZE = 1000;

/** 所有 platform='docs' 文章的 weekly_id 計數（依 id 分頁抓到盡，避免 PostgREST max-rows 截斷） */
async function countDocsArticlesByWeekly(): Promise<Map<number, number>> {
  const counts = new Map<number, number>();
  for (let offset = 0; ; offset += PAGE_SIZE) {
    const { data, error } = await getSupabase()
      .from('articles')
      .select('weekly_id')
      .eq('platform', 'docs')
      .order('id', { ascending: true })
      .range(offset, offset + PAGE_SIZE - 1);
    if (error) throw error;
    const rows = (data ?? []) as { weekly_id: number }[];
    for (const r of rows) counts.set(r.weekly_id, (counts.get(r.weekly_id) ?? 0) + 1);
    if (rows.length < PAGE_SIZE) break;
  }
  return counts;
}

/**
 * 遞迴列出 bucket 內 prefix 下所有檔案（entry.id 為 null 者為資料夾）。
 * list 每層 limit 1000、分頁到盡；列出失敗只 log（parity：清檔失敗不擋刪除）。
 */
export async function listStorageFilesRecursive(bucket: string, prefix: string, depth = 0): Promise<string[]> {
  if (depth > 10) return [];
  const files: string[] = [];
  for (let offset = 0; ; offset += PAGE_SIZE) {
    const { data, error } = await getSupabase()
      .storage.from(bucket)
      .list(prefix, { limit: PAGE_SIZE, offset });
    if (error) {
      console.warn(`[weekly] storage list failed for ${bucket}/${prefix}:`, error);
      break;
    }
    const entries = data ?? [];
    for (const entry of entries) {
      const path = `${prefix}/${entry.name}`;
      if (entry.id) files.push(path);
      else files.push(...(await listStorageFilesRecursive(bucket, path, depth + 1)));
    }
    if (entries.length < PAGE_SIZE) break;
  }
  return files;
}

export const weeklyRoutes: FastifyPluginAsync = async (fastify) => {
  /**
   * GET /weekly?status= → WeeklyWithCount[]（article_count = platform='docs' 文章數）
   */
  fastify.get<{ Querystring: { status?: string } }>(
    '/',
    { preHandler: [requireAuth], config: READ_RATE_LIMIT },
    async (request, reply) => {
      const { status } = request.query;
      if (status !== undefined && !(WEEKLY_STATUSES as readonly string[]).includes(status)) {
        return reply.status(400).send({ error: 'INVALID_PARAM', message: 'Invalid status' });
      }
      let query = getSupabase().from('weekly').select('*').order('week_number', { ascending: false });
      if (status) query = query.eq('status', status);
      const { data, error } = await query;
      if (error) throw error;
      const rows = (data ?? []) as { week_number: number }[];
      if (rows.length === 0) return [];
      // 與舊 dashboard 相同：計數失敗仍回列表（不帶 article_count），不讓整頁 500
      let counts: Map<number, number>;
      try {
        counts = await countDocsArticlesByWeekly();
      } catch (err) {
        request.log.warn({ err }, '[weekly] article count failed; returning list without article_count');
        return rows;
      }
      return rows.map((w) => ({ ...w, article_count: counts.get(w.week_number) ?? 0 }));
    },
  );

  /** GET /weekly/next-number → { week_number }（max+1；空表 1） */
  fastify.get('/next-number', { preHandler: [requireAuth], config: READ_RATE_LIMIT }, async () => {
    const { data, error } = await getSupabase()
      .from('weekly')
      .select('week_number')
      .order('week_number', { ascending: false })
      .limit(1);
    if (error) throw error;
    const max = (data as { week_number: number }[] | null)?.[0]?.week_number;
    return { week_number: typeof max === 'number' ? max + 1 : 1 };
  });

  /** GET /weekly/:id → Weekly 整列（含 import_step / import_progress …） */
  fastify.get<{ Params: { id: string } }>(
    '/:id',
    { preHandler: [requireAuth], config: READ_RATE_LIMIT },
    async (request, reply) => {
      const id = parsePositiveInt(request.params.id);
      if (id === null) return reply.status(400).send({ error: 'INVALID_ID', message: 'Invalid weekly id' });
      const weekly = await getWeekly(id);
      if (!weekly) return reply.status(404).send({ error: 'NOT_FOUND', message: `Weekly ${id} not found` });
      return weekly;
    },
  );

  /** PATCH /weekly/:id { status, publish_date? } → 更新後 Weekly 整列 */
  fastify.patch<{
    Params: { id: string };
    Body: { status: (typeof WEEKLY_STATUSES)[number]; publish_date?: string | null };
  }>(
    '/:id',
    {
      preHandler: [requireAuth],
      config: WRITE_RATE_LIMIT,
      schema: {
        body: {
          type: 'object',
          required: ['status'],
          additionalProperties: false,
          properties: {
            status: { type: 'string', enum: [...WEEKLY_STATUSES] },
            publish_date: { anyOf: [{ type: 'string', maxLength: 40 }, { type: 'null' }] },
          },
        },
      },
    },
    async (request, reply) => {
      const id = parsePositiveInt(request.params.id);
      if (id === null) return reply.status(400).send({ error: 'INVALID_ID', message: 'Invalid weekly id' });
      const old = await getWeekly(id);
      if (!old) return reply.status(404).send({ error: 'NOT_FOUND', message: `Weekly ${id} not found` });

      const { status, publish_date } = request.body;
      const update: Record<string, unknown> = { status, updated_at: new Date().toISOString() };
      if (publish_date !== undefined) update.publish_date = publish_date;

      const { data, error } = await getSupabase()
        .from('weekly')
        .update(update)
        .eq('week_number', id)
        .select()
        .single();
      if (error) throw error;
      const updated = data as { status: string; publish_date: string | null };

      await insertAuditLog({
        user_email: userEmail(request),
        action: 'update',
        table_name: 'weekly',
        record_id: id,
        old_data: { status: old.status, publish_date: old.publish_date },
        new_data: { status: updated.status, publish_date: updated.publish_date },
        metadata: null,
      });
      return data;
    },
  );

  /** DELETE /weekly/:id → 清 Storage articles/{id}（遞迴）+ 刪 weekly（CASCADE articles） */
  fastify.delete<{ Params: { id: string } }>(
    '/:id',
    { preHandler: [requireAuth], config: WRITE_RATE_LIMIT },
    async (request, reply) => {
      const id = parsePositiveInt(request.params.id);
      if (id === null) return reply.status(400).send({ error: 'INVALID_ID', message: 'Invalid weekly id' });
      const old = await getWeekly(id);
      if (!old) return reply.status(404).send({ error: 'NOT_FOUND', message: `Weekly ${id} not found` });

      let removedFiles = 0;
      try {
        const files = await listStorageFilesRecursive('weekly', `articles/${id}`);
        for (let i = 0; i < files.length; i += PAGE_SIZE) {
          const batch = files.slice(i, i + PAGE_SIZE);
          const { error } = await getSupabase().storage.from('weekly').remove(batch);
          if (error) request.log.warn({ err: error }, `[weekly] storage remove failed for weekly ${id}`);
          else removedFiles += batch.length;
        }
      } catch (err) {
        request.log.warn({ err }, `[weekly] storage cleanup failed for weekly ${id} (continuing)`);
      }

      const { error } = await getSupabase().from('weekly').delete().eq('week_number', id);
      if (error) throw error;

      await insertAuditLog({
        user_email: userEmail(request),
        action: 'delete',
        table_name: 'weekly',
        record_id: id,
        old_data: { status: old.status, publish_date: old.publish_date },
        new_data: null,
        metadata: { removed_files: removedFiles },
      });
      return { success: true, removed_files: removedFiles };
    },
  );

  /**
   * 從 Drive 補圖（已上架週報用）
   * POST /weekly/:id/replace-images
   * Body: { drive_folder_url?, user_email? }
   * - drive_folder_url 沒給就用 weekly.drive_folder_url
   * - 給了就同時 update weekly.drive_folder_url（下次預設值）
   * - Drive 讀取走 Service Account
   * 回應 202 + task_id，訂閱 `image-replace:{task_id}` channel 看進度
   */
  fastify.post<{
    Params: { id: string };
    Body: { drive_folder_url?: string; user_email?: string };
  }>(
    '/:id/replace-images',
    {
      preHandler: [requireAuth],
      config: { rateLimit: { max: 20, timeWindow: '1 hour' } },
    },
    async (request, reply) => {
      const weeklyId = parseInt(request.params.id, 10);
      if (!weeklyId || Number.isNaN(weeklyId)) {
        return reply.status(400).send({ error: 'INVALID_ID', message: 'Invalid weekly id' });
      }

      const weekly = await getWeekly(weeklyId);
      if (!weekly) {
        return reply.status(404).send({ error: 'NOT_FOUND', message: `Weekly ${weeklyId} not found` });
      }

      const { drive_folder_url: bodyFolderUrl } = request.body || {};
      const user_email = userEmail(request); // 不信任 body 的 user_email（可偽造）
      const driveFolderUrl = bodyFolderUrl || weekly.drive_folder_url;

      if (!driveFolderUrl || !FOLDER_URL_RE.test(driveFolderUrl)) {
        return reply.status(400).send({
          error: 'INVALID_DRIVE_FOLDER_URL',
          message: '請提供有效的 Google Drive 資料夾 URL',
        });
      }

      const driveFolderId = extractFolderId(driveFolderUrl)!;

      if (!isServiceAccountConfigured()) {
        return reply.status(400).send({
          error: 'NO_DRIVE_AUTH',
          message: 'Google Drive Service Account 未設定',
        });
      }

      // 若使用者送了新的 folder URL，存進 weekly 當作下次預設
      if (bodyFolderUrl && bodyFolderUrl !== weekly.drive_folder_url) {
        try {
          await setWeeklyDriveFolderUrl(weeklyId, bodyFolderUrl);
        } catch (err) {
          request.log.warn({ err }, 'Failed to persist drive_folder_url');
        }
      }

      const taskId = randomUUID();
      reply.status(202).send({ success: true, task_id: taskId, weekly_id: weeklyId });

      // 背景處理
      (async () => {
        try {
          await broadcastImageReplaceProgress(taskId, {
            step: 'preparing',
            progress: '準備中...',
          });

          // 取得 Drive token（Service Account）
          let driveToken: string | null = null;
          try {
            driveToken = await getServiceAccessToken();
          } catch (err) {
            console.error('[replace-images] SA token failed:', err);
          }
          if (!driveToken) {
            await broadcastImageReplaceProgress(taskId, {
              step: 'failed',
              error: '無法取得 Google Drive Service Account token',
            });
            return;
          }

          await broadcastImageReplaceProgress(taskId, {
            step: 'matching',
            progress: '列出 Drive 圖片並解析編號...',
          });

          // Standalone re-replace: no doc-count check (allow partial replace,
          // e.g. editor updated only a few images in Drive). Still validate:
          // every file must parse to x-x-x, no duplicates.
          const driveFiles = await listImagesRecursive(driveToken, driveFolderId);
          const xxxToDriveFile = new Map<string, DriveFile>();
          const unparseable: string[] = [];
          const duplicates: { xxx: string; files: string[] }[] = [];
          const seenAt = new Map<string, string[]>();
          for (const file of driveFiles) {
            const prefix = parseDrivePrefix(file.name);
            if (!prefix) {
              unparseable.push(file.name);
              continue;
            }
            const xxx = tripleKey(prefix);
            const list = seenAt.get(xxx);
            if (list) {
              list.push(file.name);
            } else {
              seenAt.set(xxx, [file.name]);
              xxxToDriveFile.set(xxx, file);
            }
          }
          for (const [xxx, files] of seenAt) {
            if (files.length > 1) duplicates.push({ xxx, files });
          }
          if (unparseable.length > 0) {
            await broadcastImageReplaceProgress(taskId, {
              step: 'failed',
              error: `Drive 資料夾內有無法解析編號的檔案：${unparseable.join(', ')}`,
            });
            return;
          }
          if (duplicates.length > 0) {
            const summary = duplicates
              .map((d) => `x-x-x=${d.xxx}（${d.files.join(', ')}）`)
              .join('；');
            await broadcastImageReplaceProgress(taskId, {
              step: 'failed',
              error: `Drive 資料夾內同一個編號出現多次：${summary}`,
            });
            return;
          }

          const outcome = await replaceWithDriveHighRes({
            weeklyId,
            xxxToDriveFile,
            driveToken,
            onProgress: async (msg) => {
              await broadcastImageReplaceProgress(taskId, {
                step: 'replacing',
                progress: msg,
              });
            },
          });

          await insertAuditLog({
            user_email: user_email || null,
            action: 'image_match',
            table_name: 'weekly',
            record_id: weeklyId,
            old_data: null,
            new_data: null,
            metadata: {
              weekly_id: weeklyId,
              step: 'replace_images',
              drive_folder_url: driveFolderUrl,
              total_replaced: outcome.replaced,
              drive_total: outcome.driveTotal,
            },
          });

          await broadcastImageReplaceProgress(taskId, {
            step: 'completed',
            progress: `完成，共替換 ${outcome.replaced} 張圖片`,
            replaced: outcome.replaced,
          });
        } catch (error) {
          request.log.error({ err: error }, '[replace-images] Failed');
          await broadcastImageReplaceProgress(taskId, {
            step: 'failed',
            error: error instanceof Error ? error.message : '替換失敗',
          }).catch(() => {});
        }
      })().catch(() => {});
    },
  );
};
