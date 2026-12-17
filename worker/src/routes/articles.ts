import type { FastifyPluginAsync } from 'fastify';
import { randomBytes } from 'node:crypto';
import { rewriteForDigital, generateDescription } from '../services/ai-rewriter.js';
import { normalizeNumbers } from '../services/normalize-numbers.js';
import { generateArticleAudio } from '../services/tts.js';
import { compressImage } from '../services/image-compressor.js';
import { isSupportedImage, MAX_COVER_SIZE } from '../services/book-upload.js';
import { requireAuth } from '../middleware/auth.js';
import {
  getArticleById,
  insertArticle,
  insertAuditLog,
  updateArticle,
  uploadImage,
  getArticlesWithoutDescription,
  broadcastAudioProgress,
  getSupabase,
} from '../services/supabase.js';
import { READ_RATE_LIMIT, WRITE_RATE_LIMIT, parsePositiveInt, userEmail } from './route-utils.js';

const PLATFORMS = ['docs', 'digital'];
const PAGE_SIZE = 1000;

export const articleRoutes: FastifyPluginAsync = async (fastify) => {
  // Rewrite endpoint
  fastify.post<{
    Body: {
      article_id: number;
      user_email?: string;
    };
  }>('/rewrite', {
    preHandler: [requireAuth],
    config: { rateLimit: { max: 30, timeWindow: '1 hour' } },
    schema: {
      body: {
        type: 'object',
        required: ['article_id'],
        properties: {
          article_id: { type: 'integer' },
          user_email: { type: 'string' },
        },
      },
    },
  }, async (request, reply) => {
    const { article_id } = request.body;
    const user_email = userEmail(request); // 不信任 body 的 user_email（可偽造）

    if (!article_id) {
      return reply.status(400).send({
        error: 'MISSING_ARTICLE_ID',
        message: 'article_id is required',
      });
    }

    try {
      const docsArticle = await getArticleById(article_id);
      if (!docsArticle) {
        return reply.status(404).send({
          error: 'ARTICLE_NOT_FOUND',
          message: `Article ${article_id} not found`,
        });
      }

      const categoryName = docsArticle.category?.name || '未分類';
      const rewritten = await rewriteForDigital(docsArticle.title, docsArticle.content, docsArticle.weekly_id, categoryName);
      // 與匯入 pipeline 相同：數字格式由程式統一正規化
      const title = normalizeNumbers(rewritten.title).text;
      const description = rewritten.description !== null ? normalizeNumbers(rewritten.description).text : null;
      const content = normalizeNumbers(rewritten.content).text;

      await insertArticle({
        weekly_id: docsArticle.weekly_id,
        category_id: docsArticle.category_id,
        platform: 'digital',
        title,
        description,
        content,
      });

      await insertAuditLog({
        user_email: user_email || null,
        action: 'ai_transform',
        table_name: 'articles',
        record_id: article_id,
        old_data: null,
        new_data: null,
        metadata: {
          weekly_id: docsArticle.weekly_id,
          original_title: docsArticle.title,
          rewritten_title: title,
          model: rewritten.model ?? 'default',
        },
      });

      return {
        success: true,
        article_id,
        message: 'Article rewritten successfully',
      };
    } catch (error) {
      console.error('Rewrite failed:', error);
      return reply.status(500).send({
        error: 'REWRITE_FAILED',
        message: error instanceof Error ? error.message : 'Unknown error',
      });
    }
  });

  // Generate description for a single article
  fastify.post<{
    Body: { article_id: number };
  }>('/generate-description', {
    preHandler: [requireAuth],
    config: { rateLimit: { max: 60, timeWindow: '1 hour' } },
    schema: {
      body: {
        type: 'object',
        required: ['article_id'],
        properties: {
          article_id: { type: 'integer' },
        },
      },
    },
  }, async (request, reply) => {
    const { article_id } = request.body;

    if (!article_id) {
      return reply.status(400).send({
        error: 'MISSING_ARTICLE_ID',
        message: 'article_id is required',
      });
    }

    try {
      const article = await getArticleById(article_id);
      if (!article) {
        return reply.status(404).send({
          error: 'ARTICLE_NOT_FOUND',
          message: `Article ${article_id} not found`,
        });
      }

      const categoryName = article.category?.name || '未分類';
      const description = await generateDescription(article.title, article.content, categoryName);
      await updateArticle(article_id, { description });

      return { success: true, article_id, description };
    } catch (error) {
      console.error('Generate description failed:', error);
      return reply.status(500).send({
        error: 'GENERATE_DESCRIPTION_FAILED',
        message: error instanceof Error ? error.message : 'Unknown error',
      });
    }
  });

  // Batch generate descriptions
  fastify.post<{
    Body: { limit?: number };
  }>('/batch-generate-descriptions', {
    preHandler: [requireAuth],
    config: { rateLimit: { max: 5, timeWindow: '1 hour' } },
  }, async (request, reply) => {
    const { limit = 10 } = request.body || {};

    try {
      const articles = await getArticlesWithoutDescription(limit);

      if (articles.length === 0) {
        return { success: true, message: 'No articles need description', processed: 0, remaining: 0 };
      }

      reply.status(202).send({
        success: true,
        message: `Processing ${articles.length} articles`,
        processing: articles.length,
      });

      (async () => {
        let success = 0;
        let failed = 0;
        for (const article of articles) {
          try {
            const categoryName = article.category?.name || '未分類';
            const description = await generateDescription(article.title, article.content, categoryName);
            await updateArticle(article.id, { description });
            console.log(`[${article.id}] Description generated: ${description.substring(0, 50)}...`);
            success++;
          } catch (err) {
            console.error(`[${article.id}] Failed:`, err);
            failed++;
          }
        }
        console.log(`Batch description generation completed: ${success} success, ${failed} failed`);
        await insertAuditLog({
          user_email: null,
          action: 'batch_generate_descriptions',
          table_name: 'articles',
          record_id: null,
          old_data: null,
          new_data: { total: articles.length, success, failed },
          metadata: null,
        });
      })().catch(err => console.error('Batch generate descriptions failed:', err));
    } catch (error) {
      console.error('Batch generate descriptions failed:', error);
      return reply.status(500).send({
        error: 'BATCH_GENERATE_FAILED',
        message: error instanceof Error ? error.message : 'Unknown error',
      });
    }
  });

  // Generate audio for a single digital article
  fastify.post<{
    Body: { article_id: number };
  }>('/generate-audio', {
    preHandler: [requireAuth],
    config: { rateLimit: { max: 30, timeWindow: '1 hour' } },
    schema: {
      body: {
        type: 'object',
        required: ['article_id'],
        properties: {
          article_id: { type: 'integer' },
        },
      },
    },
  }, async (request, reply) => {
    const { article_id } = request.body;

    const article = await getArticleById(article_id);
    if (!article) {
      return reply.status(404).send({
        error: 'ARTICLE_NOT_FOUND',
        message: `Article ${article_id} not found`,
      });
    }

    if (article.platform !== 'digital') {
      return reply.status(400).send({
        error: 'NOT_DIGITAL_ARTICLE',
        message: 'Only digital articles can generate audio',
      });
    }

    // 非同步執行，立即回傳 202
    reply.status(202).send({
      success: true,
      message: `Generating audio for article ${article_id}`,
      article_id,
    });

    (async () => {
      try {
        const result = await generateArticleAudio(
          article.weekly_id,
          article_id,
          article.content,
          async (msg) => {
            await broadcastAudioProgress(article_id, { status: 'processing', message: msg });
          },
        );
        console.log(`[generate-audio] Article ${article_id}: ${result.duration.toFixed(1)}s, mp3=${result.mp3Url}`);

        await broadcastAudioProgress(article_id, {
          status: 'completed',
          message: '語音生成完成',
          mp3Url: result.mp3Url,
          srtUrl: result.srtUrl,
          duration: result.duration,
        });

        await insertAuditLog({
          user_email: (request as any).user?.email || null,
          action: 'ai_transform',
          table_name: 'articles',
          record_id: article_id,
          old_data: null,
          new_data: null,
          metadata: {
            type: 'generate_audio',
            weekly_id: article.weekly_id,
            duration: result.duration,
            mp3_url: result.mp3Url,
            srt_url: result.srtUrl,
          },
        });
      } catch (err) {
        console.error(`[generate-audio] Article ${article_id} failed:`, err);
        await broadcastAudioProgress(article_id, {
          status: 'failed',
          message: err instanceof Error ? err.message : '語音生成失敗',
        });
      }
    })().catch(() => {});
  });

  // Upload image for article editor (multipart) — 壓縮後存到 weekly bucket，回傳相對路徑
  fastify.post(
    '/upload-image',
    {
      preHandler: [requireAuth],
      config: { rateLimit: { max: 60, timeWindow: '1 hour' } },
    },
    async (request, reply) => {
      let imageBuffer: Buffer | null = null;
      let originalFilename = '';
      let articleId: number | null = null;

      try {
        for await (const part of request.parts()) {
          if (part.type === 'file' && part.fieldname === 'image') {
            const chunks: Buffer[] = [];
            for await (const chunk of part.file) chunks.push(chunk);
            const buf = Buffer.concat(chunks);
            if (buf.length > MAX_COVER_SIZE) {
              return reply.status(400).send({
                error: 'IMAGE_TOO_LARGE',
                message: `圖片超過上限 ${MAX_COVER_SIZE / 1024 / 1024}MB`,
              });
            }
            if (!isSupportedImage(buf)) {
              return reply.status(400).send({
                error: 'INVALID_IMAGE',
                message: '圖片必須是 JPG、PNG 或 WebP 格式',
              });
            }
            imageBuffer = buf;
            originalFilename = part.filename || 'image';
          } else if (part.type === 'field' && part.fieldname === 'article_id') {
            articleId = parseInt(String(part.value), 10);
          }
        }
      } catch (err) {
        request.log.error(err);
        return reply.status(400).send({
          error: 'UPLOAD_ERROR',
          message: err instanceof Error ? err.message : '圖片讀取失敗',
        });
      }

      if (!imageBuffer) {
        return reply.status(400).send({ error: 'MISSING_IMAGE', message: 'image is required' });
      }
      if (!articleId || Number.isNaN(articleId)) {
        return reply
          .status(400)
          .send({ error: 'MISSING_ARTICLE_ID', message: 'article_id is required' });
      }

      const article = await getArticleById(articleId);
      if (!article) {
        return reply
          .status(404)
          .send({ error: 'ARTICLE_NOT_FOUND', message: `Article ${articleId} not found` });
      }

      const sizeBefore = imageBuffer.length;
      const compressed = await compressImage(imageBuffer, 'image/jpeg');
      const filename = `edit-${Date.now()}-${randomBytes(4).toString('hex')}.${compressed.extension}`;
      const relPath = await uploadImage(
        article.weekly_id,
        filename,
        compressed.buffer,
        compressed.mimeType,
      );

      await insertAuditLog({
        user_email: (request as any).user?.email || null,
        action: 'upload_image',
        table_name: 'articles',
        record_id: articleId,
        old_data: null,
        new_data: null,
        metadata: {
          weekly_id: article.weekly_id,
          path: relPath,
          original_filename: originalFilename,
          size_before: sizeBefore,
          size_after: compressed.buffer.length,
        },
      });

      return { success: true, url: relPath, filename };
    },
  );

  // Get count of articles without description
  fastify.get('/articles-without-description', { preHandler: [requireAuth] }, async () => {
    const articles = await getArticlesWithoutDescription(10000);
    return {
      count: articles.length,
      sample: articles.slice(0, 5).map(a => ({ id: a.id, title: a.title, platform: a.platform })),
    };
  });

  // =====================
  // Dashboard 資料讀寫（取代瀏覽器直連 PostgREST）
  // =====================

  /** GET /articles?weekly_id=&platform=&category_id= → ArticleWithCategory[] */
  fastify.get<{ Querystring: { weekly_id?: string; platform?: string; category_id?: string } }>(
    '/articles',
    { preHandler: [requireAuth], config: READ_RATE_LIMIT },
    async (request, reply) => {
      const q = request.query;
      const weeklyId = parsePositiveInt(q.weekly_id);
      if (weeklyId === null) return reply.status(400).send({ error: 'INVALID_PARAM', message: 'weekly_id is required' });
      if (q.platform !== undefined && !PLATFORMS.includes(q.platform)) {
        return reply.status(400).send({ error: 'INVALID_PARAM', message: 'Invalid platform' });
      }
      let categoryId: number | null = null;
      if (q.category_id !== undefined) {
        categoryId = parsePositiveInt(q.category_id);
        if (categoryId === null) return reply.status(400).send({ error: 'INVALID_PARAM', message: 'Invalid category_id' });
      }

      let query = getSupabase()
        .from('articles')
        .select('*, category(*)')
        .eq('weekly_id', weeklyId)
        .order('category_id', { ascending: true })
        .order('id', { ascending: true });
      if (q.platform) query = query.eq('platform', q.platform);
      if (categoryId) query = query.eq('category_id', categoryId);

      const { data, error } = await query;
      if (error) throw error;
      return data ?? [];
    },
  );

  /** GET /articles/counts?weekly_id=&platform= → { "<category_id>": n }（只含有文章的分類） */
  fastify.get<{ Querystring: { weekly_id?: string; platform?: string } }>(
    '/articles/counts',
    { preHandler: [requireAuth], config: READ_RATE_LIMIT },
    async (request, reply) => {
      const weeklyId = parsePositiveInt(request.query.weekly_id);
      const platform = request.query.platform;
      if (weeklyId === null || platform === undefined || !PLATFORMS.includes(platform)) {
        return reply.status(400).send({ error: 'INVALID_PARAM', message: 'weekly_id and platform are required' });
      }
      const counts: Record<string, number> = {};
      for (let offset = 0; ; offset += PAGE_SIZE) {
        const { data, error } = await getSupabase()
          .from('articles')
          .select('category_id')
          .eq('weekly_id', weeklyId)
          .eq('platform', platform)
          .order('id', { ascending: true })
          .range(offset, offset + PAGE_SIZE - 1);
        if (error) throw error;
        const rows = (data ?? []) as { category_id: number }[];
        for (const r of rows) counts[String(r.category_id)] = (counts[String(r.category_id)] ?? 0) + 1;
        if (rows.length < PAGE_SIZE) break;
      }
      return counts;
    },
  );

  /** GET /articles/:id → ArticleWithCategory；404 ARTICLE_NOT_FOUND */
  fastify.get<{ Params: { id: string } }>(
    '/articles/:id',
    { preHandler: [requireAuth], config: READ_RATE_LIMIT },
    async (request, reply) => {
      const id = parsePositiveInt(request.params.id);
      if (id === null) return reply.status(400).send({ error: 'INVALID_ID', message: 'Invalid article id' });
      const { data, error } = await getSupabase()
        .from('articles')
        .select('*, category(*)')
        .eq('id', id)
        .maybeSingle();
      if (error) throw error;
      if (!data) return reply.status(404).send({ error: 'ARTICLE_NOT_FOUND', message: `Article ${id} not found` });
      return data;
    },
  );

  /** PATCH /articles/:id { title?, content? } → 更新後 Article（不含 category） */
  fastify.patch<{ Params: { id: string }; Body: { title?: string; content?: string } }>(
    '/articles/:id',
    {
      preHandler: [requireAuth],
      config: WRITE_RATE_LIMIT,
      // 預設 1 MiB 會擋掉 ~34 萬字以上的中文稿（UTF-8 每字 3 bytes）；配合 content maxLength 2,000,000 字
      bodyLimit: 8 * 1024 * 1024,
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          minProperties: 1,
          properties: {
            title: { type: 'string', minLength: 1, maxLength: 500 },
            content: { type: 'string', maxLength: 2_000_000 },
          },
        },
      },
    },
    async (request, reply) => {
      const id = parsePositiveInt(request.params.id);
      if (id === null) return reply.status(400).send({ error: 'INVALID_ID', message: 'Invalid article id' });

      const { data: old, error: oldError } = await getSupabase()
        .from('articles')
        .select('id, weekly_id, platform, title, content')
        .eq('id', id)
        .maybeSingle();
      if (oldError) throw oldError;
      if (!old) return reply.status(404).send({ error: 'ARTICLE_NOT_FOUND', message: `Article ${id} not found` });

      const body = request.body;
      const update: Record<string, unknown> = { updated_at: new Date().toISOString() };
      if (body.title !== undefined) update.title = body.title;
      if (body.content !== undefined) update.content = body.content;

      const { data, error } = await getSupabase()
        .from('articles')
        .update(update)
        .eq('id', id)
        .select()
        .single();
      if (error) throw error;
      const updated = data as { title: string; content: string };
      const oldRow = old as { weekly_id: number; platform: string; title: string; content: string | null };

      await insertAuditLog({
        user_email: userEmail(request),
        action: 'update',
        table_name: 'articles',
        record_id: id,
        old_data: { title: oldRow.title },
        new_data: { title: updated.title },
        metadata: {
          weekly_id: oldRow.weekly_id,
          platform: oldRow.platform,
          content_changed: body.content !== undefined && body.content !== oldRow.content,
          old_length: oldRow.content?.length ?? 0,
          new_length: updated.content?.length ?? 0,
        },
      });
      return data;
    },
  );

  /** GET /categories → Category[]（sort_order） */
  fastify.get('/categories', { preHandler: [requireAuth], config: READ_RATE_LIMIT }, async () => {
    const { data, error } = await getSupabase().from('category').select('*').order('sort_order', { ascending: true });
    if (error) throw error;
    return data ?? [];
  });
};
