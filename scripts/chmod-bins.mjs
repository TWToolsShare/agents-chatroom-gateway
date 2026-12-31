import { chmodSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
for (const file of ['../packages/gateway/dist/cli.js', '../packages/gateway/dist/mcp.js']) {
  const target = resolve(here, file);
  if (existsSync(target)) chmodSync(target, 0o755);
}
