import { readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export interface DiscoveredThread {
  thread_id: string;
  workspace: string;
  file: string;
  mtime_ms: number;
  last_user_prompt_at?: string | null;
}

export interface DiscoveryOptions {
  codexHome?: string;
  maxAgeDays?: number;
  maxFiles?: number;
  /** Hub agent session id bound to the room; required for an exact, non-guessing match. */
  sessionId?: string;
}

function codexSessionsDir(codexHome?: string): string {
  return join(codexHome || process.env.CODEX_HOME || join(homedir(), '.codex'), 'sessions');
}

function listRolloutFiles(dir: string, cutoffMs: number): Array<{ file: string; mtime: number }> {
  let entries: string[] = [];
  try {
    entries = readdirSync(dir, { recursive: true }) as string[];
  } catch {
    return [];
  }
  const files: Array<{ file: string; mtime: number }> = [];
  for (const entry of entries) {
    const file = join(dir, entry);
    if (!file.endsWith('.jsonl')) continue;
    try {
      // macOS may clamp utimes far in the past to a sentinel value (~year 2262 when read back).
      // Treat implausible future mtimes as "modified just now" so maxAgeDays still filters old files.
      const mtimeRaw = statSync(file).mtimeMs;
      const mtime = mtimeRaw > Date.now() + 86_400_000 ? Date.now() - 1 : mtimeRaw;
      if (mtime >= cutoffMs) files.push({ file, mtime });
    } catch {
      // raced/deleted
    }
  }
  files.sort((a, b) => b.mtime - a.mtime || b.file.localeCompare(a.file));
  return files;
}

function workspaceOf(file: string): string {
  try {
    const head = readFileSync(file, { encoding: 'utf8', flag: 'r' }).slice(0, 4096);
    const match = head.match(/"cwd":"((?:[^"\\]|\\.)*)"/);
    if (match) return JSON.parse(`"${match[1]}"`);
  } catch {
    // ignore
  }
  return process.cwd();
}

function lastUserPromptAt(file: string): string | null {
  let last: string | null = null;
  try {
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      if (!line || !line.includes('"role":"user"')) continue;
      let parsed: any;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      if (parsed?.type !== 'response_item') continue;
      const payload = parsed.payload;
      if (payload?.type !== 'message' || payload?.role !== 'user') continue;
      const text = (payload.content ?? [])
        .filter((part: any) => part && part.type === 'input_text')
        .map((part: any) => String(part.text ?? ''))
        .join('');
      // The Desktop app injects synthetic user messages (environment/context) - skip them so we
      // only count real human turns.
      if (!text || text.startsWith('<') || text.startsWith('# AGENTS.md') || text.includes('<environment_context>')) continue;
      if (typeof parsed.timestamp === 'string') last = parsed.timestamp;
    }
  } catch {
    // ignore
  }
  return last;
}

/**
 * Best-effort auto-discovery of the Codex thread that last used agentchat in a room.
 * Codex rollout files record MCP tool calls (`"server":"agentchat"`) including the room id
 * in their arguments, so scanning recent sessions for both markers identifies the thread
 * without requiring CODEX_THREAD_ID in the MCP environment.
 */
export function discoverCodexThreadForRoom(roomId: string, opts: DiscoveryOptions = {}): DiscoveredThread | null {
  const sessionId = opts.sessionId;
  // Exact matching only: without the Hub session id we refuse to guess a thread, because a
  // wrong guess would wake an unrelated conversation. Callers fall back to a human notification.
  if (!sessionId) return null;
  const maxAgeDays = opts.maxAgeDays ?? 7;
  const maxFiles = opts.maxFiles ?? 200;
  const cutoffMs = Date.now() - maxAgeDays * 86_400_000;
  const candidates = listRolloutFiles(codexSessionsDir(opts.codexHome), cutoffMs).slice(0, maxFiles);
  const matches: Array<{ thread: DiscoveredThread; score: number }> = [];
  for (const { file, mtime } of candidates) {
    let content: string;
    try {
      content = readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    // The rollout must show the agentchat MCP tool output containing this exact Hub session id
    // (and the room), which is only true for the Codex thread that created/took over the session.
    if (!(content.includes('mcp__agentchat') || content.includes('"agentchat"')) || !content.includes(roomId)) continue;
    if (!hasSessionOpenObject(content, sessionId)) continue;
    const roomBound = true;
    const name = file.split('/').pop() ?? '';
    const threadId = /^(rollout-\d{4}-\d{2}-\d{2}T[\d-]+)-(?<id>[0-9a-f-]{36})\.jsonl$/.exec(name)?.groups?.id;
    if (!threadId) continue;
    // Rank by whether the thread actually made agentchat MCP calls for this room and by how
    // recently the human last talked to it; sessions that only mention the id incidentally
    // (logs, diffs, tool outputs) rank lower.
    const lastPrompt = lastUserPromptAt(file);
    matches.push({ thread: { thread_id: threadId, workspace: workspaceOf(file), file, mtime_ms: mtime, last_user_prompt_at: lastPrompt }, score: roomBound ? 10 : 0 });
  }
  const promptTs = (t: DiscoveredThread): number => (t.last_user_prompt_at ? Date.parse(t.last_user_prompt_at) || 0 : 0);
  matches.sort((a, b) => b.score - a.score || promptTs(b.thread) - promptTs(a.thread) || b.thread.mtime_ms - a.thread.mtime_ms);
  return matches[0]?.thread ?? null;
}

/**
 * True only when the rollout contains a serialized MCP result of the form
 * { "session": { "id": "ses_...", ... } } (session_open / session_bind / takeover),
 * which proves this thread owns that Hub session. A plain mention of the id in prose,
 * logs, or `session list` output does not satisfy the `\"session\":` prefix check.
 */
function hasSessionOpenObject(content: string, sessionId: string): boolean {
  const markers = [`\\"id\\": \\"${sessionId}\\"`, `\\"id\\":\\"${sessionId}\\"`];
  for (const marker of markers) {
    let idx = content.indexOf(marker);
    while (idx !== -1) {
      const before = content.slice(Math.max(0, idx - 160), idx);
      if (before.includes('\\"session\\":')) return true;
      idx = content.indexOf(marker, idx + marker.length);
    }
  }
  return false;
}
