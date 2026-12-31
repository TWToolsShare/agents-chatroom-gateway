#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { GatewayApiError, GatewayClient, GatewayNetworkError, publicEnroll } from './client.js';
import { defaultCacheDir, loadConfig, resolveConfigPath, saveConfig, updateConfig } from './config.js';
import { buildArtifactPayload, charterText, flushOutbox, mcpSnippet, printConfigRedacted, sendMessageWithOutbox } from './gateway.js';
import { appendOutboxAudit, listOutbox, removeOutboxEntry } from './outbox.js';

interface Parsed {
  cmd: string;
  positional: string[];
  flags: Record<string, string>;
  configPath?: string;
}

function parse(argv: string[]): Parsed {
  let configPath: string | undefined;
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--config') {
      configPath = argv[++i];
    } else if (arg.startsWith('--config=')) {
      configPath = arg.slice('--config='.length);
    } else {
      rest.push(arg);
    }
  }
  const cmd = rest[0] ?? 'help';
  const positional: string[] = [];
  const flags: Record<string, string> = {};
  for (let i = 1; i < rest.length; i++) {
    const token = rest[i]!;
    if (token.startsWith('--')) {
      const eq = token.indexOf('=');
      if (eq > 0) {
        flags[token.slice(2, eq)] = token.slice(eq + 1);
      } else {
        const key = token.slice(2);
        const next = rest[i + 1];
        if (next !== undefined && !next.startsWith('--')) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = 'true';
        }
      }
    } else {
      positional.push(token);
    }
  }
  return { cmd, positional, flags, configPath };
}

