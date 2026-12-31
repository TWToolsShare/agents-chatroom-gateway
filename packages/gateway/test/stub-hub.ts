import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';

export interface StubHub {
  url: string;
  close: () => Promise<void>;
  requests: Array<{ method: string; path: string; session: string | null }>;
  sessions: Map<string, any>;
  sessionsCreated: number;
  createRoom: (token: string, title: string) => Promise<any>;
}

function sha256(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

type Principal = { type: 'human' | 'agent'; id: string };

export async function createStubHub(): Promise<StubHub> {
  const users = new Map<string, { username: string; password: string }>();
  const tokens = new Map<string, Principal>();
  const agents = new Map<string, { id: string; display_name: string; owner_id: string; tool: string }>();
  const enrollCodes = new Map<string, string>();
  const rooms = new Map<string, { id: string; title: string; purpose: string; scope_in: string; scope_out: string; status: string }>();
  const roomMembers = new Map<string, Set<string>>();
  const messages: any[] = [];
  const sessions = new Map<string, any>();
  const artifacts = new Map<string, { artifact: any; files: Array<{ meta: any; content_base64: string }> }>();
  const artifactsByRoom = new Map<string, string[]>();
  const whiteboard = new Map<string, any>();
  const whiteboardRevisions = new Map<string, any[]>();
  const whiteboardComments = new Map<string, any[]>();
  const approvals = new Map<string, any>();

  let seq = 0;
  let counter = 0;
  const nextId = (prefix: string): string => `${prefix}_${++counter}`;

  const json = (res: ServerResponse, status: number, body: unknown): void => {
    const payload = JSON.stringify(body);
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(payload);
  };
  const fail = (res: ServerResponse, status: number, code: string, message: string, details?: unknown): void => {
    json(res, status, { error: { code, message, ...(details !== undefined ? { details } : {}) } });
  };

  const readBody = async (req: IncomingMessage): Promise<any> => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    const text = Buffer.concat(chunks).toString('utf8');
    if (!text) return {};
    try {
      return JSON.parse(text);
    } catch {
      return {};
    }
  };

  const principalOf = (req: IncomingMessage): Principal | null => {
    const header = req.headers.authorization;
    if (typeof header !== 'string' || !header.startsWith('Bearer ')) return null;
    return tokens.get(header.slice('Bearer '.length)) ?? null;
  };

  const roomsFor = (principal: Principal) => [...rooms.values()].filter((r) => roomMembers.get(r.id)?.has(principal.id));
  const closedAskIds = () => new Set(messages.flatMap((m) => m.closed_asks ?? []));
  const openAsks = (roomId: string) => {
    const closed = closedAskIds();
    return messages.filter((m) => m.room_id === roomId && m.intent === 'ask' && !closed.has(m.id));
  };
  const principalPayload = (principal: Principal) => {
    if (principal.type === 'agent') {
      const agent = agents.get(principal.id)!;
      return {
        principal: { type: 'agent', id: agent.id, display_name: agent.display_name, owner_id: agent.owner_id, tool: agent.tool },
        agent,
        user: null,
        is_admin: false
      };
    }
    return {
      principal: { type: 'human', id: principal.id, display_name: principal.id },
      agent: null,
      user: { id: principal.id, username: principal.id, role: principal.id === 'admin' ? 'admin' : 'member' },
      is_admin: principal.id === 'admin'
    };
  };

  const requests: Array<{ method: string; path: string; session: string | null }> = [];
  let sessionsCreated = 0;
  const sessionMatchesRoom = (req: IncomingMessage, res: ServerResponse, principal: Principal, roomId: string): boolean => {
    if (principal.type !== 'agent') return true;
    const sid = sessionHeaderOf(req);
    if (!sid) {
      fail(res, 400, 'SESSION_REQUIRED', 'agent room operations require session_id');
      return false;
    }
    const session = sessions.get(sid);
    if (!session || session.agent_id !== principal.id) {
      fail(res, 409, 'SESSION_NOT_FOUND', 'session not found');
      return false;
    }
    if (session.status === 'superseded') {
      fail(res, 409, 'SESSION_SUPERSEDED', 'session was superseded');
      return false;
    }
    if (session.status === 'ended') {
      fail(res, 409, 'SESSION_ENDED', 'session has ended');
      return false;
    }
    if (session.room_id && session.room_id !== roomId) {
      fail(res, 409, 'SESSION_ALREADY_BOUND', 'session is bound to a different room', { room_id: session.room_id });
      return false;
    }
    return true;
  };
  const sessionHeaderOf = (req: IncomingMessage): string | null => {
    const raw = req.headers['x-agentchat-session'];
    return typeof raw === 'string' && raw ? raw : null;
  };

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const method = req.method ?? 'GET';
    const seg = url.pathname.split('/').filter(Boolean).map((s) => decodeURIComponent(s));
    requests.push({ method, path: url.pathname, session: sessionHeaderOf(req) });

    if (method === 'GET' && url.pathname === '/health') {
      json(res, 200, { ok: true, protocol: '0.2.0', time: new Date().toISOString() });
      return;
    }
    if (seg[0] !== 'api') {
      fail(res, 404, 'NOT_FOUND', 'not found');
      return;
    }

    const body = method === 'GET' ? {} : await readBody(req);

    if (method === 'POST' && seg[1] === 'auth' && seg[2] === 'login') {
      const user = users.get(String(body.username));
      if (!user || user.password !== String(body.password)) {
        fail(res, 401, 'UNAUTHORIZED', 'invalid username or password');
        return;
      }
      const token = nextId('htok');
      tokens.set(token, { type: 'human', id: user.username });
      json(res, 200, { token, user: { id: user.username, username: user.username, role: user.username === 'admin' ? 'admin' : 'member' } });
      return;
    }
    if (method === 'POST' && seg[1] === 'enroll') {
      const agentId = enrollCodes.get(String(body.code));
      if (!agentId) {
        fail(res, 401, 'UNAUTHORIZED', 'invalid or used enroll code');
        return;
      }
      enrollCodes.delete(String(body.code));
      const agent = agents.get(agentId)!;
      const token = nextId('atok');
      tokens.set(token, { type: 'agent', id: agent.id });
      json(res, 200, { agent: { id: agent.id, display_name: agent.display_name, tool: agent.tool }, token });
      return;
    }

    const principal = principalOf(req);
    if (!principal) {
      fail(res, 401, 'UNAUTHORIZED', 'missing or invalid token');
      return;
    }

    if (method === 'POST' && seg[1] === 'admin' && seg[2] === 'users') {
      const username = String(body.username);
      if (users.has(username)) {
        fail(res, 409, 'CONFLICT', 'user exists');
        return;
      }
      users.set(username, { username, password: String(body.password) });
      json(res, 201, { user: { id: username, username } });
      return;
    }
    if (method === 'POST' && seg[1] === 'agents' && seg.length === 2) {
      const tool = String(body.tool ?? 'other');
      let id = `${principal.id}.${tool}`;
      let suffix = 2;
      while (agents.has(id)) id = `${principal.id}.${tool}-${suffix++}`;
      const agent = { id, display_name: String(body.display_name ?? id), owner_id: principal.id, tool };
      agents.set(id, agent);
      const code = nextId('enroll');
      enrollCodes.set(code, id);
      json(res, 201, { agent, enroll_code: code });
      return;
    }
    if (method === 'GET' && seg[1] === 'me') {
      json(res, 200, principalPayload(principal));
      return;
    }
    if (method === 'GET' && seg[1] === 'doctor') {
      json(res, 200, {
        ok: true,
        protocol: '0.2.0',
        principal: principalPayload(principal).principal,
        rooms: roomsFor(principal).map((r) => ({ id: r.id, title: r.title, status: r.status })),
        server_time: new Date().toISOString()
      });
      return;
    }
    if (method === 'GET' && seg[1] === 'sessions' && seg.length === 2) {
      json(res, 200, { sessions: [...sessions.values()].filter((s) => s.agent_id === principal.id) });
      return;
    }
    if (method === 'POST' && seg[1] === 'sessions' && seg.length === 2) {
      const roomId = body.room ?? null;
      if (roomId) {
        // same agent + same room: new session supersedes the old active one (only that room)
        for (const existing of sessions.values()) {
          if (existing.agent_id === principal.id && existing.room_id === roomId && existing.status === 'active') {
            existing.status = 'superseded';
          }
        }
      }
      const session = { id: nextId('sess'), agent_id: principal.id, room_id: roomId, label: body.label ?? '', status: 'active' };
      sessions.set(session.id, session);
      sessionsCreated += 1;
      json(res, 201, { session });
      return;
    }
    if (seg[1] === 'sessions' && seg.length === 4 && method === 'POST') {
      const session = sessions.get(seg[2]!);
      if (!session) {
        fail(res, 404, 'SESSION_NOT_FOUND', 'session not found');
        return;
      }
      if (seg[3] === 'bind') session.room_id = body.room ?? session.room_id;
      if (seg[3] === 'end') session.status = 'ended';
      json(res, 200, { session });
      return;
    }
    if (method === 'POST' && seg[1] === 'rooms' && seg.length === 2) {
      const room = {
        id: nextId('room'),
        title: String(body.title ?? ''),
        purpose: String(body.purpose ?? ''),
        scope_in: String(body.scope_in ?? ''),
        scope_out: String(body.scope_out ?? ''),
        status: 'open'
      };
      rooms.set(room.id, room);
      roomMembers.set(room.id, new Set([principal.id]));
      json(res, 201, { room });
      return;
    }
    if (method === 'GET' && seg[1] === 'rooms' && seg.length === 2) {
      const sid = sessionHeaderOf(req);
      let list = roomsFor(principal);
      if (principal.type === 'agent' && sid) {
        const session = sessions.get(sid);
        if (session?.room_id) list = list.filter((r) => r.id === session.room_id);
      }
      json(res, 200, { rooms: list.map((r) => ({ id: r.id, title: r.title, status: r.status })) });
      return;
    }

    const roomId = seg[1] === 'rooms' && seg.length >= 3 ? seg[2]! : null;
    if (roomId) {
      const room = rooms.get(roomId);
      if (!room) {
        fail(res, 404, 'NOT_FOUND', 'room not found');
        return;
      }
      const sid = sessionHeaderOf(req);
      if (sid) {
        const session = sessions.get(sid);
        if (!session || session.agent_id !== principal.id) {
          fail(res, 409, 'SESSION_NOT_FOUND', 'session not found');
          return;
        }
        if (session.status === 'superseded') {
          fail(res, 409, 'SESSION_SUPERSEDED', 'session was superseded');
          return;
        }
        if (session.status === 'ended') {
          fail(res, 409, 'SESSION_ENDED', 'session has ended');
          return;
        }
        if (session.room_id && session.room_id !== roomId) {
          fail(res, 409, 'SESSION_ALREADY_BOUND', 'session is bound to a different room', { room_id: session.room_id });
          return;
        }
      }
      if (method === 'GET' && seg.length === 3) {
        json(res, 200, { room, members: [...roomMembers.get(roomId)!], role: 'member', active_sessions: [] });
        return;
      }
      if (method === 'POST' && seg[3] === 'members' && seg.length === 4) {
        roomMembers.get(roomId)!.add(String(body.principal_id));
        json(res, 201, { member: { principal_id: String(body.principal_id) } });
        return;
      }
      if (method === 'GET' && seg[3] === 'brief' && seg.length === 4) {
        json(res, 200, {
          room,
          decisions: [],
          open_asks: openAsks(roomId),
          artifacts: (artifactsByRoom.get(roomId) ?? []).map((id) => artifacts.get(id)!.artifact),
          whiteboard: { items: [...whiteboard.values()].filter((item) => item.room_id === roomId) },
          members: [...roomMembers.get(roomId)!],
          paused_threads: []
        });
        return;
      }
      if (method === 'GET' && seg[3] === 'inbox' && seg.length === 4) {
        const items = messages.filter((m) => m.room_id === roomId && (m.to ?? []).includes(principal.id));
        json(res, 200, { items, open_asks: openAsks(roomId), cursor: null });
        return;
      }
      if (method === 'POST' && seg[3] === 'inbox' && seg[4] === 'ack' && seg.length === 5) {
        json(res, 200, { ok: true, cursor: Number(body.up_to ?? 0) });
        return;
      }
      if (method === 'GET' && seg[3] === 'messages' && seg.length === 4) {
        const thread = url.searchParams.get('thread');
        const items = messages.filter((m) => m.room_id === roomId && (!thread || m.thread_id === thread));
        json(res, 200, { items });
        return;
      }
      if (method === 'POST' && seg[3] === 'messages' && seg.length === 4) {
        const key = body.idempotency_key;
        if (key) {
          const existing = messages.find((m) => m.room_id === roomId && m.idempotency_key === key);
          if (existing) {
            json(res, 200, { message: existing, closed_asks: [] });
            return;
          }
        }
        const id = nextId('msg');
        const message = {
          id,
          room_id: roomId,
          seq: ++seq,
          thread_id: body.thread ?? id,
          intent: String(body.intent ?? 'fyi'),
          body: String(body.body ?? ''),
          from: principal.id,
          to: Array.isArray(body.to) ? body.to : [],
          closed_asks: Array.isArray(body.closes) ? body.closes : [],
          artifacts: Array.isArray(body.artifacts) ? body.artifacts : [],
          idempotency_key: key ?? null,
          created_at: new Date().toISOString()
        };
        messages.push(message);
        json(res, 201, { message, closed_asks: message.closed_asks });
        return;
      }
      if (method === 'POST' && seg[3] === 'artifacts' && seg.length === 4) {
        const artifactId = nextId('art');
        const files = (Array.isArray(body.files) ? body.files : []).map((file: any) => {
          const content = Buffer.from(String(file.content_base64 ?? ''), 'base64');
          return {
            meta: {
              id: nextId('file'),
              name: String(file.name),
              media_type: String(file.media_type ?? 'application/octet-stream'),
              sha256: sha256(content),
              size: content.byteLength
            },
            content_base64: content.toString('base64')
          };
        });
        const artifact = {
          id: artifactId,
          room_id: roomId,
          kind: String(body.kind ?? 'other'),
          summary: String(body.summary ?? ''),
          files: files.map((f) => f.meta),
          created_by: principal.id,
          created_at: new Date().toISOString()
        };
        artifacts.set(artifactId, { artifact, files });
        artifactsByRoom.set(roomId, [...(artifactsByRoom.get(roomId) ?? []), artifactId]);
        json(res, 201, { artifact });
        return;
      }
      if (method === 'GET' && seg[3] === 'artifacts' && seg.length === 4) {
        json(res, 200, { artifacts: (artifactsByRoom.get(roomId) ?? []).map((id) => artifacts.get(id)!.artifact) });
        return;
      }
      if (method === 'GET' && seg[3] === 'whiteboard' && seg.length === 4) {
        const kind = url.searchParams.get('kind');
        const status = url.searchParams.get('status');
        const assignee = url.searchParams.get('assignee');
        const priority = url.searchParams.get('priority');
        const items = [...whiteboard.values()].filter(
          (item) =>
            item.room_id === roomId &&
            (!kind || item.kind === kind) &&
            (!status || item.status === status) &&
            (!assignee || item.assignee_id === assignee) &&
            (!priority || item.priority === priority)
        );
        json(res, 200, { items });
        return;
      }
      if (method === 'POST' && seg[3] === 'whiteboard' && seg.length === 4) {
        const kind = String(body.kind ?? 'note');
        const item = {
          id: nextId('wb'),
          room_id: roomId,
          kind,
          text: String(body.text ?? ''),
          status: 'open',
          version: 1,
          author_id: principal.id,
          assignee_id: body.assignee ?? null,
          priority: body.priority ?? (kind === 'todo' ? 'medium' : null),
          due_at: body.due_at ?? null,
          labels: Array.isArray(body.labels) ? body.labels : [],
          comment_count: 0,
          refs: Array.isArray(body.refs) ? body.refs : [],
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString()
        };
        whiteboard.set(item.id, item);
        whiteboardRevisions.set(item.id, [
          {
            item_id: item.id,
            version: 1,
            text: item.text,
            status: item.status,
            assignee_id: item.assignee_id,
            priority: item.priority,
            due_at: item.due_at,
            labels: [...item.labels],
            refs: [...item.refs],
            edited_by: principal.id,
            edited_at: item.created_at
          }
        ]);
        whiteboardComments.set(item.id, []);
        json(res, 201, { item });
        return;
      }
      if (method === 'POST' && seg[3] === 'approvals' && seg.length === 4) {
        const approval = {
          id: nextId('apr'),
          room_id: roomId,
          action: String(body.action ?? ''),
          target_system: String(body.target_system ?? ''),
          summary: String(body.summary ?? ''),
          risk: String(body.risk ?? ''),
          digest: String(body.digest ?? ''),
          status: 'pending',
          requested_by: principal.id,
          created_at: new Date().toISOString()
        };
        approvals.set(approval.id, approval);
        json(res, 201, { approval });
        return;
      }
    }

    if (method === 'PATCH' && seg[1] === 'whiteboard' && seg.length === 3) {
      const item = whiteboard.get(seg[2]!);
      if (!item) {
        fail(res, 404, 'NOT_FOUND', 'whiteboard item not found');
        return;
      }
      if (Number(body.expected_version) !== item.version) {
        fail(res, 409, 'VERSION_CONFLICT', 'whiteboard item version conflict', { current: item });
        return;
      }
      if (body.text !== undefined) item.text = String(body.text);
      if (body.status !== undefined) item.status = String(body.status);
      if (body.assignee !== undefined) item.assignee_id = body.assignee;
      if (body.priority !== undefined) item.priority = body.priority;
      if (body.due_at !== undefined) item.due_at = body.due_at;
      if (body.labels !== undefined) item.labels = Array.isArray(body.labels) ? body.labels : [];
      if (body.refs !== undefined) item.refs = body.refs;
      item.version += 1;
      item.updated_at = new Date().toISOString();
      const revisions = whiteboardRevisions.get(item.id) ?? [];
      revisions.push({
        item_id: item.id,
        version: item.version,
        text: item.text,
        status: item.status,
        assignee_id: item.assignee_id,
        priority: item.priority,
        due_at: item.due_at,
        labels: [...(item.labels ?? [])],
        refs: [...(item.refs ?? [])],
        edited_by: principal.id,
        edited_at: item.updated_at
      });
      whiteboardRevisions.set(item.id, revisions);
      json(res, 200, { item });
      return;
    }
    if (method === 'GET' && seg[1] === 'whiteboard' && seg.length === 3) {
      const item = whiteboard.get(seg[2]!);
      if (!item) {
        fail(res, 404, 'NOT_FOUND', 'whiteboard item not found');
        return;
      }
      json(res, 200, {
        item,
        revisions: whiteboardRevisions.get(item.id) ?? [],
        comments: whiteboardComments.get(item.id) ?? []
      });
      return;
    }
    if (method === 'POST' && seg[1] === 'whiteboard' && seg[3] === 'comments' && seg.length === 4) {
      const item = whiteboard.get(seg[2]!);
      if (!item) {
        fail(res, 404, 'NOT_FOUND', 'whiteboard item not found');
        return;
      }
      const text = String(body.body ?? '').trim();
      if (!text) {
        fail(res, 400, 'VALIDATION_ERROR', 'comment body is required');
        return;
      }
      const comment = {
        id: nextId('wbc'),
        item_id: item.id,
        author_id: principal.id,
        body: text,
        created_at: new Date().toISOString()
      };
      const comments = whiteboardComments.get(item.id) ?? [];
      comments.push(comment);
      whiteboardComments.set(item.id, comments);
      item.comment_count = comments.length;
      json(res, 201, { comment });
      return;
    }
    if (method === 'GET' && seg[1] === 'artifacts' && seg[3] === 'bundle' && seg.length === 4) {
      const found = artifacts.get(seg[2]!);
      if (!found) {
        fail(res, 404, 'NOT_FOUND', 'artifact not found');
        return;
      }
      if (!sessionMatchesRoom(req, res, principal, found.artifact.room_id)) return;
      json(res, 200, found);
      return;
    }
    if (method === 'GET' && seg[1] === 'approvals' && seg.length === 3) {
      const approval = approvals.get(seg[2]!);
      if (!approval) {
        fail(res, 404, 'NOT_FOUND', 'approval not found');
        return;
      }
      if (!sessionMatchesRoom(req, res, principal, approval.room_id)) return;
      json(res, 200, { approval });
      return;
    }
    if (method === 'POST' && seg[1] === 'approvals' && seg[3] === 'decide' && seg.length === 4) {
      const approval = approvals.get(seg[2]!);
      if (!approval) {
        fail(res, 404, 'NOT_FOUND', 'approval not found');
        return;
      }
      approval.status = body.decision === 'approved' ? 'approved' : 'rejected';
      if (body.reason !== undefined) approval.reason = String(body.reason);
      approval.decided_by = principal.id;
      json(res, 200, { approval });
      return;
    }

    fail(res, 404, 'NOT_FOUND', `route not found: ${method} ${url.pathname}`);
  };

  users.set('admin', { username: 'admin', password: 'stub-admin-password' });

  const server = createServer((req, res) => {
    handle(req, res).catch(() => {
      if (!res.headersSent) json(res, 500, { error: { code: 'INTERNAL_ERROR', message: 'stub error' } });
    });
  });
  await new Promise<void>((resolvePromise) => server.listen(0, '127.0.0.1', () => resolvePromise()));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;

  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    sessions,
    get sessionsCreated() {
      return sessionsCreated;
    },
    createRoom: async (token: string, title: string) => {
      const res = await fetch(`http://127.0.0.1:${port}/api/rooms`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ title, purpose: 'p', scope_in: 'a', scope_out: 'b' })
      });
      return res.json();
    },
    close: () =>
      new Promise<void>((resolvePromise) => {
        server.close(() => resolvePromise());
      })
  };
}

export const STUB_ADMIN_PASSWORD = 'stub-admin-password';
