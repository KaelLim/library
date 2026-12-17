import { loadMarkdownFromFile, extractWeeklyId, downloadMarkdownFromGoogleDocs } from './services/google-docs.js';
import { processAllImages } from './services/image-processor.js';
import { replaceWithDriveHighRes } from './services/image-matcher.js';
import { validateDocImagesAgainstDrive, ImageValidationError } from './services/image-code.js';
import { extractFolderId, listImagesRecursive } from './services/google-drive.js';
import { getServiceAccessToken } from './services/google-drive-auth.js';
import { parseWeeklyMarkdown, generateCleanMarkdown } from './services/ai-parser.js';
import { rewriteForDigital, generateDescription } from './services/ai-rewriter.js';
import { normalizeNumbers } from './services/normalize-numbers.js';
import { cleanupChannel } from './services/session-streamer.js';
import { findMissingImages } from './services/markdown-images.js';
import { generateArticleAudio } from './services/tts.js';
import {
  initSupabase,
  getOrCreateWeekly,
  setWeeklyDriveFolderUrl,
  insertArticle,
  deleteArticlesByIds,
  getCategoryNames,
  uploadMarkdown,
  writeAuditLog,
  updateImportProgress,
  broadcastImportProgress,
  clearImportProgress,
} from './services/supabase.js';
import type { ImportProgress, ImportStep, ParsedWeekly } from './types/index.js';
import { basename } from 'path';

interface WorkerOptions {
  filePath?: string;
  docId?: string;
  weeklyId?: number;
  userEmail?: string;
  driveFolderUrl?: string;
}

type ProgressCallback = (step: ImportStep, progress?: string, error?: string) => void;

