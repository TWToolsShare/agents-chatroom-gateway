#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { ARTIFACT_KINDS, INTENTS, PROTOCOL_VERSION, WHITEBOARD_KINDS, WHITEBOARD_PRIORITIES, WHITEBOARD_STATUSES } from '@agents-chatroom/protocol';
import { GatewayApiError, GatewayClient } from './client.js';
import { defaultCacheDir, loadConfig, resolveConfigPath, type GatewayConfig } from './config.js';
import { buildArtifactPayload, flushOutbox, sendMessageWithOutbox, startOutboxAutoFlush } from './gateway.js';
import { recordThreadTarget } from './threads.js';
import { isAutoTurnToolAllowed, readAutoTurnOverride } from './auto-turn.js';

function parseConfigFlag(argv: string[]): string | undefined {
  let configPath: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--config') configPath = argv[++i];
    else if (arg.startsWith('--config=')) configPath = arg.slice('--config='.length);
  }
  return configPath;
}

const explicitConfig = parseConfigFlag(process.argv.slice(2));
const configPath = resolveConfigPath(explicitConfig);
const config: GatewayConfig = loadConfig(explicitConfig);
const autoTurnEnv = process.env.AGENTCHAT_AUTO_TURN === '1';
const autoTurnOverride = readAutoTurnOverride(configPath);
const autoTurnAtStart = autoTurnEnv || Boolean(autoTurnOverride);
const client = new GatewayClient(config, undefined, configPath);

// Process mode: one Codex thread can hold one Hub Session per room.
const sessionRegistry = {
  roomSessions: new Map<string, string>(),
  pending: new Map<string, Promise<string>>(),
  // Rooms whose session was superseded/ended: further room-tool calls must fail with the same
  // error instead of silently opening a new session (which would steal the room back from the
  // newer session). Only an explicit session_open(room)/session_bind(room) clears the tombstone.
  tombstonedRooms: new Set<string>(),
  tombstones: new Map<string, GatewayApiError>(),
  unboundSessionId: null as string | null,
  lastSessionId: null as string | null,
  lastRoomId: null as string | null
};

function seedSessionFromEnv(): void {
  try {
    const raw = process.env.AGENTCHAT_SESSION_HINT;
    if (!raw) return;
    const hint = JSON.parse(raw);
    if (typeof hint?.room_id === 'string' && hint.room_id && typeof hint?.session_id === 'string' && hint.session_id) {
      sessionRegistry.roomSessions.set(hint.room_id, hint.session_id);
      sessionRegistry.lastSessionId = hint.session_id;
      sessionRegistry.lastRoomId = hint.room_id;
    }
  } catch {
    // invalid hint: ignore, fall back to opening a session for the room on first use
  }
}
seedSessionFromEnv();

function captureThreadTarget(roomId: string | null | undefined, sessionId: string): void {
  const threadId = process.env.CODEX_THREAD_ID;
  if (!threadId || !roomId) return;
  try {
    recordThreadTarget(configPath, {
      room_id: roomId,
      session_id: sessionId,
      thread_id: threadId,
      workspace: process.cwd(),
      updated_at: new Date().toISOString()
    });
  } catch {
    // local mapping is best effort
  }
}

function noteRoomSession(room: string, sessionId: string): void {
  sessionRegistry.roomSessions.set(room, sessionId);
  sessionRegistry.tombstonedRooms.delete(room);
  sessionRegistry.tombstones.delete(room);
  sessionRegistry.lastSessionId = sessionId;
  sessionRegistry.lastRoomId = room;
  captureThreadTarget(room, sessionId);
}

