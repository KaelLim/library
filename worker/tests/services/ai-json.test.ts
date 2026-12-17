import { describe, it, expect } from 'vitest';
import { parseAiJson, repairInvalidEscapes, jsonCandidates } from '../../src/services/ai-json.js';

describe('repairInvalidEscapes', () => {
  it('把非法的 \\! 補成 \\\\!', () => {
    expect(repairInvalidEscapes('{"a":"hi\\!"}')).toBe('{"a":"hi\\\\!"}');
  });

  it('合法 escape 原樣保留（含 \\\\! 不被誤改）', () => {
    const ok = '{"a":"x\\ny\\"z\\\\!\\u4e2d\\t"}';
    expect(repairInvalidEscapes(ok)).toBe(ok);
  });
});

describe('parseAiJson', () => {
  it('純 JSON', () => {
    expect(parseAiJson('{"a":1}')).toEqual({ a: 1 });
  });

  it('前後有說明文字', () => {
    expect(parseAiJson('好的，結果如下：\n{"a":1}\n以上。')).toEqual({ a: 1 });
  });

  it('外層 ```json fence', () => {
    expect(parseAiJson('```json\n{"a":1}\n```')).toEqual({ a: 1 });
  });

  it('沒有外層 fence、content 內含 ``` 不會被截斷', () => {
    const raw = JSON.stringify({ content: '程式碼：\n```js\nx()\n```\n結束' });
    expect(parseAiJson<{ content: string }>(raw).content).toContain('結束');
  });

  it('外層 fence 且 content 內含 ```（貪婪剝最外層）', () => {
    const inner = JSON.stringify({ content: 'a\n```\nb\n```\nc' });
    expect(parseAiJson<{ content: string }>('```json\n' + inner + '\n```').content).toBe('a\n```\nb\n```\nc');
  });

  it('Google Docs 跳脫 \\! 照抄進字串仍可解析，並保留原文', () => {
    const raw = '{"content":"太好了\\!"}';
    expect(parseAiJson<{ content: string }>(raw).content).toBe('太好了\\!');
  });

  it('fence 前的說明文字含 { } 仍取 fence 內 JSON', () => {
    expect(parseAiJson('我會依 {category_id} 輸出：\n```json\n{"a":1}\n```')).toEqual({ a: 1 });
  });

  it('fence 後的註解含 { } 仍取 fence 內 JSON', () => {
    expect(parseAiJson('```json\n{"a":1}\n```\n註：共 {1} 類')).toEqual({ a: 1 });
  });

  it('不是物件時丟錯', () => {
    expect(() => parseAiJson('[1,2]')).toThrow(/not an object|not valid JSON/);
  });

  it('完全不是 JSON 時丟錯', () => {
    expect(() => parseAiJson('抱歉，我無法處理')).toThrow(/not valid JSON/);
  });

  it('候選去重', () => {
    expect(jsonCandidates('{"a":1}')).toEqual(['{"a":1}']);
  });
});
