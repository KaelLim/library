import { describe, it, expect } from 'vitest';
import { extractImages, findMissingImages, ensureImagesPreserved } from '../../src/services/markdown-images.js';

const A = 'https://x.test/storage/v1/object/public/weekly/1/1-1-1.jpg';
const B = 'https://x.test/storage/v1/object/public/weekly/1/1-1-2.jpg';

describe('extractImages', () => {
  it('取出 alt 與 url', () => {
    expect(extractImages(`前文 ![圖說](${A}) 後文 ![](${B})`)).toEqual([
      { syntax: `![圖說](${A})`, alt: '圖說', url: A },
      { syntax: `![](${B})`, alt: '', url: B },
    ]);
  });
});

describe('extractImages 語法變體', () => {
  it.each([
    [`![a](<${A}>)`, A],
    [`![a](${A} "T")`, A],
    [`![a](${A} 'T')`, A],
    [`![a](${A} (T))`, A],
    [`![a]( ${A} )`, A],
  ])('%s', (md, url) => {
    expect(extractImages(md).map((i) => i.url)).toEqual([url]);
  });

  it('<url> 與 (url) 視為同一張圖，不重複補', () => {
    expect(ensureImagesPreserved(`![a](<${A}>)`, `![b](${A})`).restored).toBe(0);
  });
});

describe('ensureImagesPreserved', () => {
  it('圖說被改寫不算遺漏、不重複補圖', () => {
    const original = `內文\n\n![原圖說](${A})`;
    const rewritten = `改寫\n\n![改寫後的圖說](${A})`;
    expect(ensureImagesPreserved(original, rewritten)).toEqual({ content: rewritten, restored: 0 });
  });

  it('真的遺漏的圖以原稿語法補到文末', () => {
    const original = `![a](${A})\n\n![b](${B})`;
    const rewritten = `改寫\n\n![a2](${A})`;
    const r = ensureImagesPreserved(original, rewritten);
    expect(r.restored).toBe(1);
    expect(r.content).toBe(`${rewritten}\n\n![b](${B})`);
  });

  it('原稿沒有圖片時不動', () => {
    expect(ensureImagesPreserved('純文字', '改寫')).toEqual({ content: '改寫', restored: 0 });
  });
});

describe('findMissingImages', () => {
  it('以 URL 跨多篇比對、同 URL 只回報一次', () => {
    const source = `![](${A})\n![](${B})\n![重複](${B})`;
    expect(findMissingImages(source, [`![x](${A})`, '無圖']).map((i) => i.url)).toEqual([B]);
  });
});