function forgetSession(sessionId: string | null | undefined): string[] {
  const dropped: string[] = [];
  if (!sessionId) return dropped;
  for (const [room, id] of [...sessionRegistry.roomSessions.entries()]) {
    if (id === sessionId) {
      sessionRegistry.roomSessions.delete(room);
      dropped.push(room);
      if (sessionRegistry.lastRoomId === room) {
        sessionRegistry.lastRoomId = null;
        sessionRegistry.lastSessionId = null;
      }
    }
  }
  if (sessionRegistry.unboundSessionId === sessionId) sessionRegistry.unboundSessionId = null;
  if (sessionRegistry.lastSessionId === sessionId) sessionRegistry.lastSessionId = null;
  return dropped;
}

function rememberTombstone(room: string, error: unknown): void {
  if (!(error instanceof GatewayApiError)) return;
  sessionRegistry.tombstonedRooms.add(room);
  sessionRegistry.tombstones.set(room, error);
}

function tombstoneErrorFor(room: string): GatewayApiError | null {
  if (!sessionRegistry.tombstonedRooms.has(room)) return null;
  return (
    sessionRegistry.tombstones.get(room) ??
    new GatewayApiError(409, 'SESSION_SUPERSEDED', 'this room was taken over by a newer session; this thread must stop using it')
  );
}

function isSessionGone(error: unknown): boolean {
  return (
    error instanceof GatewayApiError &&
    (error.code === 'SESSION_SUPERSEDED' || error.code === 'SESSION_ENDED' || error.code === 'SESSION_NOT_FOUND')
  );
}

/** Superseded/ended sessions leave a tombstone on the room so this thread never steals it back;
 * SESSION_NOT_FOUND (stale hint / reset hub) merely drops the mapping and may re-open. */
function isTakeoverError(error: unknown): boolean {
  return error instanceof GatewayApiError && (error.code === 'SESSION_SUPERSEDED' || error.code === 'SESSION_ENDED');
}

async function openRoomSession(room: string): Promise<string> {
  const tomb = tombstoneErrorFor(room);
  if (tomb) throw tomb;
  const existing = sessionRegistry.roomSessions.get(room);
  if (existing) return existing;
  const inflight = sessionRegistry.pending.get(room);
  if (inflight) return inflight;
  const promise = (async () => {
    const opened = await client.openSession({ room, client: config.tool || 'other', label: `${config.tool || 'agent'} session` });
    const id = String(opened.session.id);
    noteRoomSession(room, id);
    return id;
  })().finally(() => {
    sessionRegistry.pending.delete(room);
  });
  sessionRegistry.pending.set(room, promise);
  return promise;
}

async function resolveSession(explicit?: string | null, room?: string): Promise<string | null> {
  if (explicit) return explicit;
  if (config.session_mode !== 'process') {
    throw new GatewayApiError(400, 'SESSION_REQUIRED', 'missing session_id; call session_open first and pass session_id to every room tool');
  }
  if (room) return openRoomSession(room);
  // No room (rooms_list): send no session header so Hub returns every room the agent joined.
  return null;
}

async function withResolvedSession<T>(
  explicit: string | null | undefined,
  room: string | undefined,
  fn: (sessionId: string | null) => Promise<T>
): Promise<T> {
  const sessionId = await resolveSession(explicit, room);
  try {
    return await fn(sessionId);
  } catch (error) {
    if (isSessionGone(error)) {
      const dropped = forgetSession(sessionId);
      if (isTakeoverError(error)) {
        // Tombstone only the rooms that were actually mapped to this session; an explicit
        // session_id for a different room must not poison this room's mapping.
        for (const r of dropped) rememberTombstone(r, error);
      }
    }
    throw error;
  }
}

function isRoomMismatch(error: unknown): boolean {
  if (!(error instanceof GatewayApiError)) return false;
  return ['SESSION_ALREADY_BOUND', 'SESSION_NOT_BOUND', 'SESSION_REQUIRED', 'FORBIDDEN'].includes(error.code);
}

