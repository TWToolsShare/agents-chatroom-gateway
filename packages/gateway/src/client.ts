import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { GatewayConfig } from './config.js';
import { readAutoTurnOverride } from './auto-turn.js';

export class GatewayApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'GatewayApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export class GatewayNetworkError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GatewayNetworkError';
  }
}

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

function safeFilename(name: string): string {
  return name.replaceAll('\\', '/').split('/').filter((p) => p && p !== '.' && p !== '..').pop() ?? 'file';
}

export class GatewayClient {
  private sessionId?: string;
  private autoTurnToken?: string;
  private requireAutoTurnScope = false;

  constructor(public readonly config: GatewayConfig, sessionId?: string, configPath?: string) {
    this.sessionId = sessionId;
    if (configPath) {
      const override = readAutoTurnOverride(configPath);
      if (override) this.autoTurnToken = override.token;
      if (process.env.AGENTCHAT_AUTO_TURN === '1') this.requireAutoTurnScope = true;
    }
  }

  setSessionId(sessionId?: string): void {
    this.sessionId = sessionId;
  }

  getSessionId(): string | undefined {
    return this.sessionId;
  }

  async request<T = any>(method: string, path: string, body?: unknown, sessionId?: string | null): Promise<T> {
    const activeSession = sessionId ?? this.sessionId;
    const token = this.autoTurnToken ?? (this.requireAutoTurnScope ? undefined : this.config.token);
    if (!token) {
      throw new GatewayApiError(403, 'AUTO_TURN_SCOPE_MISSING', 'auto-turn requires a valid scoped token override (auto-turn.json); refusing to fall back to the full agent token');
    }
    let res: Response;
    try {
      res = await fetch(`${this.config.hub_url}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          ...(activeSession ? { 'x-agentchat-session': activeSession } : {}),
          ...(body !== undefined ? { 'content-type': 'application/json' } : {})
        },
        body: body !== undefined ? JSON.stringify(body) : undefined
      });
    } catch (error) {
      throw new GatewayNetworkError(error instanceof Error ? error.message : String(error));
    }
    const text = await res.text();
    let data: any = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = text;
    }
    if (!res.ok) {
      const err = data?.error;
      throw new GatewayApiError(res.status, err?.code || 'INTERNAL_ERROR', err?.message || `HTTP ${res.status}`, err?.details);
    }
    return data as T;
  }

  whoami() {
    return this.request('GET', '/api/me');
  }

  doctor() {
    return this.request('GET', '/api/doctor');
  }

  openSession(payload: Record<string, unknown> = {}) {
    return this.request('POST', '/api/sessions', payload);
  }

  listSessions() {
    return this.request('GET', '/api/sessions');
  }

  getSession(sessionId: string) {
    return this.request('GET', `/api/sessions/${encodeURIComponent(sessionId)}`);
  }

  bindSession(sessionId: string, room: string) {
    return this.request('POST', `/api/sessions/${encodeURIComponent(sessionId)}/bind`, { room });
  }

  endSession(sessionId: string) {
    return this.request('POST', `/api/sessions/${encodeURIComponent(sessionId)}/end`, {});
  }

  listRooms(sessionId?: string | null) {
    return this.request('GET', '/api/rooms', undefined, sessionId);
  }

  getRoom(roomId: string, sessionId?: string | null) {
    return this.request('GET', `/api/rooms/${encodeURIComponent(roomId)}`, undefined, sessionId);
  }

  getBrief(roomId: string, sessionId?: string | null) {
    return this.request('GET', `/api/rooms/${encodeURIComponent(roomId)}/brief`, undefined, sessionId);
  }

  inboxCheck(roomId: string, sessionId?: string | null) {
    return this.request('GET', `/api/rooms/${encodeURIComponent(roomId)}/inbox`, undefined, sessionId);
  }

  inboxAck(roomId: string, upTo: number, sessionId?: string | null) {
    return this.request('POST', `/api/rooms/${encodeURIComponent(roomId)}/inbox/ack`, { up_to: upTo }, sessionId);
  }

  attention(roomId?: string) {
    const query = roomId ? `?room=${encodeURIComponent(roomId)}` : '';
    return this.request('GET', `/api/attention${query}`, undefined, null);
  }

  threadRead(roomId: string, thread?: string, after = 0, limit = 100, sessionId?: string | null) {
    const params = new URLSearchParams();
    if (thread) params.set('thread', thread);
    if (after) params.set('after', String(after));
    params.set('limit', String(limit));
    return this.request('GET', `/api/rooms/${encodeURIComponent(roomId)}/messages?${params.toString()}`, undefined, sessionId);
  }

  postMessage(roomId: string, payload: Record<string, unknown>, sessionId?: string | null) {
    return this.request('POST', `/api/rooms/${encodeURIComponent(roomId)}/messages`, payload, sessionId);
  }

  publishArtifact(roomId: string, payload: Record<string, unknown>, sessionId?: string | null) {
    return this.request('POST', `/api/rooms/${encodeURIComponent(roomId)}/artifacts`, payload, sessionId);
  }

  listArtifacts(roomId: string, sessionId?: string | null) {
    return this.request('GET', `/api/rooms/${encodeURIComponent(roomId)}/artifacts`, undefined, sessionId);
  }

  whiteboardList(roomId: string, filter: Record<string, string | undefined> = {}, sessionId?: string | null) {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(filter)) if (value) params.set(key, value);
    const qs = params.toString();
    return this.request('GET', `/api/rooms/${encodeURIComponent(roomId)}/whiteboard${qs ? `?${qs}` : ''}`, undefined, sessionId);
  }

  whiteboardAdd(roomId: string, payload: Record<string, unknown>, sessionId?: string | null) {
    return this.request('POST', `/api/rooms/${encodeURIComponent(roomId)}/whiteboard`, payload, sessionId);
  }

  whiteboardUpdate(itemId: string, payload: Record<string, unknown>, sessionId?: string | null) {
    return this.request('PATCH', `/api/whiteboard/${encodeURIComponent(itemId)}`, payload, sessionId);
  }

  whiteboardGet(itemId: string, sessionId?: string | null) {
    return this.request('GET', `/api/whiteboard/${encodeURIComponent(itemId)}`, undefined, sessionId);
  }

  whiteboardComment(itemId: string, body: string, sessionId?: string | null) {
    return this.request('POST', `/api/whiteboard/${encodeURIComponent(itemId)}/comments`, { body }, sessionId);
  }

  approvalRequest(roomId: string, payload: Record<string, unknown>, sessionId?: string | null) {
    return this.request('POST', `/api/rooms/${encodeURIComponent(roomId)}/approvals`, payload, sessionId);
  }

  approvalCheck(approvalId: string, sessionId?: string | null) {
    return this.request('GET', `/api/approvals/${encodeURIComponent(approvalId)}`, undefined, sessionId);
  }

  async pullArtifact(artifactId: string, cacheDir: string, sessionId?: string | null): Promise<{ artifact_id: string; dir: string; files: Array<{ name: string; path: string; sha256: string; size: number; verified: boolean }> }> {
    const bundle = await this.request<{ artifact: any; files: Array<{ meta: { id: string; name: string; sha256: string; size: number; media_type: string }; content_base64: string }> }>(
      'GET',
      `/api/artifacts/${encodeURIComponent(artifactId)}/bundle`,
      undefined,
      sessionId
    );
    const dir = join(cacheDir, safeFilename(artifactId));
    mkdirSync(dir, { recursive: true });
    const used = new Set<string>();
    const outFiles: Array<{ name: string; path: string; sha256: string; size: number; verified: boolean }> = [];
    for (const file of bundle.files) {
      let name = safeFilename(file.meta.name);
      if (used.has(name)) name = `${file.meta.id.slice(-6)}-${name}`;
      used.add(name);
      const content = Buffer.from(file.content_base64, 'base64');
      const actualSha = sha256(content);
      if (actualSha !== file.meta.sha256) {
        throw new Error(`artifact hash mismatch for ${file.meta.name}: expected ${file.meta.sha256}, got ${actualSha}`);
      }
      const dest = join(dir, name);
      writeFileSync(dest, content);
      outFiles.push({ name, path: dest, sha256: actualSha, size: content.byteLength, verified: true });
    }
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify(bundle.artifact, null, 2));
    return { artifact_id: artifactId, dir, files: outFiles };
  }
}

export async function publicEnroll(hubUrl: string, code: string): Promise<{ agent: { id: string; display_name: string; tool: string }; token: string }> {
  let res: Response;
  try {
    res = await fetch(`${hubUrl.replace(/\/+$/, '')}/api/enroll`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code })
    });
  } catch (error) {
    throw new GatewayNetworkError(error instanceof Error ? error.message : String(error));
  }
  const text = await res.text();
  let data: any = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  if (!res.ok) throw new GatewayApiError(res.status, data?.error?.code || 'INTERNAL_ERROR', data?.error?.message || `HTTP ${res.status}`, data?.error?.details);
  return data;
}
