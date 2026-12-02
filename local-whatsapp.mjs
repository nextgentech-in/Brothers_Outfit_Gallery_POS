import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const root = fileURLToPath(new URL('.', import.meta.url));
process.chdir(root);
const token = randomBytes(32).toString('hex');
const dir = join(root, 'whatsapp-bridge');
const bridge = fork(join(dir, 'index.mjs'), [], {
  cwd: dir, execArgv: ['--env-file-if-exists=.env'], stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  env: { ...process.env, WA_BRIDGE_HOST: '127.0.0.1', WA_BRIDGE_PORT: '0', WA_BRIDGE_TOKEN: token }
});
bridge.on('exit', () => {
  console.error('WhatsApp bridge stopped. Close any older POS or bridge window and restart the launcher.');
  process.exit(1);
});
process.on('exit', () => bridge.kill());
const [ready] = await once(bridge, 'message', { signal: AbortSignal.timeout(30000) });
if (!Number.isInteger(ready?.port) || ready.port <= 0) throw new Error('Bridge startup failed.');
Object.assign(process.env, {
  WA_BRIDGE_URL: 'http://127.0.0.1:' + ready.port, WA_BRIDGE_TOKEN: token,
  NODE_ENV: 'development', ADMIN_HOST: '127.0.0.1'
});
await import('./server/index.ts');
