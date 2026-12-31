import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { AttentionSummary, RoomAttention } from '@agents-chatroom/protocol';
import { GatewayApiError } from './client.js';
import { loadConfig, type GatewayConfig } from './config.js';
import { agentStateDir } from './state-dir.js';
import { getThreadTarget, type ThreadTarget } from './threads.js';
import { buildWakePrompt, notifyHuman, wakeThread, type NotifyFn, type WakeMode, type WakeResult, type WakeRuntime } from './wake.js';
import { discoverCodexThreadForRoom } from './codex-discovery.js';
import { recordThreadTarget } from './threads.js';

const HOUR_MS = 3_600_000;
const MAX_FAIL_STREAK_NOTIFY = 3;

export const WATCH_DEFAULTS = {
  intervalSeconds: 15,
  maxWakesPerRoomPerHour: 60,
  cooldownSeconds: 30,
  retryBackoffSeconds: 90,
  maxBackoffSeconds: 900
} as const;

export interface RoomWatchState {
  last_wake_seq: number;
  last_wake_at: number;
  attempts: number;
  fail_streak: number;
  notified?: string;
  wake_times: number[];
}

export interface WatchState {
  version: 1;
  paused_until?: string;
  rooms: Record<string, RoomWatchState>;
}

export interface WakeDecision {
  room_id: string;
  seq: number;
  dry_run: boolean;
  ok: boolean;
  reason: 'would_wake' | 'woke' | 'wake_failed' | 'rate_limited' | 'no_thread_target' | 'wake_in_progress';
  mode?: string;
  target?: ThreadTarget | null;
}

export interface WatchContext {
  configPath: string;
  config: GatewayConfig;
  client: { attention: (roomId?: string) => Promise<AttentionSummary> };
  log?: (line: string) => void;
  now?: () => number;
  dryRun?: boolean;
  autoDiscover?: boolean;
  wakeMode?: WakeMode;
  rooms?: string[];
  statePath?: string;
  runtime?: WakeRuntime;
  wakeFn?: (target: ThreadTarget, prompt: string, mode: WakeMode) => Promise<WakeResult>;
  notifyFn?: NotifyFn;
}

export function watchPaths(configPath: string): { state: string; lock: string; log: string; logDir: string } {
  const dir = agentStateDir(configPath);
  return { state: join(dir, 'watch-state.json'), lock: join(dir, 'watch.lock'), log: join(dir, 'watch.log'), logDir: join(dir, 'watch') };
}

function newRoomState(): RoomWatchState {
  return { last_wake_seq: 0, last_wake_at: 0, attempts: 0, fail_streak: 0, wake_times: [] };
}