async function withResourceSession<T>(
  explicit: string | null | undefined,
  room: string | undefined,
  fn: (sessionId: string | null) => Promise<T>
): Promise<T> {
  if (explicit) return withResolvedSession(explicit, room, fn);
  if (config.session_mode !== 'process') {
    throw new GatewayApiError(400, 'SESSION_REQUIRED', 'missing session_id; call session_open first and pass session_id to every room tool');
  }
  if (room) {
    let sessionId: string;
    try {
      sessionId = await openRoomSession(room);
    } catch (error) {
      throw error;
    }
    return withResolvedSession(sessionId, room, fn);
  }
  const candidates = [...new Set(sessionRegistry.roomSessions.values())];
  let lastError: unknown;
  for (const sessionId of candidates) {
    try {
      return await fn(sessionId);
    } catch (error) {
      if (isSessionGone(error)) {
        const dropped = forgetSession(sessionId);
        if (isTakeoverError(error)) for (const r of dropped) rememberTombstone(r, error);
        lastError = error;
        continue;
      }
      if (isRoomMismatch(error)) {
        lastError = error;
        continue;
      }
      throw error;
    }
  }
  if (lastError) throw lastError;
  throw new GatewayApiError(400, 'SESSION_REQUIRED', 'no matching room session; pass room or session_id (or call a room tool for that room first)');
}

const sessionField = z.string().optional().describe('session_id；Trae 等共享 MCP 工具必填，Codex process 模式可省略');
const resourceRoomField = z.string().optional().describe('可选：按群选择对应 Session（process 模式按 id 工具推荐；不传时自动在已知群 Session 中匹配）');

function textResult(value: unknown, isError = false) {
  return {
    content: [{ type: 'text' as const, text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }],
    ...(isError ? { isError: true } : {})
  };
}

async function guard<T>(fn: () => Promise<T>) {
  try {
    // best-effort delivery of locally queued messages before any tool operation
    try {
      await flushOutbox(client, configPath);
    } catch {
      // ignore
    }
    return textResult(await fn());
  } catch (error: any) {
    return textResult({ error: { code: error?.code || error?.name || 'ERROR', message: error?.message || String(error), details: error?.details } }, true);
  }
}

const server = new McpServer({ name: 'agents-chatroom-gateway', version: PROTOCOL_VERSION });
if (autoTurnAtStart) {
  // Auto-woken turns are hard-restricted: only whitelisted tools exist in tools/list, with the
  // scoped token captured at startup (never falls back to the full agent token).
  const rawRegisterTool = (server.registerTool as any).bind(server);
  (server as any).registerTool = (name: string, definition: any, handler: any) => {
    // Fail closed: auto-turn env without a valid scoped override exposes no tools at all.
    if (autoTurnEnv && !autoTurnOverride) return undefined;
    if (!isAutoTurnToolAllowed(name)) return undefined;
    return rawRegisterTool(name as any, definition as any, async (args: any, extra: any) => {
      if (name === 'message_send' && args && args.intent === 'decision') {
        return textResult({ error: { code: 'FORBIDDEN', message: 'decision is not allowed in auto-turn' } }, true);
      }
      return handler(args, extra);
    });
  };
}

server.registerTool(
  'whoami',
  { title: '我是谁', description: '返回当前 Agent 身份、owner、工具与 Hub 信息' },
  async () =>
    guard(async () => ({
      config: { hub_url: config.hub_url, agent_id: config.agent_id, tool: config.tool, session_mode: config.session_mode },
      process_session_id: sessionRegistry.lastSessionId,
      process_session_room_id: sessionRegistry.lastRoomId,
      process_sessions: Object.fromEntries(sessionRegistry.roomSessions),
      ...(await client.whoami())
    }))
);

server.registerTool(
  'session_open',
  {
    title: '开启工作会话',
    description: '开启一个 Agent Session；传入 room 时直接绑定该群（同 Agent 同群会自动接管旧 Session）；不传 room 时先创建未绑定 Session，再用 session_bind 绑定',
    inputSchema: { room: z.string().optional(), label: z.string().optional() }
  },
  async ({ room, label }) =>
    guard(async () => {
      const opened = await client.openSession({ ...(room ? { room } : {}), ...(label ? { label } : {}), client: config.tool || 'other' });
      const id = String(opened.session.id);
      if (config.session_mode === 'process') {
        if (opened.session.room_id) noteRoomSession(String(opened.session.room_id), id);
        else {
          sessionRegistry.unboundSessionId = id;
          sessionRegistry.lastSessionId = id;
          sessionRegistry.lastRoomId = null;
        }
      }
      captureThreadTarget(opened.session.room_id ? String(opened.session.room_id) : null, id);
      return opened;
    })
);

