import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createStubHub, STUB_ADMIN_PASSWORD } from './stub-hub.js';
import { getThreadTarget, threadsPath } from '../src/threads.js';
import { clearAutoTurnOverride, writeAutoTurnOverride } from '../src/auto-turn.js';

const USER_PASSWORD = 'dev-user-password';
const cliPath = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const mcpPath = fileURLToPath(new URL('../dist/mcp.js', import.meta.url));
const execFileAsync = promisify(execFile);

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length) {
    const fn = cleanups.pop()!;
    try {
      await fn();
    } catch {
      // ignore cleanup errors
    }
  }
});

async function req(baseUrl: string, method: string, path: string, token?: string | null, body?: unknown) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  let data: any = text;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    // keep text
  }
  return { status: res.status, data };
}

interface Env {
  url: string;
  aliceToken: string;
  aliceCfg: string;
  bobCfg: string;
  roomId: string;
  aliceDir: string;
  bobDir: string;
  requests: Array<{ method: string; path: string; session: string | null }>;
  sessionsCreated: () => number;
}

const sessionForConfig = new Map<string, string>();

async function setup(): Promise<Env> {
  const base = mkdtempSync(join(tmpdir(), 'agents-chatroom-gw-'));
  const aliceDir = join(base, 'alice');
  const bobDir = join(base, 'bob');
  const stub = await createStubHub();
  cleanups.push(async () => {
    try {
      await stub.close();
    } catch {
      // ignore
    }
    rmSync(base, { recursive: true, force: true });
  });
  const url = stub.url;
  const admin = await req(url, 'POST', '/api/auth/login', null, { username: 'admin', password: STUB_ADMIN_PASSWORD });
  const adminToken = admin.data.token;
  for (const username of ['alice', 'bob']) {
    await req(url, 'POST', '/api/admin/users', adminToken, { username, password: USER_PASSWORD, display_name: username });
  }
  const aliceToken = (await req(url, 'POST', '/api/auth/login', null, { username: 'alice', password: USER_PASSWORD })).data.token as string;
  const bobToken = (await req(url, 'POST', '/api/auth/login', null, { username: 'bob', password: USER_PASSWORD })).data.token as string;
  const aliceAgent = await req(url, 'POST', '/api/agents', aliceToken, { display_name: 'Alice Codex', tool: 'codex' });
  const bobAgent = await req(url, 'POST', '/api/agents', bobToken, { display_name: 'Bob Trae', tool: 'trae' });
  const room = await req(url, 'POST', '/api/rooms', aliceToken, { title: '网关测试', purpose: '验证 CLI/MCP 接入', scope_in: '消息/公告栏/白板/审批', scope_out: '无' });
  const roomId = room.data.room.id as string;
  for (const id of ['bob', aliceAgent.data.agent.id, bobAgent.data.agent.id]) {
    const r = await req(url, 'POST', `/api/rooms/${roomId}/members`, aliceToken, { principal_id: id });
    expect(r.status).toBe(201);
  }
  const aliceCfg = join(aliceDir, 'config.json');
  const bobCfg = join(bobDir, 'config.json');
  await execFileAsync(process.execPath, [cliPath, 'init', '--hub', url, '--code', aliceAgent.data.enroll_code, '--tool', 'codex', '--config', aliceCfg], { encoding: 'utf8' });
  await execFileAsync(process.execPath, [cliPath, 'init', '--hub', url, '--code', bobAgent.data.enroll_code, '--tool', 'trae', '--config', bobCfg], { encoding: 'utf8' });
  const aliceAgentToken = JSON.parse(readFileSync(aliceCfg, 'utf8')).token as string;
  const bobAgentToken = JSON.parse(readFileSync(bobCfg, 'utf8')).token as string;
  const aliceSession = (await req(url, 'POST', '/api/sessions', aliceAgentToken, { room: roomId, label: 'alice codex' })).data.session.id as string;
  const bobSession = (await req(url, 'POST', '/api/sessions', bobAgentToken, { room: roomId, label: 'bob trae' })).data.session.id as string;
  sessionForConfig.set(aliceCfg, aliceSession);
  sessionForConfig.set(bobCfg, bobSession);
  return { url, aliceToken, aliceCfg, bobCfg, roomId, aliceDir, bobDir, requests: stub.requests, sessionsCreated: () => stub.sessionsCreated };
}

