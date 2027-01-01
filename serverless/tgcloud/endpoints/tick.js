// A tick through the CLI: `npx tgcloud run endpoints/tick '{ secret }'` (manual runs, the
// GitHub Actions fallback). The regular schedule is the ticker bot's "/tick" message
// (handlers/message.js). Mini App users could reach endpoints too, hence the secret.
import { EndpointError } from 'sdk';
import { runTick } from '../lib/scheduler.js';
import { TICK_SECRET } from '../lib/secrets.js';
import { VERSION } from '../lib/version.js';

export default async function (input) {
  if (!TICK_SECRET || input?.secret !== TICK_SECRET) throw new EndpointError('forbidden', { code: 'FORBIDDEN' });
  const report = await runTick();
  return { version: VERSION, ...report };
}
