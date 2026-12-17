// Markdown 圖片工具（純函式，無 I/O）。比對一律用 URL，不用整段 `![alt](url)`：
// 模型被允許調整圖說（alt），用整段語法比對會把「改過圖說的圖」誤判為遺漏而重複補圖。

// url 可為 <...>（比對前剝掉角括號）；可選 title："…"、'…'、(…)
const IMAGE_REGEX = /!\[([^\]]*)\]\(\s*(<[^>]*>|[^)\s]+)(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\s*\)/g;

export interface MarkdownImage {
  syntax: string;
  alt: string;
  url: string;
}

export function extractImages(markdown: string): MarkdownImage[] {
  const out: MarkdownImage[] = [];
  for (const m of markdown.matchAll(IMAGE_REGEX)) {
    const url = m[2].startsWith('<') && m[2].endsWith('>') ? m[2].slice(1, -1).trim() : m[2];
    out.push({ syntax: m[0], alt: m[1], url });
  }
  return out;
}

export function extractImageUrls(markdown: string): Set<string> {
  return new Set(extractImages(markdown).map((i) => i.url));
}

/** source 中出現、但 targets 全部都沒有的圖片（以 URL 判斷，依 source 順序、URL 去重）。 */
export function findMissingImages(source: string, targets: string[]): MarkdownImage[] {
  const present = new Set<string>();
  for (const t of targets) for (const url of extractImageUrls(t)) present.add(url);
  const seen = new Set<string>();
  return extractImages(source).filter((img) => {
    if (present.has(img.url) || seen.has(img.url)) return false;
    seen.add(img.url);
    return true;
  });
}

/**
 * 確保 original 的每張圖（以 URL 判斷）都還在 rewritten 中；缺的以原稿語法補到文末。
 */
export function ensureImagesPreserved(original: string, rewritten: string): { content: string; restored: number } {
  const missing = findMissingImages(original, [rewritten]);
  if (missing.length === 0) return { content: rewritten, restored: 0 };
  return {
    content: rewritten + '\n\n' + missing.map((i) => i.syntax).join('\n\n'),
    restored: missing.length,
  };
}
