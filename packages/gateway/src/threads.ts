import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { agentStateDir } from './state-dir.js';

export interface ThreadTarget {
  room_id: string;
  session_id: string;
  thread_id: string;
  workspace: string;
  updated_at: string;
}

export function threadsPath(configPath: string): string {
  return join(agentStateDir(configPath), 'threads.json');
}

function readAll(configPath: string): Record<string, ThreadTarget> {
  const file = threadsPath(configPath);
  if (!existsSync(file)) return {};
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, ThreadTarget>) : {};
  } catch {
    return {};
  }
}

export function recordThreadTarget(configPath: string, target: ThreadTarget): void {
  const all = readAll(configPath);
  all[target.room_id] = target;
  const file = threadsPath(configPath);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(all, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  try {
    chmodSync(tmp, 0o600);
  } catch {
    // best effort on filesystems without POSIX modes
  }
  renameSync(tmp, file);
}

export function getThreadTarget(configPath: string, roomId: string): ThreadTarget | null {
  const target = readAll(configPath)[roomId];
  if (!target || typeof target.thread_id !== 'string' || !target.thread_id) return null;
  return target;
}

export function listThreadTargets(configPath: string): Record<string, ThreadTarget> {
  return readAll(configPath);
}
