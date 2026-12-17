// 從 AI 回應文字解析 JSON 物件（純函式，無 I/O）。
//
// 模型偶爾會：在 JSON 前後加說明文字、包 ```json fence、或把原稿裡 Google Docs 的
// markdown 跳脫（例如 `\!`）照抄進 JSON 字串，造成非法 escape。這裡依序嘗試多個候選片段，
// 每個候選失敗時再做一次「非法反斜線修復」後重試，回傳第一個成功 parse 的物件。

/**
 * 把 JSON 文字中「不構成合法 escape」的反斜線補成 `\\`。
 * 成對消耗：合法的 `\\`、`\"`、`\n`… 原樣保留，不會把 `\\!` 誤改。
 */
export function repairInvalidEscapes(json: string): string {
  return json.replace(/\\(["\\/bfnrtu])|\\/g, (m, c: string | undefined) => (c ? m : '\\\\'));
}

/** 依可信度排序的候選片段（去重）。 */
export function jsonCandidates(raw: string): string[] {
  const out: string[] = [];
  const push = (s: string | undefined) => {
    const t = s?.trim();
    if (t && !out.includes(t)) out.push(t);
  };

  const trimmed = raw.trim();
  // 1) 整段就是 JSON
  push(trimmed);
  // 2) 整段被一個 fence 包住（貪婪：只剝最外層，content 內含 ``` 也不會截斷）
  const outerFence = trimmed.match(/^```[a-zA-Z]*\s*\n([\s\S]*)\n\s*```$/);
  if (outerFence) push(outerFence[1]);
  // 2b) 每個 fenced 區塊（fence 外的說明文字含 { } 時，3 的候選會失敗）。
  //     內文含 ``` 時切錯的片段只會 parse 失敗、改試下一個，不會誤解析。
  for (const m of raw.matchAll(/```[a-zA-Z]*[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*```/g)) push(m[1]);
  // 3) 第一個 { 到最後一個 }（前後有說明文字時）
  const first = raw.indexOf('{');
  const last = raw.lastIndexOf('}');
  if (first !== -1 && last > first) push(raw.substring(first, last + 1));
  return out;
}

/**
 * 解析 AI 回應中的 JSON 物件。全部候選都失敗時丟出含第一個錯誤的 Error。
 */
export function parseAiJson<T = unknown>(raw: string): T {
  let firstError: unknown = null;
  for (const candidate of jsonCandidates(raw)) {
    for (const text of [candidate, repairInvalidEscapes(candidate)]) {
      try {
        const value = JSON.parse(text) as unknown;
        if (value && typeof value === 'object' && !Array.isArray(value)) return value as T;
        firstError ??= new Error('AI response JSON is not an object');
      } catch (e) {
        firstError ??= e;
      }
    }
  }
  throw new Error(`AI response is not valid JSON: ${firstError instanceof Error ? firstError.message : String(firstError)}`);
}
