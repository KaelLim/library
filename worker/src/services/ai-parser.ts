import type { ParsedCategory, ParsedWeekly } from '../types/index.js';
import { parseAiJson } from './ai-json.js';
import { runSessionWithStreaming } from './session-streamer.js';
import { loadSkillSystemPrompt } from './skill-loader.js';

export async function parseWeeklyMarkdown(
  markdown: string,
  weeklyId: number,
  categories: Map<number, string>
): Promise<ParsedWeekly> {
  const systemPrompt = await loadSkillSystemPrompt('parse-weekly');

  const userPrompt = `CRITICAL OUTPUT CONTRACT (read this first, follow it exactly):
- Your entire response MUST be a single valid JSON object.
- The first character MUST be \`{\`. The last character MUST be \`}\`.
- DO NOT write prose, commentary, headings, markdown, code fences, or any text outside the JSON.
- DO NOT prefix with "Here is the JSON" or any explanation. Output the JSON directly.
- All newlines inside string values MUST be escaped as \\n. All double quotes inside string values MUST be escaped as \\".

請解析以下週報 markdown 檔案（weekly_id: ${weeklyId}），輸出結構化 JSON。

再次提醒：只輸出 JSON 物件本身，第一個字元必須是 \`{\`，最後一個字元必須是 \`}\`，中間不可有任何 prose、code fence 或說明文字。

---

${markdown}`;

  const { text: resultText } = await runSessionWithStreaming(userPrompt, {
    weeklyId,
    systemPrompt,
    logTag: 'parse-weekly',
  });

  if (!resultText) {
    throw new Error('No result from AI');
  }

  let raw: unknown;
  try {
    raw = parseAiJson(resultText);
  } catch (e) {
    console.error('[ai-parser] JSON parse failed. AI response preview (first 500 chars):');
    console.error(resultText.substring(0, 500));
    console.error('[ai-parser] AI response tail (last 200 chars):');
    console.error(resultText.substring(Math.max(0, resultText.length - 200)));
    throw new Error(`Failed to parse AI response as JSON: ${e instanceof Error ? e.message : e}`);
  }
  return normalizeParsed(raw, weeklyId, categories);
}

/**
 * 驗證並正規化模型的解析結果（純函式）。在寫入 DB 之前擋下不合法的輸出，
 * 避免匯入原稿到一半才撞 category FK、留下部分資料。
 * - category_id 必須是 categories 裡的整數；name 一律由對照表回填（不信任模型產生的名稱）
 * - 同一 category_id 出現多次時合併（保留首次出現的順序）
 * - 每篇 title/content 必須是字串；兩者皆空的篇目略過；有內文卻無標題 → 丟錯
 * - 沒有文稿的分類略過；整份沒有任何文稿 → 丟錯
 */
export function normalizeParsed(
  raw: unknown,
  weeklyId: number,
  categories: Map<number, string>
): ParsedWeekly {
  const rawCategories = (raw as { categories?: unknown })?.categories;
  if (!Array.isArray(rawCategories)) {
    throw new Error('AI response missing required field: categories');
  }

  const merged = new Map<number, ParsedCategory>();
  rawCategories.forEach((cat: unknown, ci: number) => {
    const c = cat as { category_id?: unknown; articles?: unknown };
    const id = typeof c?.category_id === 'string' ? Number(c.category_id) : c?.category_id;
    if (typeof id !== 'number' || !Number.isInteger(id) || !categories.has(id)) {
      throw new Error(
        `AI 解析結果第 ${ci + 1} 個分類的 category_id 不合法：${JSON.stringify(c?.category_id)}（允許：${[...categories.keys()].join(', ')}）`
      );
    }
    if (!Array.isArray(c.articles)) {
      throw new Error(`Category ${id} missing required field: articles`);
    }
    const target = merged.get(id) ?? { category_id: id, name: categories.get(id)!, sort_order: id, articles: [] };
    c.articles.forEach((art: unknown, ai: number) => {
      const a = art as { title?: unknown; content?: unknown };
      if (typeof a?.title !== 'string' || typeof a?.content !== 'string') {
        throw new Error(`分類 ${id} 第 ${ai + 1} 篇的 title/content 不是字串`);
      }
      const title = a.title.trim();
      const content = a.content.trim();
      if (!title && !content) return;
      if (!title) throw new Error(`分類 ${id} 第 ${ai + 1} 篇缺少標題`);
      target.articles.push({ title, content });
    });
    merged.set(id, target);
  });

  const result = [...merged.values()].filter((c) => c.articles.length > 0);
  if (result.length === 0) {
    throw new Error('AI 解析結果沒有任何文稿');
  }
  return { weekly_id: weeklyId, categories: result };
}

export async function generateCleanMarkdown(
  originalMarkdown: string,
  parsed: ParsedWeekly
): Promise<string> {
  // 根據解析結果重新生成乾淨的 markdown
  const lines: string[] = [];

  for (const category of parsed.categories) {
    lines.push(`# ${category.name}`);
    lines.push('');

    for (const article of category.articles) {
      lines.push(`## ${article.title}`);
      lines.push('');
      lines.push(article.content);
      lines.push('');
      lines.push('---');
      lines.push('');
    }
  }

  return lines.join('\n').trim();
}