function splitList(value: string | undefined): string[] {
  if (!value) return [];
  return value
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function printJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function usage(): string {
  return `agentchat — agents-chatroom gateway CLI

用法：
  agentchat init --hub <url> --code <一次性注册码> --tool codex|trae|claude|other [--session-mode process|explicit] [--config <path>]
  agentchat doctor [--config <path>]
  agentchat config set --hub <url> | config show
  agentchat charter
  agentchat session open [--room <room>] [--label <text>]
  agentchat session bind <session-id> --room <room>
  agentchat session end <session-id>
  agentchat session list
  agentchat rooms
  agentchat brief <room>
  agentchat inbox <room>
  agentchat ack <room> --up-to <seq>
  agentchat read <room> [--thread <id>] [--after <seq>] [--limit <n>]
  agentchat send <room> --intent <fyi|ask|answer|propose|review|handoff|escalate|decision> --body <text>
          [--to a,b] [--thread <id>] [--in-reply-to <id>] [--closes a,b] [--artifacts a,b] [--idempotency-key <key>]
  agentchat publish <room> --summary <text> --files a.md,b.md [--kind contract] [--supersedes <artifact>]
  agentchat pull <artifact-id>
  agentchat wb list <room> [--kind note|todo|question] [--status open|done|dropped] [--assignee <id>]
  agentchat wb add <room> --kind note|todo|question --text <text> [--assignee <id>] [--refs a,b]
  agentchat wb update <item-id> --expected-version <n> [--text <text>] [--status open|done|dropped] [--assignee <id>] [--refs a,b]
  agentchat approval-request <room> --action <text> --target <system> --summary <text> --risk <text> --digest <sha256:...>
  agentchat approve-status <approval-id>
  agentchat outbox list | outbox replay | outbox drop <id> | outbox daemon [--interval-ms <n>]

房间命令需要 Session：传 --session <id> 或设置 AGENTCHAT_SESSION_ID。
默认配置：~/.agentchat/config.json（或 --config / AGENTCHAT_CONFIG）。
`;
}

function clientFor(parsed: Parsed): { client: GatewayClient; configPath: string } {
  const configPath = resolveConfigPath(parsed.configPath);
  const config = loadConfig(parsed.configPath);
  const sessionId = parsed.flags.session || process.env.AGENTCHAT_SESSION_ID || undefined;
  return { client: new GatewayClient(config, sessionId), configPath };
}

function mcpEntryPath(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  for (const name of ['mcp.js', 'agentchat-mcp.mjs']) {
    const candidate = join(here, name);
    if (existsSync(candidate)) return candidate;
  }
  return join(here, 'mcp.js');
}

async function main(): Promise<void> {
  const parsed = parse(process.argv.slice(2));
  const { cmd, positional, flags, configPath } = parsed;
  if (cmd === 'help' || cmd === '--help' || cmd === '-h') {
    process.stdout.write(usage());
    return;
  }
  if (cmd === 'charter') {
    process.stdout.write(`${charterText()}\n`);
    return;
  }
  if (cmd === 'init') {
    const hub = flags.hub;
    const code = flags.code;
    const tool = (flags.tool || 'other').toLowerCase();
    if (!hub || !code) throw new Error('init requires --hub <url> and --code <enroll-code>');
    const sessionMode = flags['session-mode'] || (tool === 'codex' ? 'process' : 'explicit');
    if (sessionMode !== 'process' && sessionMode !== 'explicit') throw new Error('--session-mode must be process or explicit');
    const result = await publicEnroll(hub, code);
    const saved = saveConfig({ hub_url: hub.replace(/\/+$/, ''), agent_id: result.agent.id, token: result.token, tool, session_mode: sessionMode }, configPath);
    process.stdout.write(`已接入：${result.agent.id}（${result.agent.display_name}/${result.agent.tool}）\n配置已保存：${saved}（权限 0600）\n\n`);
    process.stdout.write(`会话模式：${sessionMode}\n`);
    process.stdout.write(`把下面配置片段加入你的工具（${tool}）：\n\n${mcpSnippet(tool, mcpEntryPath(), saved)}\n`);
    process.stdout.write(`协调公约片段（加入工具的规则文件，如 AGENTS.md / CLAUDE.md / Trae Rules）：\n\n${charterText()}\n`);
    process.stdout.write(`下一步：运行 agentchat doctor${parsed.configPath ? ` --config ${parsed.configPath}` : ''}\n`);
    return;
  }
  if (cmd === 'config') {
    const sub = positional[0] ?? 'show';
    if (sub === 'show') {
      printJson(printConfigRedacted(loadConfig(configPath)));
      return;
    }
    if (sub === 'set') {
      if (!flags.hub) throw new Error('config set requires --hub <url>');
      const next = updateConfig(configPath, { hub_url: flags.hub.replace(/\/+$/, '') });
      printJson(printConfigRedacted(next));
      return;
    }
    throw new Error(`unknown config subcommand: ${sub}`);
  }
  if (cmd === 'doctor') {
    const config = loadConfig(configPath);
    const client = new GatewayClient(config);
    const doctor = await client.doctor();
    if (!doctor.ok) throw new Error('hub doctor returned not ok');
    if (doctor.principal.id !== config.agent_id) throw new Error(`identity mismatch: config=${config.agent_id}, hub=${doctor.principal.id}`);
    const skewMs = Math.abs(Date.parse(doctor.server_time) - Date.now());
    printJson({
      ok: true,
      hub_url: config.hub_url,
      agent_id: config.agent_id,
      principal: doctor.principal,
      session_mode: config.session_mode,
      rooms: doctor.rooms,
      clock_skew_ms: skewMs,
      checks: ['hub_reachable', 'token_valid', 'identity_match', 'rooms_loaded']
    });
    return;
  }
  if (cmd === 'session') {
    const sub = positional[0] ?? 'list';
    const { client } = clientFor(parsed);
    if (sub === 'list') {
      printJson(await client.listSessions());
      return;
    }
    if (sub === 'open') {
      const payload: Record<string, unknown> = {};
      if (flags.room) payload.room = flags.room;
      if (flags.label) payload.label = flags.label;
      if (flags.client) payload.client = flags.client;
      printJson(await client.openSession(payload));
      return;
    }
    if (sub === 'bind') {
      const sessionId = positional[1];
      if (!sessionId || !flags.room) throw new Error('session bind requires <session-id> --room <room>');
      printJson(await client.bindSession(sessionId, flags.room));
      return;
    }
    if (sub === 'end') {
      const sessionId = positional[1];
      if (!sessionId) throw new Error('session end requires <session-id>');
      printJson(await client.endSession(sessionId));
      return;
    }
    throw new Error(`unknown session subcommand: ${sub}`);
  }
  if (cmd === 'outbox') {
    const sub = positional[0] ?? 'list';
    if (sub === 'list') {
      printJson({ items: listOutbox(resolveConfigPath(configPath)).map((entry) => ({ ...entry, payload: entry.payload, file: entry.file })) });
      return;
    }
    if (sub === 'drop') {
      const id = positional[1];
      if (!id) throw new Error('outbox drop requires <id>');
      const cfgPath = resolveConfigPath(configPath);
      const ok = removeOutboxEntry({ id }, cfgPath);
      if (ok) appendOutboxAudit(cfgPath, 'outbox_drop', id);
      printJson({ ok });
      return;
    }
    if (sub === 'replay') {
      const { client } = clientFor(parsed);
      const result = await flushOutbox(client, resolveConfigPath(configPath));
      printJson(result);
      return;
    }
    if (sub === 'daemon') {
      const { client } = clientFor(parsed);
      const cfgPath = resolveConfigPath(configPath);
      const intervalMs = Math.max(100, Number(flags['interval-ms'] || process.env.AGENTCHAT_OUTBOX_INTERVAL_MS || 15000));
      process.stdout.write(`${JSON.stringify({ daemon: 'outbox', interval_ms: intervalMs, config: cfgPath })}\n`);
      let running = true;
      const tick = async () => {
        if (!running) return;
        try {
          const result = await flushOutbox(client, cfgPath);
          if (result.sent > 0 || result.errors.length > 0) {
            process.stdout.write(`${JSON.stringify({ at: new Date().toISOString(), ...result })}\n`);
          }
        } catch (error) {
          process.stderr.write(`outbox daemon tick error: ${error instanceof Error ? error.message : String(error)}\n`);
        }
      };
      await tick();
      const timer = setInterval(() => {
        void tick();
      }, intervalMs);
      const stop = () => {
        running = false;
        clearInterval(timer);
        process.exit(0);
      };
      process.on('SIGINT', stop);
      process.on('SIGTERM', stop);
      return;
    }
    throw new Error(`unknown outbox subcommand: ${sub}`);
  }
  const { client } = clientFor(parsed);
  const resolvedConfigPath = resolveConfigPath(configPath);
  // best-effort outbox flush before normal operations
  try {
    await flushOutbox(client, resolvedConfigPath);
  } catch {
    // ignore
  }
  if (cmd === 'rooms') {
    printJson(await client.listRooms());
    return;
  }
  if (cmd === 'brief') {
    const room = positional[0];
    if (!room) throw new Error('brief requires <room>');
    printJson(await client.getBrief(room));
    return;
  }
  if (cmd === 'inbox') {
    const room = positional[0];
    if (!room) throw new Error('inbox requires <room>');
    printJson(await client.inboxCheck(room));
    return;
  }
  if (cmd === 'ack') {
    const room = positional[0];
    if (!room || !flags['up-to']) throw new Error('ack requires <room> --up-to <seq>');
    printJson(await client.inboxAck(room, Number(flags['up-to'])));
    return;
  }
  if (cmd === 'read') {
    const room = positional[0];
    if (!room) throw new Error('read requires <room>');
    printJson(await client.threadRead(room, flags.thread, Number(flags.after) || 0, Number(flags.limit) || 100));
    return;
  }
  if (cmd === 'send') {
    const room = positional[0];
    if (!room) throw new Error('send requires <room>');
    const intent = flags.intent;
    const body = flags.body;
    if (!intent || !body) throw new Error('send requires --intent and --body');
    const payload: Record<string, unknown> = { intent, body };
    const to = splitList(flags.to);
    if (to.length) payload.to = to;
    if (flags.thread) payload.thread = flags.thread;
    if (flags['in-reply-to']) payload.in_reply_to = flags['in-reply-to'];
    const closes = splitList(flags.closes);
    if (closes.length) payload.closes = closes;
    const artifacts = splitList(flags.artifacts);
    if (artifacts.length) payload.artifacts = artifacts;
    if (flags['idempotency-key']) payload.idempotency_key = flags['idempotency-key'];
    printJson(await sendMessageWithOutbox(client, resolvedConfigPath, room, payload));
    return;
  }
  if (cmd === 'publish') {
    const room = positional[0];
    if (!room) throw new Error('publish requires <room>');
    const summary = flags.summary;
    const files = splitList(flags.files);
    if (!summary || !files.length) throw new Error('publish requires --summary and --files');
    const payload = buildArtifactPayload({ kind: flags.kind || 'other', summary, supersedes: flags.supersedes, files });
    printJson(await client.publishArtifact(room, payload));
    return;
  }
  if (cmd === 'pull') {
    const artifactId = positional[0];
    if (!artifactId) throw new Error('pull requires <artifact-id>');
    printJson(await client.pullArtifact(artifactId, defaultCacheDir(resolvedConfigPath)));
    return;
  }
  if (cmd === 'wb') {
    const sub = positional[0];
    if (sub === 'list') {
      const room = positional[1];
      if (!room) throw new Error('wb list requires <room>');
      printJson(await client.whiteboardList(room, { kind: flags.kind, status: flags.status, assignee: flags.assignee }));
      return;
    }
    if (sub === 'add') {
      const room = positional[1];
      if (!room || !flags.kind || !flags.text) throw new Error('wb add requires <room> --kind and --text');
      const payload: Record<string, unknown> = { kind: flags.kind, text: flags.text };
      if (flags.assignee) payload.assignee = flags.assignee;
      const refs = splitList(flags.refs);
      if (refs.length) payload.refs = refs;
      printJson(await client.whiteboardAdd(room, payload));
      return;
    }
    if (sub === 'update') {
      const itemId = positional[1];
      if (!itemId || !flags['expected-version']) throw new Error('wb update requires <item-id> --expected-version');
      const payload: Record<string, unknown> = { expected_version: Number(flags['expected-version']) };
      if (flags.text !== undefined) payload.text = flags.text;
      if (flags.status !== undefined) payload.status = flags.status;
      if (flags.assignee !== undefined) payload.assignee = flags.assignee === '' ? null : flags.assignee;
      if (flags.refs !== undefined) payload.refs = splitList(flags.refs);
      printJson(await client.whiteboardUpdate(itemId, payload));
      return;
    }
    throw new Error(`unknown wb subcommand: ${sub ?? '(missing)'}`);
  }
  if (cmd === 'approval-request') {
    const room = positional[0];
    if (!room) throw new Error('approval-request requires <room>');
    for (const key of ['action', 'target', 'summary', 'risk', 'digest']) {
      if (!flags[key]) throw new Error(`approval-request requires --${key}`);
    }
    const payload: Record<string, unknown> = {
      action: flags.action,
      target_system: flags.target,
      summary: flags.summary,
      risk: flags.risk,
      digest: flags.digest
    };
    if (flags['expires-in']) payload.expires_in_seconds = Number(flags['expires-in']);
    printJson(await client.approvalRequest(room, payload));
    return;
  }
  if (cmd === 'approve-status') {
    const id = positional[0];
    if (!id) throw new Error('approve-status requires <approval-id>');
    printJson(await client.approvalCheck(id));
    return;
  }
  throw new Error(`unknown command: ${cmd}\n\n${usage()}`);
}

main().catch((error) => {
  if (error instanceof GatewayApiError) {
    process.stderr.write(`ERROR ${error.code}: ${error.message}${error.details ? `\n${JSON.stringify(error.details)}` : ''}\n`);
  } else if (error instanceof GatewayNetworkError) {
    process.stderr.write(`NETWORK ERROR: ${error.message}\n`);
  } else {
    process.stderr.write(`ERROR: ${error instanceof Error ? error.message : String(error)}\n`);
  }
  process.exitCode = 1;
});
