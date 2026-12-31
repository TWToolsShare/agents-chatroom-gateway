import { basename, dirname, join, resolve } from 'node:path';

/**
 * Per-config local state directory: `~/.agentchat/codex/`, `~/.agentchat/trae/` ...
 * Keeps multiple agents on the same machine (different config files) fully isolated:
 * threads.json, watch-state.json, watch.lock, watch.log, watch/, auto-turn.json.
 */
export function agentStateDir(configPath: string): string {
  const resolved = resolve(configPath);
  const stem = basename(resolved).replace(/\.json$/i, '').replace(/[^a-zA-Z0-9_-]/g, '-') || 'agent';
  return join(dirname(resolved), stem);
}