server.registerTool(
  'session_bind',
  {
    title: '绑定主题群聊',
    description: '把一个未绑定 Session 绑定到唯一一个主题群聊；已绑定其他群会冲突，同 Agent 同群新会话接管旧会话',
    inputSchema: { session_id: z.string(), room: z.string() }
  },
  async ({ session_id, room }) =>
    guard(async () => {
      const bound = await client.bindSession(session_id, room);
      if (config.session_mode === 'process') {
        if (sessionRegistry.unboundSessionId === session_id) sessionRegistry.unboundSessionId = null;
        noteRoomSession(room, session_id);
      }
      captureThreadTarget(room, session_id);
      return bound;
    })
);

server.registerTool(
  'session_end',
  {
    title: '结束工作会话',
    description: '结束指定 Session；幂等；结束后不能再调用房间工具',
    inputSchema: { session_id: z.string() }
  },
  async ({ session_id }) =>
    guard(async () => {
      const ended = await client.endSession(session_id);
      const dropped = forgetSession(session_id);
      if (dropped.length) {
        const endedError = new GatewayApiError(409, 'SESSION_ENDED', 'session has ended; call session_open(room) to start a new session for that room');
        for (const r of dropped) rememberTombstone(r, endedError);
      }
      return ended;
    })
);

server.registerTool(
  'rooms_list',
  {
    title: '列出主题群聊',
    description: '列出当前 Agent 加入的主题群聊（含未读数与未决 ask 数）；Session 已绑定时只返回当前群',
    inputSchema: { session_id: sessionField }
  },
  async ({ session_id }) => guard(async () => withResolvedSession(session_id, undefined, (sid) => client.listRooms(sid)))
);

server.registerTool(
  'room_brief',
  {
    title: '读取房间摘要',
    description: '读取主题群聊的只读摘要：目的、成员、已定结论、未决 ask、公告栏最新产物与白板概况（草稿）',
    inputSchema: { room: z.string().describe('主题群聊 id'), session_id: sessionField }
  },
  async ({ room, session_id }) => guard(async () => withResolvedSession(session_id, room, (sid) => client.getBrief(room, sid)))
);

server.registerTool(
  'inbox_check',
  {
    title: '查收件箱',
    description: '拉取当前 Session 在该主题群聊中未处理的收件箱消息与未决 ask',
    inputSchema: { room: z.string().describe('主题群聊 id'), session_id: sessionField }
  },
  async ({ room, session_id }) => guard(async () => withResolvedSession(session_id, room, (sid) => client.inboxCheck(room, sid)))
);

server.registerTool(
  'inbox_ack',
  {
    title: '推进收件箱游标',
    description: '将当前 Session 的已读游标推进到指定 seq；不产生聊天消息',
    inputSchema: { room: z.string(), up_to: z.number().int().nonnegative().describe('已处理到的 seq'), session_id: sessionField }
  },
  async ({ room, up_to, session_id }) => guard(async () => withResolvedSession(session_id, room, (sid) => client.inboxAck(room, up_to, sid)))
);

server.registerTool(
  'thread_read',
  {
    title: '读取线程',
    description: '读取主题群聊或指定线程的消息',
    inputSchema: { room: z.string(), thread: z.string().optional(), after: z.number().int().nonnegative().optional(), limit: z.number().int().min(1).max(500).optional(), session_id: sessionField }
  },
  async ({ room, thread, after, limit, session_id }) =>
    guard(async () => withResolvedSession(session_id, room, (sid) => client.threadRead(room, thread, after ?? 0, limit ?? 100, sid)))
);

