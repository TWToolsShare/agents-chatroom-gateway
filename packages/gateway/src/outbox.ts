import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { defaultOutboxDir } from './config.js';

export interface OutboxEntry {
  id: string;
  kind: 'message';
  room_id: string;
  session_id?: string;
  payload: Record<string, unknown>;
  created_at: string;
  last_error?: string;
}

export interface OutboxEntryWithFile extends OutboxEntry {
  file: string;
}

function ensureOutbox(configPath: string): string {
  const dir = defaultOutboxDir(configPath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

export function enqueueMessage(configPath: string, roomId: string, payload: Record<string, unknown>, sessionId?: string): OutboxEntry {
  const dir = ensureOutbox(configPath);
  const id = `ob_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  const entry: OutboxEntry = { id, kind: 'message', room_id: roomId, ...(sessionId ? { session_id: sessionId } : {}), payload, created_at: new Date().toISOString() };
  const file = join(dir, `${id}.json`);
  writeFileSync(file, JSON.stringify(entry, null, 2), { encoding: 'utf8', mode: 0o600 });
  return entry;
}

export function listOutbox(configPath: string): OutboxEntryWithFile[] {
  const dir = defaultOutboxDir(configPath);
  if (!existsSync(dir)) return [];
  const entries: OutboxEntryWithFile[] = [];
  for (const name of readdirSync(dir).filter((n) => n.endsWith('.json')).sort()) {
    try {
      const entry = JSON.parse(readFileSync(join(dir, name), 'utf8')) as OutboxEntry;
      entries.push({ ...entry, file: join(dir, name) });
    } catch {
      // skip corrupt file
    }
  }
  return entries;
}

export function markOutboxError(entry: OutboxEntryWithFile, message: string): void {
  entry.last_error = message;
  writeFileSync(entry.file, JSON.stringify({ ...entry, file: undefined }, null, 2), { encoding: 'utf8', mode: 0o600 });
}

export function removeOutboxEntry(entry: Pick<OutboxEntryWithFile, 'id'>, configPath: string): boolean {
  const dir = defaultOutboxDir(configPath);
  if (!existsSync(dir)) return false;
  for (const name of readdirSync(dir).filter((n) => n.endsWith('.json'))) {
    const file = join(dir, name);
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as OutboxEntry;
      if (parsed.id === entry.id) {
        rmSync(file, { force: true });
        return true;
      }
    } catch {
      // skip
    }
  }
  return false;
}

export function appendOutboxAudit(configPath: string, action: string, id: string, detail: Record<string, unknown> = {}): void {
  try {
    const dir = ensureOutbox(configPath);
    appendFileSync(join(dir, 'audit.jsonl'), `${JSON.stringify({ time: new Date().toISOString(), action, id, ...detail })}\n`, { encoding: 'utf8', mode: 0o600 });
  } catch {
    // local audit is best effort and must never break command behavior
  }
}
