import { describe, it, expect } from 'vitest';
import { sanitizeDescription } from '../../src/services/ai-rewriter.js';

describe('sanitizeDescription', () => {
  it.each([
    ['一般摘要', '一般摘要'],
    ['"摘要內容"', '摘要內容'],
    ['「摘要內容」', '摘要內容'],
    ['“摘要內容”', '摘要內容'],
    ['摘要：慈濟志工義診', '慈濟志工義診'],
    ['Description: abc', 'abc'],
    ['```\n摘要內容\n```', '摘要內容'],
    ['第一行\n第二行', '第一行第二行'],
    ['volunteers\nheld a clinic', 'volunteers held a clinic'],
    ['**重點**摘要', '重點摘要'],
    ['  \n ', ''],
  ])('%j → %j', (input, expected) => {
    expect(sanitizeDescription(input)).toBe(expected);
  });

  it('不剝不成對的引號（內文引用）', () => {
    expect(sanitizeDescription('「感恩」是他常說的話')).toBe('「感恩」是他常說的話');
    expect(sanitizeDescription('「感恩」與「尊重」')).toBe('「感恩」與「尊重」');
  });
});