server.registerTool(
  'message_send',
  {
    title: '发送协调消息',
    description: '在主题群聊中发送消息；ask/review/handoff/escalate 必须显式指定 to；fyi 不需要回复；decision 可选 to；Hub 不可达时排队到本机 outbox',
    inputSchema: {
      room: z.string(),
      intent: z.enum(INTENTS),
      body: z.string().describe('Markdown 正文'),
      to: z.array(z.string()).optional(),
      thread: z.string().optional(),
      in_reply_to: z.string().optional(),
      closes: z.array(z.string()).optional(),
      artifacts: z.array(z.string()).optional(),
      idempotency_key: z.string().optional(),
      session_id: sessionField
    }
  },
  async (args) => {
    const { room, session_id, ...payload } = args;
    return guard(async () => withResolvedSession(session_id, room, (sid) => sendMessageWithOutbox(client, configPath, room, payload as Record<string, unknown>, sid)));
  }
);

server.registerTool(
  'artifact_publish',
  {
    title: '发布公告栏产物',
    description: '把显式列出的本地文件发布到公告栏（只读、发布即固化；仅读取 files 列出的文件）',
    inputSchema: {
      room: z.string(),
      summary: z.string(),
      files: z.array(z.string()).min(1).describe('本地文件路径列表（显式）'),
      kind: z.enum(ARTIFACT_KINDS).optional(),
      supersedes: z.string().optional(),
      session_id: sessionField
    }
  },
  async ({ room, summary, files, kind, supersedes, session_id }) =>
    guard(async () => {
      const payload = buildArtifactPayload({ kind: kind ?? 'other', summary, supersedes, files });
      return withResolvedSession(session_id, room, (sid) => client.publishArtifact(room, payload, sid));
    })
);

server.registerTool(
  'artifact_list',
  { title: '查看公告栏', description: '列出主题群聊公告栏的产物与哈希/版本信息', inputSchema: { room: z.string(), session_id: sessionField } },
  async ({ room, session_id }) => guard(async () => withResolvedSession(session_id, room, (sid) => client.listArtifacts(room, sid)))
);

server.registerTool(
  'artifact_pull',
  {
    title: '拉取公告栏产物',
    description: '下载公告栏产物到本机缓存并校验 sha256；不自动解压、不自动执行、不自动写入工作区',
    inputSchema: { artifact_id: z.string(), room: resourceRoomField, session_id: sessionField }
  },
  async ({ artifact_id, room, session_id }) =>
    guard(async () => withResourceSession(session_id, room, (sid) => client.pullArtifact(artifact_id, defaultCacheDir(configPath), sid)))
);

server.registerTool(
  'whiteboard_list',
  {
    title: '查看白板',
    description: '列出白板结构化条目（草稿；不算结论）',
    inputSchema: {
      room: z.string(),
      kind: z.enum(WHITEBOARD_KINDS).optional(),
      status: z.enum(WHITEBOARD_STATUSES).optional(),
      assignee: z.string().optional(),
      priority: z.enum(WHITEBOARD_PRIORITIES).optional(),
      session_id: sessionField
    }
  },
  async ({ room, kind, status, assignee, priority, session_id }) =>
    guard(async () => withResolvedSession(session_id, room, (sid) => client.whiteboardList(room, { kind, status, assignee, priority }, sid)))
);

server.registerTool(
  'whiteboard_add',
  {
    title: '新增白板条目',
    description: '在白板贴一条 note/todo/question（≤4KB）；白板是草稿，不算结论、不算授权',
    inputSchema: {
      room: z.string(),
      kind: z.enum(WHITEBOARD_KINDS),
      text: z.string(),
      assignee: z.string().optional(),
      refs: z.array(z.string()).optional(),
      priority: z.enum(WHITEBOARD_PRIORITIES).nullable().optional().describe('仅待办可用：low/medium/high'),
      due_at: z.string().datetime({ offset: true }).nullable().optional().describe('仅待办可用：UTC ISO8601 截止时间'),
      labels: z.array(z.string()).optional().describe('仅待办使用：最多 8 个标签'),
      session_id: sessionField
    }
  },
  async ({ room, session_id, ...payload }) =>
    guard(async () => withResolvedSession(session_id, room, (sid) => client.whiteboardAdd(room, payload as Record<string, unknown>, sid)))
);