export async function runImportWorker(
  options: WorkerOptions,
  onProgress?: ProgressCallback
): Promise<void> {
  const { filePath, docId, userEmail } = options;
  let weeklyId: number | undefined;
  // 追蹤目前作用中的步驟；失敗時把它帶進 progressData.failedStep，讓 UI 標在正確步驟
  // （否則 catch 只送 step:'failed'，前端會一律把紅叉落在第一列「初始化」）。
  let activeStep: ImportStep = 'starting';
  // 本次匯入已寫入的文稿 id：任何步驟失敗時整批回滾，避免留下半套資料、重跑產生重複文稿
  const insertedArticleIds: number[] = [];
  let missingImageCount = 0;

  // 進度更新函式：console + callback + DB + broadcast
  const updateProgress = async (step: ImportStep, progress?: string, error?: string) => {
    if (step !== 'failed' && step !== 'completed') activeStep = step;
    console.log(`[${step}]`, progress || '', error ? `Error: ${error}` : '');
    onProgress?.(step, progress, error);

    // 如果有 weeklyId，更新 DB 和廣播
    if (weeklyId) {
      const progressData: ImportProgress = { step, progress, error };
      if (step === 'failed') progressData.failedStep = activeStep;
      await updateImportProgress(weeklyId, progressData);
      await broadcastImportProgress(weeklyId, progressData);
    }
  };

  try {
    await updateProgress('starting', '初始化中...');

    // 初始化 Supabase
    initSupabase();

    // 1. 讀取 markdown（從本地檔案或 Google Docs）
    await updateProgress('exporting_docs', docId ? '從 Google Docs 下載中...' : '讀取檔案中...');
    let rawMarkdown: string;
    let source: string;

    if (docId) {
      rawMarkdown = await downloadMarkdownFromGoogleDocs(docId);
      source = `google-docs:${docId}`;
    } else if (filePath) {
      rawMarkdown = await loadMarkdownFromFile(filePath);
      source = filePath;
    } else {
      throw new Error('必須提供 filePath 或 docId');
    }

    // 提取 weekly_id
    const extractedId = extractWeeklyId(filePath ? basename(filePath) : 'document', rawMarkdown);
    weeklyId = options.weeklyId || extractedId || undefined;
    if (!weeklyId) {
      throw new Error('無法從檔名或內容提取期數，請手動指定 weeklyId');
    }

    // 確保 weekly 存在
    await getOrCreateWeekly(weeklyId);

    // 記住 Drive 資料夾，方便日後補圖
    if (options.driveFolderUrl) {
      try {
        await setWeeklyDriveFolderUrl(weeklyId, options.driveFolderUrl);
      } catch (err) {
        console.warn('[Import] Failed to save drive_folder_url to weekly:', err);
      }
    }

    // 記錄 import 開始
    await writeAuditLog({
      user_email: userEmail || null,
      action: 'import',
      table_name: null,
      record_id: null,
      old_data: null,
      new_data: null,
      metadata: { weekly_id: weeklyId, source, step: 'started' },
    });

    // 2. Drive 認證 + 驗證圖片編號
    if (!options.driveFolderUrl) {
      throw new Error('必須提供 driveFolderUrl（x-x-x 圖片對應必要）');
    }
    const driveFolderId = extractFolderId(options.driveFolderUrl);
    if (!driveFolderId) {
      throw new Error(`無效的 Drive 資料夾 URL：${options.driveFolderUrl}`);
    }

    const driveToken = await getServiceAccessToken();
    if (!driveToken) {
      throw new Error('Google Drive Service Account 未設定，無法列出 x-x-x 檔案');
    }
    console.log('[validating_images] Using service_account for Drive auth');

    await updateProgress('validating_images', '列出 Drive 圖片並驗證編號...');
    const driveFiles = await listImagesRecursive(driveToken, driveFolderId);

    let validation;
    try {
      validation = validateDocImagesAgainstDrive(rawMarkdown, driveFiles);
    } catch (err) {
      if (err instanceof ImageValidationError) {
        await writeAuditLog({
          user_email: userEmail || null,
          action: 'import',
          table_name: null,
          record_id: null,
          old_data: null,
          new_data: null,
          metadata: {
            weekly_id: weeklyId,
            step: 'validation_failed',
            ...err.details,
          },
        });
        await updateProgress('failed', undefined, err.message);
        return;
      }
      throw err;
    }
    const { xxxCodes, xxxToDriveFile } = validation;
    console.log(`[validating_images] OK — ${xxxCodes.length} 張圖片對應完成`);

    // 3. 處理 base64 圖片（以 x-x-x 命名）
    await updateProgress('converting_images', `轉換 ${xxxCodes.length} 張圖片...`);
    const markdownWithUrls = await processAllImages(rawMarkdown, weeklyId, xxxCodes);

    // 4. 下載 Drive 高解、以同名覆蓋 Supabase
    await updateProgress('replacing_images', `下載並替換 ${xxxCodes.length} 張高解析度圖片...`);
    try {
      const outcome = await replaceWithDriveHighRes({
        weeklyId,
        xxxToDriveFile,
        driveToken,
        onProgress: async (msg) => updateProgress('replacing_images', msg),
      });
      console.log(
        `[replacing_images] replaced=${outcome.replaced}/${outcome.driveTotal}`,
      );
      await writeAuditLog({
        user_email: userEmail || null,
        action: 'image_match',
        table_name: null,
        record_id: null,
        old_data: null,
        new_data: null,
        metadata: {
          weekly_id: weeklyId,
          total_replaced: outcome.replaced,
          drive_total: outcome.driveTotal,
        },
      });
    } catch (err) {
      console.error('[replacing_images] Error:', err);
      await updateProgress('replacing_images', '高解替換失敗，保留低解析度繼續匯入...');
    }

    // 5. 上傳 original.md
    await updateProgress('uploading_original', '上傳原始檔案...');
    await uploadMarkdown(weeklyId, 'original.md', markdownWithUrls);

    // 6. AI 解析
    await updateProgress('ai_parsing', 'AI 解析中...');
    const categoryNames = await getCategoryNames();
    const parsed: ParsedWeekly = await parseWeeklyMarkdown(markdownWithUrls, weeklyId, categoryNames);

    // 原稿 → 解析之間的圖片檢查（改寫階段只能比對解析後的內容，這裡補上前一段）
    const missingAfterParse = findMissingImages(
      markdownWithUrls,
      parsed.categories.flatMap((c) => c.articles.map((a) => a.content)),
    );
    missingImageCount = missingAfterParse.length;
    if (missingImageCount > 0) {
      console.warn(
        `[ai_parsing] 提示：${missingImageCount} 張原稿圖片未出現在任何文稿中（刊頭等非文稿圖片屬正常）：`,
        missingAfterParse.map((i) => i.url),
      );
    }

    // 7. 生成並上傳 clean.md
    await updateProgress('uploading_clean', '上傳整理後檔案...');
    const cleanMarkdown = await generateCleanMarkdown(markdownWithUrls, parsed);
    await uploadMarkdown(weeklyId, 'clean.md', cleanMarkdown);

    // 8. 匯入 docs 版文稿（含 AI 生成 description）
    const totalArticles = parsed.categories.reduce((sum, cat) => sum + cat.articles.length, 0);
    let importedCount = 0;
    let descriptionFailures = 0;

    await updateProgress('importing_docs', `匯入原稿中... 0/${totalArticles}`);

    for (const category of parsed.categories) {
      for (const article of category.articles) {
        // 生成 description（失敗不阻擋匯入：留 NULL，之後可用批次補摘要）
        // 不帶 weeklyId：摘要串流若推到 import topic，進度頁的「n/N」會被摘要文字蓋掉
        let description: string | null = null;
        try {
          description = await generateDescription(article.title, article.content, category.name);
          descriptionFailures = 0;
        } catch (err) {
          descriptionFailures++;
          console.error(`[importing_docs] description 產生失敗，先留空：${article.title.slice(0, 40)}`, err);
          // 逾時或連續失敗代表 AI 整體異常：快速失敗（交給回滾），不要每篇都等滿逾時
          const msg = err instanceof Error ? err.message : String(err);
          if (descriptionFailures >= 2 || /timeout|逾時/i.test(msg)) throw err;
        }

        const inserted = await insertArticle({
          weekly_id: weeklyId,
          category_id: category.category_id,
          platform: 'docs',
          title: article.title,
          description,
          content: article.content,
        });
        insertedArticleIds.push(inserted.id);

        await writeAuditLog({
          user_email: userEmail || null,
          action: 'insert',
          table_name: 'articles',
          record_id: inserted.id,
          old_data: null,
          new_data: inserted as unknown as Record<string, unknown>,
          metadata: { weekly_id: weeklyId, platform: 'docs' },
        });

        importedCount++;
        await updateProgress('importing_docs', `匯入原稿中... ${importedCount}/${totalArticles}`);
      }
    }

    // 9. AI 改寫為 digital 版
    let rewrittenCount = 0;
    const digitalArticles: { id: number; content: string }[] = [];
    await updateProgress('ai_rewriting', `AI 改寫中... 0/${totalArticles}`);

    for (const category of parsed.categories) {
      for (const article of category.articles) {
        const rewritten = await rewriteForDigital(article.title, article.content, weeklyId, category.name);

        const t = normalizeNumbers(rewritten.title);
        const d = rewritten.description !== null ? normalizeNumbers(rewritten.description) : null;
        const c = normalizeNumbers(rewritten.content);
        const totalConv = t.conversions.length + (d?.conversions.length ?? 0) + c.conversions.length;
        if (totalConv > 0) {
          console.log(`[normalize-numbers] "${rewritten.title.slice(0, 40)}": ${totalConv} conversions`);
        }

        const inserted = await insertArticle({
          weekly_id: weeklyId,
          category_id: category.category_id,
          platform: 'digital',
          title: t.text,
          description: d?.text ?? null,
          content: c.text,
        });
        insertedArticleIds.push(inserted.id);

        digitalArticles.push({ id: inserted.id, content: c.text });

        await writeAuditLog({
          user_email: userEmail || null,
          action: 'ai_transform',
          table_name: 'articles',
          record_id: inserted.id,
          old_data: null,
          new_data: inserted as unknown as Record<string, unknown>,
          metadata: {
            weekly_id: weeklyId,
            platform: 'digital',
            model: rewritten.model ?? 'default',
            source_title: article.title,
            number_conversions: totalConv,
          },
        });

        rewrittenCount++;
        await updateProgress('ai_rewriting', `AI 改寫中... ${rewrittenCount}/${totalArticles}`);
      }
    }

    // 原稿與數位版都已完整寫入：之後（語音、收尾）的失敗不再回滾文稿
    insertedArticleIds.length = 0;

    // 10. 生成語音和字幕
    let audioCount = 0;
    await updateProgress('generating_audio', `語音生成中... 0/${digitalArticles.length}`);

    for (const article of digitalArticles) {
      try {
        const result = await generateArticleAudio(weeklyId, article.id, article.content, async (msg) => {
          await updateProgress('generating_audio', `語音生成 ${audioCount + 1}/${digitalArticles.length} — ${msg}`);
        });
        console.log(`[generating_audio] Article ${article.id}: ${result.duration.toFixed(1)}s`);
      } catch (err) {
        // 語音生成失敗不阻擋整個匯入流程
        console.error(`[generating_audio] Article ${article.id} failed:`, err);
      }
      audioCount++;
      await updateProgress('generating_audio', `語音生成中... ${audioCount}/${digitalArticles.length}`);
    }

    // 完成
    await writeAuditLog({
      user_email: userEmail || null,
      action: 'import',
      table_name: null,
      record_id: null,
      old_data: null,
      new_data: null,
      metadata: { weekly_id: weeklyId, step: 'completed', total_articles: totalArticles, possibly_missing_images_after_parse: missingImageCount },
    });

    await updateProgress('completed', `完成！共匯入 ${totalArticles} 篇文稿`);

    // 清理 streaming channel
    if (weeklyId) await cleanupChannel(weeklyId);

    // 清除進度（延遲幾秒讓前端有時間顯示完成狀態）
    setTimeout(() => {
      if (weeklyId) clearImportProgress(weeklyId);
    }, 5000);

  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);

    // 回滾本次已寫入的文稿（失敗本身不蓋掉原始錯誤）
    let rolledBack = 0;
    if (insertedArticleIds.length > 0) {
      try {
        await deleteArticlesByIds(insertedArticleIds);
        rolledBack = insertedArticleIds.length;
        console.warn(`[import] 失敗，已回滾本次寫入的 ${rolledBack} 篇文稿`);
      } catch (rollbackErr) {
        console.error('[import] 回滾文稿失敗，需手動清理 article ids:', insertedArticleIds, rollbackErr);
      }
    }

    await updateProgress('failed', undefined, errorMessage);

    await writeAuditLog({
      user_email: userEmail || null,
      action: 'import',
      table_name: null,
      record_id: null,
      old_data: null,
      new_data: null,
      metadata: {
        weekly_id: weeklyId ?? null,
        step: 'failed',
        error: errorMessage,
        rolled_back_article_ids: rolledBack > 0 ? [...insertedArticleIds] : [],
        ...(insertedArticleIds.length > 0 && rolledBack === 0
          ? { rollback_failed: true, pending_cleanup_article_ids: [...insertedArticleIds] }
          : {}),
      },
    });

    // 清理 streaming channel
    if (weeklyId) await cleanupChannel(weeklyId);

    throw error;
  }
}
