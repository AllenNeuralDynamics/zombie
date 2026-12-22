import { buildSync } from '../../web/node_modules/esbuild/lib/main.js';
import { fileURLToPath } from 'node:url';

const result = buildSync({
  entryPoints: [fileURLToPath(new URL('./app.js', import.meta.url))],
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  write: false,
  logLevel: 'silent',
});
process.stdout.write(result.outputFiles[0].contents);
