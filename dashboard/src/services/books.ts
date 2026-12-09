import { fetchWorker, fetchWorkerRaw } from './worker.js';

export interface BookCategory {
  id: number;
  name: string;
  name_en: string | null;
  slug: string;
  folder_id: number | null;
}

export interface Book {
  id: number;
  category_id: number | null;
  book_id: string | null;  // UUID（與 pdf_path 的 UUID 一致）
  title: string;
  introtext: string | null;
  catalogue: string | null;
  author: string | null;
  author_introtext: string | null;
  publisher: string | null;
  isbn: string | null;
  book_date: string | null;
  publish_date: string | null;
  page_count: number | null;
  pdf_path: string | null;
  thumbnail_url: string | null;
  language: string | null;
  turn_page: 'left' | 'right' | null;
  copyright: string | null;
  download: boolean;
  online_purchase: string | null;
  created_at: string;
  updated_at: string;
}

export interface BookWithCategory extends Book {
  category: BookCategory | null;
}

/**
 * 「中文 ／ English」格式；name_en 為 null 時只回中文；空 category 回 fallback。
 * 來源：DB books_category.name_en（單一真相），dashboard 不再維護獨立對照表。
 */
export function getCategoryDisplayName(
  category: { name?: string | null; name_en?: string | null } | null | undefined,
  fallback = '未分類'
): string {
  const name = category?.name ?? '';
  if (!name) return fallback;
  const en = category?.name_en;
  return en ? `${name} ／ ${en}` : name;
}

/**
 * 取得書籍分類列表
 */
export async function getBookCategories(): Promise<BookCategory[]> {
  const result = await fetchWorker<{ success: boolean; categories: BookCategory[] }>(
    '/books/categories'
  );
  return result.categories || [];
}

export interface BookListOptions {
  categoryId?: number;
  offset?: number;
  limit?: number;
}

export interface BookListResult {
  books: BookWithCategory[];
  total: number;
}

/**
 * 取得書籍列表（含分類，支援分頁）
 */
export async function getBookList(opts: BookListOptions = {}): Promise<BookListResult> {
  const { categoryId, offset = 0, limit = 24 } = opts;

  const params = new URLSearchParams({ offset: String(offset), limit: String(limit) });
  if (categoryId) {
    params.set('category_id', String(categoryId));
  }

  const result = await fetchWorker<{ success: boolean; books: BookWithCategory[]; total: number }>(
    `/books?${params}`
  );
  return { books: result.books || [], total: result.total ?? 0 };
}

/**
 * 取得各分類 + 全部的書籍筆數（分頁 UI 的 tab count 用）
 * worker 會對每個分類都給 key（0 也給）；categories 參數保留以維持簽名，
 * 並用來補齊 worker 未回傳的分類（避免 undefined）。
 */
export async function getBookCategoryCounts(
  categories: BookCategory[]
): Promise<Record<string, number>> {
  const result = await fetchWorker<Record<string, number>>('/books/counts');
  const counts: Record<string, number> = { all: result.all ?? 0 };
  for (const cat of categories) {
    counts[cat.id] = result[String(cat.id)] ?? 0;
  }
  return counts;
}

/**
 * 更新書籍（透過 Worker API）
 */
export async function updateBook(id: number, updates: Partial<Omit<Book, 'id' | 'created_at' | 'updated_at'>>): Promise<Book> {
  const response = await fetchWorkerRaw(`/books/${id}`, {
    method: 'PUT',
    body: JSON.stringify(updates),
  });

  if (!response.ok) {
    const error = await response.json();
    throw new Error(error.message || '更新失敗');
  }

  const result = await response.json();
  return result.book;
}

/**
 * 更新書籍封面（Worker multipart API）
 */
export async function uploadBookCover(
  id: number,
  file: File
): Promise<{ thumbnail_url: string; book: Book }> {
  const formData = new FormData();
  formData.append('cover_file', file);

  const response = await fetchWorkerRaw(`/books/${id}/cover`, {
    method: 'POST',
    body: formData,
  });

  if (!response.ok) {
    const error = await response.json();
    throw new Error(error.message || '封面更新失敗');
  }

  return response.json();
}

/**
 * 替換書籍 PDF（Worker multipart API，202 + 背景處理）
 * 透過 subscribeToBookUploadProgress(task_id) 監聽進度
 */
export async function replaceBookPdf(
  id: number,
  pdfFile: File,
  opts: {
    coverFile?: File;
    regenerateThumbnail?: boolean;
    userEmail?: string;
  } = {}
): Promise<{ task_id: string; book_id: number }> {
  const formData = new FormData();

  // Text fields BEFORE file (見 @fastify/multipart 順序需求)
  if (opts.regenerateThumbnail) formData.append('regenerate_thumbnail', 'true');
  if (opts.userEmail) formData.append('user_email', opts.userEmail);
  if (opts.coverFile) formData.append('cover_file', opts.coverFile);
  formData.append('pdf_file', pdfFile);

  const response = await fetchWorkerRaw(`/books/${id}/pdf`, {
    method: 'POST',
    body: formData,
  });

  if (!response.ok) {
    const error = await response.json();
    throw new Error(error.message || 'PDF 替換失敗');
  }

  return response.json();
}

/**
 * 刪除書籍
 */
export async function deleteBook(id: number): Promise<void> {
  await fetchWorker<{ success: boolean; message: string }>(`/books/${id}`, { method: 'DELETE' });
}
