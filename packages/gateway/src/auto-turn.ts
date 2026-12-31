import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { agentStateDir } from './state-dir.js';

export interface AutoTurnOverride {
  token: string;
  room_id: string;
  expires_at: string;
}

/** MCP tools exposed to an auto-woken turn. Everything else is hidden by the gateway MCP server. */
export const AUTO_TURN_ALLOWED_TOOLS = new Set([
  'whoami',
  'session_open',
  'session_bind',
  'rooms_list',
  'room_brief',
  'inbox_check',
  'inbox_ack',
  'thread_read',
  'message_send',
  'artifact_list',
  'whiteboard_list',
  'whiteboard_get',
  'approval_request',
  'approval_check'
]);

export function autoTurnOverridePath(configPath: string): string {
  return join(agentStateDir(configPath), 'auto-turn.json');
}

export function readAutoTurnOverride(configPath: string, nowMs = Date.now()): AutoTurnOverride | null {
  const file = autoTurnOverridePath(configPath);
  if (!existsSync(file)) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<AutoTurnOverride>;
    if (!parsed || typeof parsed.token !== 'string' || !parsed.token) return null;
    if (typeof parsed.room_id !== 'string' || !parsed.room_id) return null;
    if (typeof parsed.expires_at !== 'string') return null;
    const expires = Date.parse(parsed.expires_at);
    if (!Number.isFinite(expires) || expires <= nowMs) return null;
    return { token: parsed.token, room_id: parsed.room_id, expires_at: parsed.expires_at };
  } catch {
    return null;
  }
}

export function writeAutoTurnOverride(configPath: string, override: AutoTurnOverride): string {
  const file = autoTurnOverridePath(configPath);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(override, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  renameSync(tmp, file);
  return file;
}

export function clearAutoTurnOverride(configPath: string): void {
  try {
    unlinkSync(autoTurnOverridePath(configPath));
  } catch {
    // already gone
  }
}

export function isAutoTurnToolAllowed(name: string): boolean {
  return AUTO_TURN_ALLOWED_TOOLS.has(name);
}
