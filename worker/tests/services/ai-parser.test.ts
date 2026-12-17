import { describe, it, expect } from 'vitest';
import { normalizeParsed } from '../../src/services/ai-parser.js';

const CATS = new Map<number, string>([
  [1, '證嚴上人開示'],
  [2, '本週要聞'],
  [8, '環保'],
]);

describe('normalizeParsed', () => {
  it('name 由對照表回填、weekly_id 由程式指定', () => {
    const r = normalizeParsed(
      { weekly_id: 999, categories: [{ category_id: 2, name: '模型亂取的名', articles: [{ title: ' 標題 ', content: '內文' }] }] },
      121,
      CATS,
    );
    expect(r).toEqual({
      weekly_id: 121,
      categories: [{ category_id: 2, name: '本週要聞', sort_order: 2, articles: [{ title: '標題', content: '內文' }] }],
    });
  });

  it('字串型 category_id 轉成數字', () => {
    const r = normalizeParsed({ categories: [{ category_id: '8', articles: [{ title: 't', content: 'c' }] }] }, 1, CATS);
    expect(r.categories[0].category_id).toBe(8);
  });

  it('不在對照表的 category_id 在寫入 DB 前就丟錯', () => {
    expect(() =>
      normalizeParsed({ categories: [{ category_id: 9, articles: [{ title: 't', content: 'c' }] }] }, 1, CATS),
    ).toThrow(/category_id 不合法/);
    expect(() =>
      normalizeParsed({ categories: [{ category_id: 1.5, articles: [] }] }, 1, CATS),
    ).toThrow(/category_id 不合法/);
  });

  it('重複分類合併、保留首次出現順序', () => {
    const r = normalizeParsed(
      {
        categories: [
          { category_id: 8, articles: [{ title: 'a', content: '1' }] },
          { category_id: 1, articles: [{ title: 'b', content: '2' }] },
          { category_id: 8, articles: [{ title: 'c', content: '3' }] },
        ],
      },
      1,
      CATS,
    );
    expect(r.categories.map((c) => [c.category_id, c.articles.map((a) => a.title)])).toEqual([
      [8, ['a', 'c']],
      [1, ['b']],
    ]);
  });

  it('略過空篇目與空分類', () => {
    const r = normalizeParsed(
      {
        categories: [
          { category_id: 1, articles: [{ title: '', content: '  ' }] },
          { category_id: 2, articles: [{ title: 't', content: 'c' }, { title: ' ', content: '' }] },
        ],
      },
      1,
      CATS,
    );
    expect(r.categories).toHaveLength(1);
    expect(r.categories[0].articles).toHaveLength(1);
  });

  it('有內文卻沒標題 → 丟錯', () => {
    expect(() =>
      normalizeParsed({ categories: [{ category_id: 1, articles: [{ title: '', content: '內文' }] }] }, 1, CATS),
    ).toThrow(/缺少標題/);
  });

  it('title/content 不是字串 → 丟錯', () => {
    expect(() =>
      normalizeParsed({ categories: [{ category_id: 1, articles: [{ title: 't' }] }] }, 1, CATS),
    ).toThrow(/不是字串/);
  });

  it('缺 categories 或完全沒有文稿 → 丟錯', () => {
    expect(() => normalizeParsed({}, 1, CATS)).toThrow(/categories/);
    expect(() => normalizeParsed({ categories: [] }, 1, CATS)).toThrow(/沒有任何文稿/);
  });
});
