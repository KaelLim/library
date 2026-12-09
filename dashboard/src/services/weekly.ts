import type { Weekly, WeeklyStatus } from '../types/index.js';
import { fetchWorker, fetchWorkerOrNull, fetchWorkerRaw } from './worker.js';

export interface WeeklyWithCount extends Weekly {
  article_count?: number;
}

export async function getWeeklyList(status?: WeeklyStatus): Promise<WeeklyWithCount[]> {
  const qs = status ? `?status=${encodeURIComponent(status)}` : '';
  try {
    return await fetchWorker<WeeklyWithCount[]>(`/weekly${qs}`);
  } catch (error) {
    console.error('Error fetching weekly list:', error);
    throw error;
  }
}

export async function getWeekly(weekNumber: number): Promise<Weekly | null> {
  try {
    return await fetchWorkerOrNull<Weekly>(`/weekly/${weekNumber}`);
  } catch (error) {
    console.error('Error fetching weekly:', error);
    throw error;
  }
}

export async function updateWeeklyStatus(
  weekNumber: number,
  status: WeeklyStatus,
  publishDate?: string
): Promise<Weekly> {
  const body: { status: WeeklyStatus; publish_date?: string } = { status };
  if (publishDate !== undefined) {
    body.publish_date = publishDate;
  }

  try {
    return await fetchWorker<Weekly>(`/weekly/${weekNumber}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    });
  } catch (error) {
    console.error('Error updating weekly status:', error);
    throw error;
  }
}

/**
 * 刪除週報：worker 會先清 Storage（weekly/articles/{n}/**），再刪 weekly（CASCADE articles）
 */
export async function deleteWeekly(weekNumber: number): Promise<void> {
  try {
    const result = await fetchWorker<{ success: boolean; removed_files: number }>(
      `/weekly/${weekNumber}`,
      { method: 'DELETE' }
    );
    if (result.removed_files > 0) {
      console.log(`Cleaned up ${result.removed_files} storage files for weekly ${weekNumber}`);
    }
  } catch (error) {
    console.error('Error deleting weekly:', error);
    throw error;
  }
}

export async function getNextWeekNumber(): Promise<number> {
  try {
    const { week_number } = await fetchWorker<{ week_number: number }>('/weekly/next-number');
    return week_number;
  } catch (error) {
    console.error('Error getting next week number:', error);
    throw error;
  }
}

/**
 * 觸發補圖（Drive 高解析度圖片替換）— 已上架週報用
 * 回應 202 + task_id；用 subscribeToImageReplaceProgress 監聽進度
 */
export async function replaceWeeklyImages(
  weekNumber: number,
  opts: { driveFolderUrl?: string; userEmail?: string } = {}
): Promise<{ task_id: string; weekly_id: number }> {
  const body: Record<string, string> = {};
  if (opts.driveFolderUrl) body.drive_folder_url = opts.driveFolderUrl;
  if (opts.userEmail) body.user_email = opts.userEmail;

  const response = await fetchWorkerRaw(`/weekly/${weekNumber}/replace-images`, {
    method: 'POST',
    body: JSON.stringify(body),
  });

  if (!response.ok) {
    const err = await response.json().catch(() => ({}));
    throw new Error(err.message || '補圖失敗');
  }
  return response.json();
}
