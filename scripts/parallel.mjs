import { execFile } from 'node:child_process';
import { availableParallelism } from 'node:os';
import { promisify } from 'node:util';

export const exec = promisify(execFile);

// Keep scratch directories alive until every running subprocess has settled.
export async function parallel(tasks) {
  const results = [];
  let next = 0;
  let failure;
  async function worker() {
    while (!failure && next < tasks.length) {
      const index = next++;
      try {
        results[index] = await tasks[index]();
      } catch (error) {
        failure = error;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, availableParallelism(), tasks.length) }, worker));
  if (failure) throw failure;
  return results;
}