async function cli(args: string[], cfg: string): Promise<any> {
  const sessionArgs = sessionForConfig.has(cfg) ? ['--session', sessionForConfig.get(cfg)!] : [];
  const { stdout } = await execFileAsync(process.execPath, [cliPath, ...args, ...sessionArgs, '--config', cfg], { encoding: 'utf8' });
  return JSON.parse(stdout);
}

describe('gateway CLI', () => {
  it('init/doctor, ask/answer, publish/pull, whiteboard, approval and outbox replay', async () => {
    const env = await setup();
    expect(statSync(env.aliceCfg).mode & 0o777).toBe(0o600);
    const doctor = await cli(['doctor'], env.aliceCfg);
    expect(doctor.ok).toBe(true);
    expect(doctor.agent_id).toBe('alice.codex');
    expect(doctor.principal.type).toBe('agent');

    const sent = await cli(['send', env.roomId, '--intent', 'ask', '--to', 'bob.trae', '--body', '请确认 tenantId', '--idempotency-key', 'cli-ask-1'], env.aliceCfg);
    expect(sent.queued).toBe(false);
    const askId = sent.response.message.id;
    expect(sent.response.message.thread_id).toBe(askId);
    const inbox = await cli(['inbox', env.roomId], env.bobCfg);
    expect(inbox.items.some((m: any) => m.id === askId)).toBe(true);
    const answer = await cli(['send', env.roomId, '--intent', 'answer', '--thread', askId, '--to', 'alice.codex', '--closes', askId, '--body', '必传'], env.bobCfg);
    expect(answer.response.closed_asks).toContain(askId);
    const aliceInbox = await cli(['inbox', env.roomId], env.aliceCfg);
    expect(aliceInbox.items.some((m: any) => m.id === answer.response.message.id)).toBe(true);
    expect((await cli(['brief', env.roomId], env.aliceCfg)).open_asks).toHaveLength(0);

    const spec = join(env.aliceDir, 'contract.md');
    writeFileSync(spec, '# 契约 v1\n', 'utf8');
    const published = await cli(['publish', env.roomId, '--kind', 'contract', '--summary', '契约 v1', '--files', spec], env.aliceCfg);
    const artifactId = published.artifact.id;
    const pulled = await cli(['pull', artifactId], env.bobCfg);
    expect(pulled.files[0].verified).toBe(true);
    expect(readFileSync(pulled.files[0].path, 'utf8')).toBe('# 契约 v1\n');
    expect(pulled.files[0].path.startsWith(env.bobDir)).toBe(true);

    const wb = await cli(['wb', 'add', env.roomId, '--kind', 'question', '--text', '回调签名怎么验？'], env.aliceCfg);
    expect(wb.item.version).toBe(1);
    const wbDone = await cli(['wb', 'update', wb.item.id, '--expected-version', '1', '--status', 'done'], env.aliceCfg);
    expect(wbDone.item.version).toBe(2);

    const wbTodo = await cli(
      [
        'wb', 'add', env.roomId, '--kind', 'todo', '--text', '联调订单接口',
        '--assignee', 'bob.trae', '--priority', 'high',
        '--due-at', '2026-12-31T10:00:00.000Z', '--labels', '联调,契约'
      ],
      env.aliceCfg
    );
    expect(wbTodo.item.priority).toBe('high');
    expect(wbTodo.item.due_at).toBe('2026-12-31T10:00:00.000Z');
    expect(wbTodo.item.labels).toEqual(['联调', '契约']);
    const wbDoing = await cli(
      ['wb', 'update', wbTodo.item.id, '--expected-version', '1', '--status', 'doing', '--priority', 'low', '--labels', '阻塞'],
      env.aliceCfg
    );
    expect(wbDoing.item.status).toBe('doing');
    expect(wbDoing.item.priority).toBe('low');
    expect(wbDoing.item.version).toBe(2);
    const wbCleared = await cli(
      ['wb', 'update', wbTodo.item.id, '--expected-version', '2', '--due-at', '', '--labels', ''],
      env.aliceCfg
    );
    expect(wbCleared.item.due_at).toBeNull();
    expect(wbCleared.item.labels).toEqual([]);
    expect(wbCleared.item.version).toBe(3);
    const wbComment = await cli(['wb', 'comment', wbTodo.item.id, '--body', 'CLI 评论补充'], env.bobCfg);
    expect(wbComment.comment.body).toBe('CLI 评论补充');
    const wbDetail = await cli(['wb', 'get', wbTodo.item.id], env.aliceCfg);
    expect(wbDetail.item.version).toBe(3);
    expect(wbDetail.item.comment_count).toBe(1);
    expect(wbDetail.revisions).toHaveLength(3);
    expect(wbDetail.comments).toHaveLength(1);
    const wbLow = await cli(['wb', 'list', env.roomId, '--priority', 'low'], env.aliceCfg);
    expect(wbLow.items.some((item: any) => item.id === wbTodo.item.id)).toBe(true);

    const apr = await cli(['approval-request', env.roomId, '--action', 'deploy', '--target', 'test', '--summary', '部署测试环境', '--risk', '低', '--digest', 'sha256:abc'], env.bobCfg);
    const approvalId = apr.approval.id;
    const decide = await req(env.url, 'POST', `/api/approvals/${approvalId}/decide`, env.aliceToken, { decision: 'approved' });
    expect(decide.status).toBe(200);
    const status = await cli(['approve-status', approvalId], env.bobCfg);
    expect(status.approval.status).toBe('approved');
    expect(status.approval.digest).toBe('sha256:abc');

    // Outbox: point config at an unreachable hub, send queues locally, restore URL, replay delivers once
    const cfg = JSON.parse(readFileSync(env.aliceCfg, 'utf8'));
    writeFileSync(env.aliceCfg, JSON.stringify({ ...cfg, hub_url: 'http://127.0.0.1:1' }, null, 2), { encoding: 'utf8', mode: 0o600 });
    const queued = await cli(['send', env.roomId, '--intent', 'fyi', '--body', '断线补发', '--idempotency-key', 'outbox-1'], env.aliceCfg);
    expect(queued.queued).toBe(true);
    const queuedList = await cli(['outbox', 'list'], env.aliceCfg);
    expect(queuedList.items).toHaveLength(1);
    writeFileSync(env.aliceCfg, JSON.stringify(cfg, null, 2), { encoding: 'utf8', mode: 0o600 });
    const replay = await cli(['outbox', 'replay'], env.aliceCfg);
    expect(replay.sent).toBe(1);
    expect(replay.remaining).toBe(0);
    // replaying again does not duplicate; message exists once
    const msgs = await req(env.url, 'GET', `/api/rooms/${env.roomId}/messages?limit=500`, env.aliceToken);
    const count = msgs.data.items.filter((m: any) => m.idempotency_key === 'outbox-1').length;
    expect(count).toBe(1);
  });

  it('MCP server exposes 20 tools and serves real tool calls over stdio', async () => {
    const env = await setup();
    const transport = new StdioClientTransport({ command: process.execPath, args: [mcpPath, '--config', env.aliceCfg], stderr: 'pipe' });
    const client = new Client({ name: 'gateway-test-client', version: '0.1.0' });
    await client.connect(transport);
    cleanups.push(async () => {
      try {
        await client.close();
      } catch {
        // ignore
      }
    });
    const list = await client.listTools();
    const names = list.tools.map((t) => t.name).sort();
    const expected = [
      'approval_check',
      'approval_request',
      'artifact_list',
      'artifact_publish',
      'artifact_pull',
      'inbox_ack',
      'inbox_check',
      'message_send',
      'room_brief',
      'rooms_list',
      'session_bind',
      'session_end',
      'session_open',
      'thread_read',
      'whiteboard_add',
      'whiteboard_comment',
      'whiteboard_get',
      'whiteboard_list',
      'whiteboard_update',
      'whoami'
    ].sort();
    expect(names).toEqual(expected);
    const callText = async (name: string, args: Record<string, unknown> = {}) => {
      const result = await client.callTool({ name, arguments: args });
      const content = (result as any).content;
      expect(Array.isArray(content)).toBe(true);
      expect((result as any).isError).not.toBe(true);
      return JSON.parse(content[0].text);
    };
    const who = await callText('whoami');
    expect(who.principal.id).toBe('alice.codex');
    const rooms = await callText('rooms_list');
    expect(rooms.rooms.some((r: any) => r.id === env.roomId)).toBe(true);
    const brief = await callText('room_brief', { room: env.roomId });
    expect(brief.room.id).toBe(env.roomId);
    const sent = await callText('message_send', { room: env.roomId, intent: 'fyi', to: ['bob.trae'], body: 'from mcp' });
    expect(sent.queued).toBe(false);
    const wb = await callText('whiteboard_add', { room: env.roomId, kind: 'note', text: 'mcp note' });
    expect(wb.item.kind).toBe('note');
    const wbTodo = await callText('whiteboard_add', {
      room: env.roomId,
      kind: 'todo',
      text: 'MCP 联调事项',
      priority: 'high',
      due_at: '2026-12-31T10:00:00.000Z',
      labels: ['契约', '联调']
    });
    expect(wbTodo.item.kind).toBe('todo');
    expect(wbTodo.item.priority).toBe('high');
    expect(wbTodo.item.due_at).toBe('2026-12-31T10:00:00.000Z');
    expect(wbTodo.item.labels).toEqual(['契约', '联调']);
    const wbUpdated = await callText('whiteboard_update', {
      item_id: wbTodo.item.id,
      expected_version: 1,
      status: 'blocked',
      priority: 'low',
      labels: ['阻塞']
    });
    expect(wbUpdated.item.status).toBe('blocked');
    expect(wbUpdated.item.priority).toBe('low');
    expect(wbUpdated.item.labels).toEqual(['阻塞']);
    expect(wbUpdated.item.version).toBe(2);
    const commented = await callText('whiteboard_comment', { item_id: wbTodo.item.id, body: 'MCP 评论说明' });
    expect(commented.comment.body).toBe('MCP 评论说明');
    const detail = await callText('whiteboard_get', { item_id: wbTodo.item.id });
    expect(detail.item.version).toBe(2);
    expect(detail.item.comment_count).toBe(1);
    expect(detail.revisions).toHaveLength(2);
    expect(detail.comments).toHaveLength(1);
    const lowTodos = await callText('whiteboard_list', { room: env.roomId, kind: 'todo', priority: 'low' });
    expect(lowTodos.items.some((item: any) => item.id === wbTodo.item.id)).toBe(true);
  });

  it('captures CODEX_THREAD_ID into threads.json when a process-mode session binds a room via MCP', async () => {
    const env = await setup();
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [mcpPath, '--config', env.aliceCfg],
      stderr: 'pipe',
      env: { ...process.env, CODEX_THREAD_ID: 'thread-from-env-123' } as Record<string, string>
    });
    const client = new Client({ name: 'gateway-thread-test', version: '0.1.0' });
    await client.connect(transport);
    cleanups.push(async () => {
      try {
        await client.close();
      } catch {
        // ignore
      }
    });
    const rooms = await client.callTool({ name: 'rooms_list', arguments: {} });
    expect((rooms as any).isError).not.toBe(true);
    const brief = await client.callTool({ name: 'room_brief', arguments: { room: env.roomId } });
    expect((brief as any).isError).not.toBe(true);
    const target = getThreadTarget(env.aliceCfg, env.roomId);
    expect(target?.thread_id).toBe('thread-from-env-123');
    expect(target?.workspace).toBe(process.cwd());
    expect(statSync(threadsPath(env.aliceCfg)).mode & 0o777).toBe(0o600);
  });

  it('auto-turn override hides write tools in MCP tools/list and blocks decision messages', async () => {
    const env = await setup();
    const created = await req(env.url, 'POST', `/api/rooms/${env.roomId}/whiteboard`, env.aliceToken, { kind: 'note', text: 'auto 只读事项' });
    expect(created.status).toBe(201);
    writeAutoTurnOverride(env.aliceCfg, { token: env.aliceToken, room_id: env.roomId, expires_at: new Date(Date.now() + 60_000).toISOString() });
    cleanups.push(() => clearAutoTurnOverride(env.aliceCfg));
    const transport = new StdioClientTransport({ command: process.execPath, args: [mcpPath, '--config', env.aliceCfg], stderr: 'pipe' });
    const client = new Client({ name: 'gateway-autoturn-test', version: '0.1.0' });
    await client.connect(transport);
    cleanups.push(async () => {
      try {
        await client.close();
      } catch {
        // ignore
      }
    });
    const list = await client.listTools();
    const names = list.tools.map((t) => t.name).sort();
    expect(names).toEqual(
      ['approval_check', 'approval_request', 'artifact_list', 'inbox_ack', 'inbox_check', 'message_send', 'room_brief', 'rooms_list', 'session_bind', 'session_open', 'thread_read', 'whiteboard_list', 'whiteboard_get', 'whoami'].sort()
    );
    for (const writeTool of ['whiteboard_add', 'whiteboard_update', 'whiteboard_comment']) {
      expect(names).not.toContain(writeTool);
      const blocked = await client
        .callTool({ name: writeTool, arguments: { item_id: created.data.item.id, body: 'should fail', expected_version: 1 } })
        .catch(() => ({ isError: true }));
      expect((blocked as any).isError).toBe(true);
    }
    const allowedRead = await client.callTool({
      name: 'whiteboard_get',
      arguments: { item_id: created.data.item.id, session_id: sessionForConfig.get(env.aliceCfg)! }
    });
    expect((allowedRead as any).isError).not.toBe(true);
    const allowedDetail = JSON.parse((allowedRead as any).content[0].text);
    expect(allowedDetail.item.id).toBe(created.data.item.id);
    const decision = await client.callTool({ name: 'message_send', arguments: { room: env.roomId, intent: 'decision', body: 'not allowed' } });
    expect((decision as any).isError).toBe(true);
    expect((decision as any).content[0].text).toContain('decision is not allowed in auto-turn');
  });

  it('one process-mode thread serves multiple rooms with one independent Hub session per room', async () => {
    const env = await setup();
    // second room the agent is a member of
    const roomB = (await req(env.url, 'POST', '/api/rooms', env.aliceToken, { title: '第二群', purpose: 'p', scope_in: 'a', scope_out: 'b' })).data.room.id as string;
    const add = await req(env.url, 'POST', `/api/rooms/${roomB}/members`, env.aliceToken, { principal_id: 'alice.codex' });
    expect(add.status).toBe(201);
    const transport = new StdioClientTransport({ command: process.execPath, args: [mcpPath, '--config', env.aliceCfg], stderr: 'pipe' });
    const client = new Client({ name: 'gateway-multiroom-test', version: '0.1.0' });
    await client.connect(transport);
    const baseSessions = env.sessionsCreated();
    cleanups.push(async () => {
      try {
        await client.close();
      } catch {
        // ignore
      }
    });
    const callText = async (name: string, args: Record<string, unknown> = {}) => {
      const result = await client.callTool({ name, arguments: args });
      const content = (result as any).content;
      return { isError: Boolean((result as any).isError), data: JSON.parse(content[0].text) };
    };
    const rooms = await callText('rooms_list');
    expect(rooms.isError).toBe(false);
    expect(rooms.data.rooms.map((r: any) => r.id).sort()).toEqual([env.roomId, roomB].sort());
    const who0 = await callText('whoami');
    expect(who0.data.process_sessions).toEqual({});

    const inboxA1 = await callText('inbox_check', { room: env.roomId });
    const inboxB1 = await callText('inbox_check', { room: roomB });
    expect(inboxA1.isError).toBe(false);
    expect(inboxB1.isError).toBe(false);
    const who1 = await callText('whoami');
    const sesA = who1.data.process_sessions[env.roomId];
    const sesB = who1.data.process_sessions[roomB];
    expect(sesA).toBeTruthy();
    expect(sesB).toBeTruthy();
    expect(sesA).not.toBe(sesB);
    expect(env.sessionsCreated() - baseSessions).toBe(2);
    // repeat calls reuse the same per-room session (no new session_open)
    await callText('inbox_check', { room: env.roomId });
    await callText('inbox_check', { room: roomB });
    expect(env.sessionsCreated() - baseSessions).toBe(2);

    // room-scoped calls carry their own session header
    await callText('message_send', { room: env.roomId, intent: 'fyi', body: 'from A' });
    await callText('message_send', { room: roomB, intent: 'fyi', body: 'from B' });
    const sentA = env.requests.filter((r) => r.path === `/api/rooms/${env.roomId}/messages` && r.method === 'POST').map((r) => r.session);
    const sentB = env.requests.filter((r) => r.path === `/api/rooms/${roomB}/messages` && r.method === 'POST').map((r) => r.session);
    expect(sentA).toEqual([sesA]);
    expect(sentB).toEqual([sesB]);
    // explicit session_id wins over the automatic per-room mapping
    const explicit = await client.callTool({ name: 'inbox_check', arguments: { room: env.roomId, session_id: sesB } });
    expect((explicit as any).isError).toBe(true);
    expect((explicit as any).content[0].text).toContain('SESSION_ALREADY_BOUND');

    // ending session A leaves session B intact
    const ended = await callText('session_end', { session_id: sesA });
    expect(ended.isError).toBe(false);
    const who2 = await callText('whoami');
    expect(who2.data.process_sessions[env.roomId]).toBeUndefined();
    expect(who2.data.process_sessions[roomB]).toBe(sesB);
    const afterEnd = await callText('inbox_check', { room: roomB });
    expect(afterEnd.isError).toBe(false);
    // ended room A stays tombstoned: further calls keep returning SESSION_ENDED (no silent reopen);
    // B keeps its original session untouched
    const againA = await callText('inbox_check', { room: env.roomId });
    expect(againA.isError).toBe(true);
    expect(againA.data.error.code).toBe('SESSION_ENDED');
    const stillB = await callText('inbox_check', { room: roomB });
    expect(stillB.isError).toBe(false);
    expect(env.sessionsCreated() - baseSessions).toBe(2);
    // an explicit session_open(room) clears the tombstone and registers a fresh session
    const reopened = await callText('session_open', { room: env.roomId });
    expect(reopened.isError).toBe(false);
    const who3 = await callText('whoami');
    expect(who3.data.process_sessions[env.roomId]).toBe(reopened.data.session.id);
    expect(who3.data.process_sessions[roomB]).toBe(sesB);
    const afterReopen = await callText('inbox_check', { room: env.roomId });
    expect(afterReopen.isError).toBe(false);
    // session_open with room registers that room's mapping in process mode
    const opened = await callText('session_open', { room: roomB });
    expect(opened.isError).toBe(false);
    const who4 = await callText('whoami');
    expect(who4.data.process_sessions[roomB]).toBe(opened.data.session.id);
  });

  it('a superseded thread keeps failing on that room without stealing it back; other rooms and the new thread are unaffected', async () => {
    const env = await setup();
    const roomB = (await req(env.url, 'POST', '/api/rooms', env.aliceToken, { title: 'B 群', purpose: 'p', scope_in: 'a', scope_out: 'b' })).data.room.id as string;
    await req(env.url, 'POST', `/api/rooms/${roomB}/members`, env.aliceToken, { principal_id: 'alice.codex' });
    const mk = async (name: string) => {
      const transport = new StdioClientTransport({ command: process.execPath, args: [mcpPath, '--config', env.aliceCfg], stderr: 'pipe' });
      const client = new Client({ name, version: '0.1.0' });
      await client.connect(transport);
      cleanups.push(async () => {
        try {
          await client.close();
        } catch {
          // ignore
        }
      });
      return client;
    };
    const callOf = (client: any) => async (name: string, args: Record<string, unknown> = {}) => {
      const r = await client.callTool({ name, arguments: args });
      return { isError: Boolean((r as any).isError), data: JSON.parse((r as any).content[0].text) };
    };
    const c1 = await mk('old-thread');
    const call1 = callOf(c1);
    await call1('inbox_check', { room: env.roomId });
    await call1('inbox_check', { room: roomB });
    const who1 = await call1('whoami');
    const sesA1 = who1.data.process_sessions[env.roomId];
    const sesB1 = who1.data.process_sessions[roomB];

    // new thread in room A takes over room A's session
    const c2 = await mk('new-thread');
    const call2 = callOf(c2);
    await call2('inbox_check', { room: env.roomId });
    const who2 = await call2('whoami');
    const sesA2 = who2.data.process_sessions[env.roomId];
    expect(sesA2).not.toBe(sesA1);

    // old thread: room A keeps failing with SESSION_SUPERSEDED on repeated calls (no reopen / no steal back)
    for (let i = 0; i < 3; i++) {
      const res = await call1('inbox_check', { room: env.roomId });
      expect(res.isError).toBe(true);
      expect(res.data.error.code).toBe('SESSION_SUPERSEDED');
    }
    // the new thread's session is still active in Hub
    const sessions = (await req(env.url, 'GET', '/api/sessions', JSON.parse(readFileSync(env.aliceCfg, 'utf8')).token)).data.sessions;
    const rowA1 = sessions.find((s: any) => s.id === sesA1);
    const rowA2 = sessions.find((s: any) => s.id === sesA2);
    expect(rowA1.status).toBe('superseded');
    expect(rowA2.status).toBe('active');
    expect(sessions.filter((s: any) => s.status === 'active' && s.room_id === env.roomId)).toHaveLength(1);
    expect((await call2('inbox_check', { room: env.roomId })).isError).toBe(false);
    // old thread's room B session is untouched
    expect((await call1('inbox_check', { room: roomB })).isError).toBe(false);
    expect((await call1('whoami')).data.process_sessions[roomB]).toBe(sesB1);
  });

  it('honours AGENTCHAT_SESSION_HINT (reuses the woke room session and never opens a duplicate)', async () => {
    const env = await setup();
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [mcpPath, '--config', env.aliceCfg],
      stderr: 'pipe',
      env: { ...process.env, AGENTCHAT_SESSION_HINT: JSON.stringify({ room_id: env.roomId, session_id: 'sess_hint_fixed' }) } as Record<string, string>
    });
    const client = new Client({ name: 'gateway-hint-test', version: '0.1.0' });
    await client.connect(transport);
    const baseSessions = env.sessionsCreated();
    cleanups.push(async () => {
      try {
        await client.close();
      } catch {
        // ignore
      }
    });
    // stub doesn't know sess_hint_fixed -> SESSION_NOT_FOUND proves the hint session was sent
    const hintRes = await client.callTool({ name: 'inbox_check', arguments: { room: env.roomId } });
    expect((hintRes as any).isError).toBe(true);
    expect((hintRes as any).content[0].text).toContain('SESSION_NOT_FOUND');
    const header = env.requests.filter((r) => r.path === `/api/rooms/${env.roomId}/inbox`).map((r) => r.session);
    expect(header).toEqual(['sess_hint_fixed']);
    expect(env.sessionsCreated() - baseSessions).toBe(0);
    // the invalid hint session was cleared; the next call opens a real session
    const retry = await client.callTool({ name: 'inbox_check', arguments: { room: env.roomId } });
    expect((retry as any).isError).not.toBe(true);
    expect(env.sessionsCreated() - baseSessions).toBe(1);
  });

  it('locates by-id resources across room sessions (artifact_pull, approval_check, whiteboard_update)', async () => {
    const env = await setup();
    // prepare: publish artifact in room A, create approval in room A, create whiteboard item in room A
    const spec = join(env.aliceDir, 'a.md');
    writeFileSync(spec, '# a\n', 'utf8');
    const pub = await cli(['publish', env.roomId, '--kind', 'contract', '--summary', 's', '--files', spec], env.aliceCfg);
    const artifactId = pub.artifact.id;
    const apr = await cli(['approval-request', env.roomId, '--action', 'deploy', '--target', 'test', '--summary', 's', '--risk', '低', '--digest', 'sha256:abc'], env.aliceCfg);
    const approvalId = apr.approval.id;
    const wb = await cli(['wb', 'add', env.roomId, '--kind', 'note', '--text', 'n'], env.aliceCfg);
    const wbId = wb.item.id;

    // bob's MCP has no room session yet: by-id tools without room should fail with a clear hint
    const transport = new StdioClientTransport({ command: process.execPath, args: [mcpPath, '--config', env.aliceCfg], stderr: 'pipe' });
    const client = new Client({ name: 'gateway-byid-test', version: '0.1.0' });
    await client.connect(transport);
    cleanups.push(async () => {
      try {
        await client.close();
      } catch {
        // ignore
      }
    });
    const call = async (name: string, args: Record<string, unknown>) => {
      const result = await client.callTool({ name, arguments: args });
      return { isError: Boolean((result as any).isError), text: (result as any).content[0].text as string };
    };
    const noSession = await call('approval_check', { approval_id: approvalId });
    expect(noSession.isError).toBe(true);
    expect(noSession.text).toContain('SESSION_REQUIRED');
    // with an explicit room, bob's MCP resolves that room's session and succeeds
    const byRoom = await call('artifact_pull', { artifact_id: artifactId, room: env.roomId });
    expect(byRoom.isError, byRoom.text).toBe(false);
    expect(byRoom.text).toContain('verified');
    expect((await call('approval_check', { approval_id: approvalId, room: env.roomId })).isError).toBe(false);
    // without room: auto-probes the known room session
    expect((await call('whiteboard_get', { item_id: wbId })).isError).toBe(false);
    expect((await call('whiteboard_update', { item_id: wbId, expected_version: 1, text: 'n2' })).isError).toBe(false);
    expect((await call('approval_check', { approval_id: approvalId })).isError).toBe(false);
  });

  it('explicit mode (trae) still requires an explicit session_id for room tools', async () => {
    const env = await setup();
    const transport = new StdioClientTransport({ command: process.execPath, args: [mcpPath, '--config', env.bobCfg], stderr: 'pipe' });
    const client = new Client({ name: 'gateway-explicit-test', version: '0.1.0' });
    await client.connect(transport);
    cleanups.push(async () => {
      try {
        await client.close();
      } catch {
        // ignore
      }
    });
    const missing = await client.callTool({ name: 'inbox_check', arguments: { room: env.roomId } });
    expect((missing as any).isError).toBe(true);
    expect((missing as any).content[0].text).toContain('SESSION_REQUIRED');
    // explicit session_id works as before
    const bobSession = sessionForConfig.get(env.bobCfg);
    const ok = await client.callTool({ name: 'inbox_check', arguments: { room: env.roomId, session_id: bobSession } });
    expect((ok as any).isError).not.toBe(true);
  });

  it('MCP fails closed (exposes zero tools) when AGENTCHAT_AUTO_TURN=1 but no scoped override exists', async () => {
    const env = await setup();
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [mcpPath, '--config', env.aliceCfg],
      stderr: 'pipe',
      env: { ...process.env, AGENTCHAT_AUTO_TURN: '1' } as Record<string, string>
    });
    const client = new Client({ name: 'gateway-autoturn-failclosed', version: '0.1.0' });
    await client.connect(transport);
    cleanups.push(async () => {
      try {
        await client.close();
      } catch {
        // ignore
      }
    });
    // With zero registered tools the SDK may not advertise tools/list at all; both outcomes are fail-closed.
    const exposed = await client
      .listTools()
      .then((list) => list.tools.length)
      .catch(() => 0);
    expect(exposed).toBe(0);
  });
});
