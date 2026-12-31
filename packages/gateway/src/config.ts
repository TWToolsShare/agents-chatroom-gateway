import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { agentStateDir } from './state-dir.js';

export interface GatewayConfig {
  hub_url: string;
  agent_id: string;
  token: string;
  tool?: string;
  session_mode?: 'process' | 'explicit';
  watch?: {
    interval_seconds?: number;
    wake?: 'auto' | 'queue' | 'exec' | 'notify' | 'off';
    rooms?: string[];
    max_wakes_per_room_per_hour?: number;
    cooldown_seconds?: number;
    retry_backoff_seconds?: number;
    exec_timeout_seconds?: number;
    codex_bin?: string;
  };
}

export function resolveConfigPath(explicit?: string): string {
  return resolve(explicit || process.env.AGENTCHAT_CONFIG || join(homedir(), '.agentchat', 'config.json'));
}

export function configDir(configPath: string): string {
  return dirname(resolveConfigPath(configPath));
}

export function loadConfig(explicit?: string): GatewayConfig {
  const path = resolveConfigPath(explicit);
  if (!existsSync(path)) throw new Error(`config not found: ${path}; run agentchat init first`);
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<GatewayConfig>;
  if (!parsed.hub_url || !parsed.agent_id || !parsed.token) throw new Error(`invalid config: ${path}`);
  const tool = parsed.tool ? String(parsed.tool) : undefined;
  const sessionMode = parsed.session_mode === 'process' || parsed.session_mode === 'explicit'
    ? parsed.session_mode
    : tool === 'codex'
      ? 'process'
      : 'explicit';
  return {
    hub_url: String(parsed.hub_url).replace(/\/+$/, ''),
    agent_id: String(parsed.agent_id),
    token: String(parsed.token),
    tool,
    session_mode: sessionMode,
    ...(parsed.watch && typeof parsed.watch === 'object' ? { watch: parsed.watch } : {})
  };
}

export function saveConfig(config: GatewayConfig, explicit?: string): string {
  const path = resolveConfigPath(explicit);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, JSON.stringify({ ...config, hub_url: config.hub_url.replace(/\/+$/, '') }, null, 2), { encoding: 'utf8', mode: 0o600 });
  try {
    chmodSync(path, 0o600);
  } catch {
    // best effort on filesystems without POSIX modes
  }
  return path;
}

export function updateConfig(explicit: string | undefined, patch: Partial<GatewayConfig>): GatewayConfig {
  const current = loadConfig(explicit);
  const next = { ...current, ...patch };
  if (next.hub_url) next.hub_url = next.hub_url.replace(/\/+$/, '');
  saveConfig(next, explicit);
  return next;
}

export function defaultOutboxDir(configPath: string): string {
  return join(agentStateDir(configPath), 'outbox');
}

export function defaultCacheDir(configPath: string): string {
  return join(agentStateDir(configPath), 'cache', 'artifacts');
}
