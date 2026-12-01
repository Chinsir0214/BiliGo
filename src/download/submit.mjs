export async function enqueueBatchItems(requests, startDownloads) {
  if (!requests.length) return [];
  const result = await startDownloads(requests);
  const tasks = result?.tasks;
  if (!Array.isArray(tasks) || tasks.length !== requests.length || requests.some((_, index) => !tasks[index]?.id)) {
    throw new Error('下载队列未返回完整的任务编号');
  }
  return tasks;
}
