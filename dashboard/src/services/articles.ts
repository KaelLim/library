import type { Article, Category, Platform } from '../types/index.js';
import { fetchWorker, fetchWorkerOrNull } from './worker.js';

export interface ArticleWithCategory extends Article {
  category: Category;
}

export async function getArticles(
  weeklyId: number,
  platform?: Platform,
  categoryId?: number
): Promise<ArticleWithCategory[]> {
  const params = new URLSearchParams({ weekly_id: String(weeklyId) });
  if (platform) {
    params.set('platform', platform);
  }
  if (categoryId) {
    params.set('category_id', String(categoryId));
  }

  try {
    return await fetchWorker<ArticleWithCategory[]>(`/articles?${params}`);
  } catch (error) {
    console.error('Error fetching articles:', error);
    throw error;
  }
}

export async function getArticle(id: number): Promise<ArticleWithCategory | null> {
  try {
    return await fetchWorkerOrNull<ArticleWithCategory>(`/articles/${id}`);
  } catch (error) {
    console.error('Error fetching article:', error);
    throw error;
  }
}

export async function updateArticle(
  id: number,
  updates: { title?: string; content?: string }
): Promise<Article> {
  try {
    return await fetchWorker<Article>(`/articles/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(updates),
    });
  } catch (error) {
    console.error('Error updating article:', error);
    throw error;
  }
}

export async function getCategories(): Promise<Category[]> {
  try {
    return await fetchWorker<Category[]>('/categories');
  } catch (error) {
    console.error('Error fetching categories:', error);
    throw error;
  }
}

export async function getArticleCountsByCategory(
  weeklyId: number,
  platform: Platform
): Promise<Map<number, number>> {
  const params = new URLSearchParams({ weekly_id: String(weeklyId), platform });

  let data: Record<string, number>;
  try {
    data = await fetchWorker<Record<string, number>>(`/articles/counts?${params}`);
  } catch (error) {
    console.error('Error fetching article counts:', error);
    throw error;
  }

  const counts = new Map<number, number>();
  for (const [categoryId, count] of Object.entries(data || {})) {
    counts.set(Number(categoryId), count);
  }

  return counts;
}