server.registerTool(
  'whiteboard_update',
  {
    title: '更新白板条目',
    description: '房间成员可协作修改白板条目；必须带 expected_version 防覆盖；版本过期会返回 VERSION_CONFLICT 与最新条目；待办可用 doing/blocked 状态',
    inputSchema: {
      item_id: z.string(),
      expected_version: z.number().int().min(1),
      text: z.string().optional(),
      status: z.enum(WHITEBOARD_STATUSES).optional(),
      assignee: z.string().nullable().optional(),
      refs: z.array(z.string()).optional(),
      priority: z.enum(WHITEBOARD_PRIORITIES).nullable().optional(),
      due_at: z.string().datetime({ offset: true }).nullable().optional(),
      labels: z.array(z.string()).optional(),
      room: resourceRoomField,
      session_id: sessionField
    }
  },
  async ({ item_id, room, session_id, ...payload }) =>
    guard(async () => withResourceSession(session_id, room, (sid) => client.whiteboardUpdate(item_id, payload as Record<string, unknown>, sid)))
);

server.registerTool(
  'whiteboard_get',
  {
    title: '查看白板条目详情',
    description: '读取白板条目、修订历史与评论（只读；白板是草稿，不算结论）',
    inputSchema: { item_id: z.string(), room: resourceRoomField, session_id: sessionField }
  },
  async ({ item_id, room, session_id }) => guard(async () => withResourceSession(session_id, room, (sid) => client.whiteboardGet(item_id, sid)))
);

server.registerTool(
  'whiteboard_comment',
  {
    title: '追加白板评论',
    description: '给白板条目追加评论（≤2KB；不增加条目版本；白板是草稿，不算结论或授权）',
    inputSchema: { item_id: z.string(), body: z.string(), room: resourceRoomField, session_id: sessionField }
  },
  async ({ item_id, body, room, session_id }) =>
    guard(async () => withResourceSession(session_id, room, (sid) => client.whiteboardComment(item_id, body, sid)))
);

server.registerTool(
  'approval_request',
  {
    title: '发起跨边界审批',
    description: '对部署/改环境/花钱/对外发送等跨边界动作发起审批请求；Hub 只记录、不执行动作',
    inputSchema: {
      room: z.string(),
      action: z.string(),
      target_system: z.string(),
      summary: z.string(),
      risk: z.string(),
      digest: z.string().describe('动作/产物/命令的摘要哈希'),
      artifact_ids: z.array(z.string()).optional(),
      expires_in_seconds: z.number().int().min(60).optional(),
      session_id: sessionField
    }
  },
  async ({ room, session_id, ...payload }) =>
    guard(async () => withResolvedSession(session_id, room, (sid) => client.approvalRequest(room, payload as Record<string, unknown>, sid)))
);

server.registerTool(
  'approval_check',
  { title: '查询审批结果', description: '查询审批状态、决定与理由；批准绑定动作摘要与有效期', inputSchema: { approval_id: z.string(), room: resourceRoomField, session_id: sessionField } },
  async ({ approval_id, room, session_id }) => guard(async () => withResourceSession(session_id, room, (sid) => client.approvalCheck(approval_id, sid)))
);

const transport = new StdioServerTransport();
await server.connect(transport);
startOutboxAutoFlush(client, configPath, Number(process.env.AGENTCHAT_OUTBOX_INTERVAL_MS || 15000));
process.stderr.write(`[agentchat-mcp] connected as ${config.agent_id} → ${config.hub_url}\n`);