export function loadWatchState(statePath: string): WatchState {
  if (!existsSync(statePath)) return { version: 1, rooms: {} };
  try {
    const parsed = JSON.parse(readFileSync(statePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return { version: 1, rooms: {} };
    return {
      version: 1,
      ...(typeof parsed.paused_until === 'string' ? { paused_until: parsed.paused_until } : {}),
      rooms: parsed.rooms && typeof parsed.rooms === 'object' ? (parsed.rooms as Record<string, RoomWatchState>) : {}
    };
  } catch {
    return { version: 1, rooms: {} };
  }
}

export function saveWatchState(statePath: string, state: WatchState): void {
  mkdirSync(dirname(statePath), { recursive: true, mode: 0o700 });
  const tmp = `${statePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  renameSync(tmp, statePath);
}

export function actionLatestSeq(room: RoomAttention): number {
  return room.reasons.filter((reason) => reason.level === 'action').reduce((max, reason) => Math.max(max, reason.latest_seq), 0);
}

function maxWakes(cfg: NonNullable<GatewayConfig['watch']>): number {
  const value = Number(cfg.max_wakes_per_room_per_hour ?? WATCH_DEFAULTS.maxWakesPerRoomPerHour);
  return Number.isFinite(value) && value > 0 ? value : WATCH_DEFAULTS.maxWakesPerRoomPerHour;
}

function cooldownMs(cfg: NonNullable<GatewayConfig['watch']>): number {
  const value = Number(cfg.cooldown_seconds ?? WATCH_DEFAULTS.cooldownSeconds);
  return (Number.isFinite(value) && value >= 0 ? value : WATCH_DEFAULTS.cooldownSeconds) * 1000;
}

function retryBackoffMs(cfg: NonNullable<GatewayConfig['watch']>, failStreak: number): number {
  const base = Number(cfg.retry_backoff_seconds ?? WATCH_DEFAULTS.retryBackoffSeconds);
  const seconds = Number.isFinite(base) && base > 0 ? base : WATCH_DEFAULTS.retryBackoffSeconds;
  return Math.min(seconds * 1000 * 2 ** Math.max(0, failStreak - 1), WATCH_DEFAULTS.maxBackoffSeconds * 1000);
}

function shouldWake(state: WatchState, room: RoomAttention, nowMs: number, cfg: NonNullable<GatewayConfig['watch']>): boolean {
  const rs = state.rooms[room.room_id];
  if (!rs) return true;
  if (nowMs - rs.last_wake_at < cooldownMs(cfg)) return false;
  const seq = actionLatestSeq(room);
  if (seq > rs.last_wake_seq) return true;
  if (rs.fail_streak > 0) return nowMs - rs.last_wake_at >= retryBackoffMs(cfg, rs.fail_streak);
  return false;
}

function rateLimited(state: WatchState, roomId: string, nowMs: number, cfg: NonNullable<GatewayConfig['watch']>): boolean {
  const rs = state.rooms[roomId];
  if (!rs) return false;
  rs.wake_times = (rs.wake_times ?? []).filter((ts) => nowMs - ts < HOUR_MS);
  return rs.wake_times.length >= maxWakes(cfg);
}

function recordAttempt(state: WatchState, room: RoomAttention, nowMs: number, ok: boolean): RoomWatchState {
  const rs = state.rooms[room.room_id] ?? (state.rooms[room.room_id] = newRoomState());
  rs.last_wake_seq = Math.max(rs.last_wake_seq, actionLatestSeq(room));
  rs.last_wake_at = nowMs;
  rs.attempts += 1;
  rs.wake_times = (rs.wake_times ?? []).filter((ts) => nowMs - ts < HOUR_MS);
  if (ok) {
    rs.fail_streak = 0;
    rs.notified = undefined;
    rs.wake_times.push(nowMs);
  } else {
    rs.fail_streak += 1;
  }
  return rs;
}

async function fireNotify(ctx: WatchContext, message: string): Promise<void> {
  try {
    if (ctx.notifyFn) await ctx.notifyFn(message);
    else await notifyHuman(message);
  } catch {
    // notification is best effort
  }
}

async function findActiveSessionId(ctx: WatchContext, roomId: string): Promise<string | null> {
  const lister = (ctx.client as any).listSessions;
  if (typeof lister !== 'function') return null;
  try {
    const res = await lister.call(ctx.client);
    const sessions: any[] = Array.isArray(res) ? res : (res?.sessions ?? []);
    const active = sessions.find((s) => s && s.status === 'active' && s.room_id === roomId && (!s.agent_id || s.agent_id === ctx.config.agent_id));
    return active?.id ? String(active.id) : null;
  } catch {
    return null;
  }
}

export async function watchOnce(ctx: WatchContext): Promise<{ summary: AttentionSummary; wakes: WakeDecision[]; state: WatchState }> {
  const nowMs = (ctx.now ?? Date.now)();
  const summary = await ctx.client.attention();
  const statePath = ctx.statePath ?? watchPaths(ctx.configPath).state;
  const state = loadWatchState(statePath);
  const cfg: NonNullable<GatewayConfig['watch']> = ctx.config.watch ?? {};
  const mode: WakeMode = ctx.wakeMode ?? cfg.wake ?? 'auto';
  const log = ctx.log ?? (() => undefined);
  const wakes: WakeDecision[] = [];

  if (state.paused_until && Date.parse(state.paused_until) > nowMs) return { summary, wakes, state };

  const seen = new Set<string>();
  for (const room of summary.rooms) {
    seen.add(room.room_id);
    if (room.paused) {
      if (state.rooms[room.room_id]) log(`[watch] room=${room.room_id} paused -> suspend watch`);
      delete state.rooms[room.room_id];
      continue;
    }
    if (!room.wake_required) {
      delete state.rooms[room.room_id];
      continue;
    }
    const roomsFilter = ctx.rooms?.length ? ctx.rooms : cfg.rooms;
    if (roomsFilter?.length && !roomsFilter.includes(room.room_id)) continue;
    if (mode === 'off') continue;
    if (!shouldWake(state, room, nowMs, cfg)) continue;

    const seq = actionLatestSeq(room);
    if (rateLimited(state, room.room_id, nowMs, cfg)) {
      const rs = state.rooms[room.room_id]!;
      if (rs.notified !== 'rate_limited') {
        rs.notified = 'rate_limited';
        const message = `agentchat：群「${room.title}」自动唤醒达到每小时上限（${maxWakes(cfg)} 次），已停止唤醒并等待人工介入`;
        log(`[watch] ${message}`);
        if (!ctx.dryRun) void fireNotify(ctx, message);
      }
      if (!ctx.dryRun) saveWatchState(statePath, state);
      wakes.push({ room_id: room.room_id, seq, dry_run: Boolean(ctx.dryRun), ok: false, reason: 'rate_limited' });
      continue;
    }

    let target = getThreadTarget(ctx.configPath, room.room_id);
    if (ctx.autoDiscover !== false) {
      // Exact room <-> session <-> thread correspondence: find the Hub active session bound to
      // this room, then locate the Codex thread whose rollout contains that exact session id.
      // Never guess by room name alone; stale auto-mappings for a superseded session are dropped.
      const activeSessionId = await findActiveSessionId(ctx, room.room_id);
      const staleAutoMapping = Boolean(target && target.session_id && activeSessionId && target.session_id !== activeSessionId);
      if (activeSessionId && (!target || staleAutoMapping)) {
        const found = discoverCodexThreadForRoom(room.room_id, { sessionId: activeSessionId });
        if (found) {
          const next: ThreadTarget = {
            room_id: room.room_id,
            session_id: activeSessionId,
            thread_id: found.thread_id,
            workspace: found.workspace,
            updated_at: new Date(nowMs).toISOString()
          };
          try {
            recordThreadTarget(ctx.configPath, next);
            target = getThreadTarget(ctx.configPath, room.room_id);
          } catch {
            target = next;
          }
          log(`[watch] auto-discovered codex thread=${found.thread_id} for room=${room.room_id} session=${activeSessionId}`);
        } else if (staleAutoMapping) {
          log(`[watch] active session changed for room=${room.room_id} (session=${activeSessionId}); previous thread mapping is stale, refusing to wake it`);
          target = null;
        }
      }
    }
    if (!target) {
      const rs = state.rooms[room.room_id] ?? (state.rooms[room.room_id] = newRoomState());
      if (rs.notified !== 'no_thread_target') {
        rs.notified = 'no_thread_target';
        const message = `agentchat：群「${room.title}」有待处理事项，但本机没有该群的 Codex 线程映射（threads.json），请手动查看`;
        log(`[watch] ${message}`);
        if (!ctx.dryRun) void fireNotify(ctx, message);
      }
      if (!ctx.dryRun) {
        recordAttempt(state, room, nowMs, false);
        saveWatchState(statePath, state);
      }
      wakes.push({ room_id: room.room_id, seq, dry_run: Boolean(ctx.dryRun), ok: false, reason: 'no_thread_target', target: null });
      continue;
    }

    if (ctx.dryRun) {
      wakes.push({ room_id: room.room_id, seq, dry_run: true, ok: true, reason: 'would_wake', target });
      continue;
    }

    const prompt = buildWakePrompt(room, { sessionBound: Boolean(target.session_id) });
    let result: WakeResult;
    try {
      result = ctx.wakeFn
        ? await ctx.wakeFn(target, prompt, mode)
        : await wakeThread(
            { configPath: ctx.configPath, config: ctx.config, logDir: watchPaths(ctx.configPath).logDir },
            target,
            prompt,
            mode,
            { ...(ctx.runtime ?? {}), ...(ctx.notifyFn ? { notify: ctx.notifyFn } : {}) }
          );
    } catch (error) {
      result = { ok: false, mode: 'notify', detail: error instanceof Error ? error.message : String(error) };
    }
    const rs = recordAttempt(state, room, nowMs, result.ok);
    if (result.ok) {
      log(`[watch] wake room=${room.room_id} seq=${seq} mode=${result.mode}`);
    } else {
      const reason = result.detail === 'wake already in progress for thread' ? 'wake_in_progress' : 'wake_failed';
      log(`[watch] wake failed room=${room.room_id} seq=${seq} reason=${reason}: ${result.detail ?? 'unknown'}`);
      if (rs.fail_streak >= MAX_FAIL_STREAK_NOTIFY && rs.notified !== 'wake_failed') {
        rs.notified = 'wake_failed';
        void fireNotify(ctx, `agentchat：群「${room.title}」连续 ${rs.fail_streak} 次自动唤醒失败，请手动查看（${result.detail ?? ''}）`);
      }
      wakes.push({ room_id: room.room_id, seq, dry_run: false, ok: false, reason, mode: result.mode, target });
      continue;
    }
    wakes.push({ room_id: room.room_id, seq, dry_run: false, ok: true, reason: 'woke', mode: result.mode, target });
  }
  for (const roomId of Object.keys(state.rooms)) {
    if (!seen.has(roomId)) delete state.rooms[roomId];
  }
  if (!ctx.dryRun) saveWatchState(statePath, state);
  return { summary, wakes, state };
}

export function pauseWatch(configPath: string, minutes: number, nowMs = Date.now()): WatchState {
  const statePath = watchPaths(configPath).state;
  const state = loadWatchState(statePath);
  if (!Number.isFinite(minutes) || minutes <= 0) delete state.paused_until;
  else state.paused_until = new Date(nowMs + minutes * 60_000).toISOString();
  saveWatchState(statePath, state);
  return state;
}

export function resumeWatch(configPath: string): WatchState {
  const statePath = watchPaths(configPath).state;
  const state = loadWatchState(statePath);
  delete state.paused_until;
  saveWatchState(statePath, state);
  return state;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function watchLockActive(configPath: string): boolean {
  const file = watchPaths(configPath).lock;
  if (!existsSync(file)) return false;
  try {
    const pid = Number(readFileSync(file, 'utf8').split('\n')[0]);
    return Number.isFinite(pid) && pid !== process.pid && isPidAlive(pid);
  } catch {
    return false;
  }
}

export function acquireWatchLock(configPath: string): string | null {
  const file = watchPaths(configPath).lock;
  if (watchLockActive(configPath)) return null;
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, `${process.pid}\n${new Date().toISOString()}\n`, { mode: 0o600 });
  return file;
}

export function releaseWatchLock(file: string | null): void {
  if (!file) return;
  try {
    const pid = Number(readFileSync(file, 'utf8').split('\n')[0]);
    if (pid === process.pid) unlinkSync(file);
  } catch {
    // ignore
  }
}

export async function runWatchLoop(ctx: WatchContext, intervalSeconds: number, signal?: AbortSignal): Promise<void> {
  let stopped = false;
  let inFlight = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  let resolveWait: (() => void) | undefined;
  const paths = watchPaths(ctx.configPath);
  const writeLog = (line: string) => {
    const stamped = `${new Date().toISOString()} ${line}`;
    ctx.log?.(stamped);
    try {
      appendFileSync(paths.log, `${stamped}\n`, { mode: 0o600 });
    } catch {
      // log file is best effort
    }
  };
  const notify = async (message: string) => {
    writeLog(`[watch] ${message}`);
    try {
      if (ctx.notifyFn) await ctx.notifyFn(message);
      else await notifyHuman(message);
    } catch {
      // notify is best effort
    }
  };
  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (timer) clearInterval(timer);
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
    resolveWait?.();
  };
  const tick = async () => {
    if (stopped || inFlight) return;
    inFlight = true;
    try {
      // Reload config every tick so `agentchat watch off` / config edits take effect on a running sentinel.
      const fresh = loadConfig(ctx.configPath);
      const result = await watchOnce({ ...ctx, config: fresh, log: writeLog });
      for (const decision of result.wakes) {
        if (decision.dry_run) writeLog(`[watch] dry-run would wake room=${decision.room_id} seq=${decision.seq}`);
      }
    } catch (error) {
      const status = error instanceof GatewayApiError ? error.status : 0;
      if (status === 401 || status === 403) {
        await notify(`agentchat：watch 鉴权失败（${error instanceof GatewayApiError ? error.code : status}），已停止自动唤醒，请检查 token/权限`);
        stop();
        return;
      }
      writeLog(`[watch] tick error: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      inFlight = false;
    }
  };
  await tick();
  if (!stopped) {
    timer = setInterval(() => {
      if (!stopped) void tick();
    }, Math.max(0.05, intervalSeconds) * 1000);
    await new Promise<void>((resolve) => {
      resolveWait = resolve;
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
      if (signal) {
        if (signal.aborted) stop();
        else signal.addEventListener('abort', stop, { once: true });
      }
      if (stopped) resolve();
    });
  }
}
