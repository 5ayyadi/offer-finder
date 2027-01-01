// Background continuation of a watched search run: one slice, the user's new
// picks, and the next slice enqueued until the run is done (lib/continue-run.js).
// Enqueued after 🔎 Search when the first slice could not finish, and by itself.
import { runSliceAndReport } from '../lib/continue-run.js';

export default async function (input) {
  const { userId, chatId, searchId, statusMessageId, attempt } = input ?? {};
  if (!userId || !chatId || !searchId || !statusMessageId) return;
  await runSliceAndReport({ userId, chatId, searchId, statusMessageId, attempt: attempt ?? 0 });
}
