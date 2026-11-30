import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { TRACKED_ROUTES } from './routes.js';

const child = spawn(
  fileURLToPath(new URL('../../.venv/bin/python', import.meta.url)),
  [fileURLToPath(new URL('../docdb_proxy.py', import.meta.url))],
  {
    stdio: 'inherit',
    env: { ...process.env, ZOMBIE_TELEMETRY_PAGES: JSON.stringify(TRACKED_ROUTES) },
  },
);
child.on('error', (error) => { console.error(error.message); process.exit(1); });
child.on('exit', (code) => process.exit(code ?? 1));
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => child.kill(signal));
}
