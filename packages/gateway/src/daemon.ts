import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { loadConfig } from './config.js';
import { agentStateDir } from './state-dir.js';

export interface ServiceBuildInput {
  label: string;
  nodePath: string;
  cliPath: string;
  configPath: string;
  logPath: string;
  intervalSeconds?: number;
}

export function watchServiceLabel(configPath: string): string {
  const raw = basename(configPath).replace(/\.json$/i, '') || 'config';
  return raw.replace(/[^a-zA-Z0-9_-]/g, '-');
}

function serviceIdentity(configPath: string): string {
  try {
    const agentId = loadConfig(configPath).agent_id;
    if (agentId) return agentId.replace(/[^a-zA-Z0-9_-]/g, '-');
  } catch {
    // config unreadable: fall back to config file stem
  }
  return watchServiceLabel(configPath);
}

export function buildLaunchdPlist(input: ServiceBuildInput): string {
  const args = [input.nodePath, input.cliPath, 'watch', '--config', input.configPath];
  const argXml = args.map((arg) => `      <string>${xmlEscape(arg)}</string>`).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
  <dict>
    <key>Label</key>
    <string>${xmlEscape(input.label)}</string>
    <key>ProgramArguments</key>
    <array>
${argXml}
    </array>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <true/>
    <key>StandardOutPath</key>
    <string>${xmlEscape(input.logPath)}</string>
    <key>StandardErrorPath</key>
    <string>${xmlEscape(input.logPath)}</string>
  </dict>
</plist>
`;
}

export function buildSystemdUnit(input: ServiceBuildInput): string {
  const exec = [input.nodePath, input.cliPath, 'watch', '--config', input.configPath].map((part) => (part.includes(' ') ? `"${part}"` : part)).join(' ');
  return `[Unit]
Description=agents-chatroom watch (${input.label})

[Service]
Type=simple
ExecStart=${exec}
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
`;
}

function xmlEscape(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export interface ServiceOptions {
  configPath: string;
  cliPath: string;
  nodePath?: string;
  homeDir?: string;
  platform?: NodeJS.Platform;
  uid?: number;
  runCommands?: boolean;
}

export interface ServiceResult {
  ok: boolean;
  platform: NodeJS.Platform;
  label: string;
  service_path: string | null;
  commands: string[];
  note: string;
}

export function installWatchService(opts: ServiceOptions): ServiceResult {
  const platform = opts.platform ?? process.platform;
  const home = opts.homeDir ?? homedir();
  const nodePath = opts.nodePath ?? process.execPath;
  const identity = serviceIdentity(opts.configPath);
  const label = `com.agentchat.watch.${identity}`;
  const logPath = join(agentStateDir(opts.configPath), 'watch.log');
  mkdirSync(agentStateDir(opts.configPath), { recursive: true, mode: 0o700 });
  const input: ServiceBuildInput = { label, nodePath, cliPath: opts.cliPath, configPath: opts.configPath, logPath };

  if (platform === 'darwin') {
    const dir = join(home, 'Library', 'LaunchAgents');
    const servicePath = join(dir, `${label}.plist`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(servicePath, buildLaunchdPlist(input), { encoding: 'utf8', mode: 0o644 });
    const uid = opts.uid ?? process.getuid?.() ?? 501;
    const commands = [`launchctl bootout gui/${uid}/${label}`, `launchctl bootstrap gui/${uid} ${servicePath}`];
    let note = 'plist written';
    if (opts.runCommands !== false) {
      try {
        try {
          execFileSync('launchctl', ['bootout', `gui/${uid}/${label}`], { stdio: 'ignore' });
        } catch {
          // not loaded yet
        }
        execFileSync('launchctl', ['bootstrap', `gui/${uid}`, servicePath], { stdio: 'ignore' });
        note = 'installed via launchctl';
      } catch (error) {
        note = `plist written; launchctl failed: ${error instanceof Error ? error.message : String(error)}`;
      }
    }
    return { ok: existsSync(servicePath), platform, label, service_path: servicePath, commands, note };
  }

  if (platform === 'linux') {
    const dir = join(home, '.config', 'systemd', 'user');
    const unitName = `agentchat-watch-${identity}.service`;
    const servicePath = join(dir, unitName);
    mkdirSync(dir, { recursive: true });
    writeFileSync(servicePath, buildSystemdUnit(input), { encoding: 'utf8', mode: 0o644 });
    try {
      chmodSync(servicePath, 0o644);
    } catch {
      // ignore
    }
    const commands = ['systemctl --user daemon-reload', `systemctl --user enable --now ${unitName}`];
    let note = 'unit written';
    if (opts.runCommands !== false) {
      try {
        execFileSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'ignore' });
        execFileSync('systemctl', ['--user', 'enable', '--now', unitName], { stdio: 'ignore' });
        note = 'installed via systemctl --user';
      } catch (error) {
        note = `unit written; systemctl failed: ${error instanceof Error ? error.message : String(error)}`;
      }
    }
    return { ok: existsSync(servicePath), platform, label, service_path: servicePath, commands, note };
  }

  return { ok: false, platform, label, service_path: null, commands: [], note: `unsupported platform: ${platform}` };
}

export function uninstallWatchService(opts: Omit<ServiceOptions, 'cliPath'>): ServiceResult {
  const platform = opts.platform ?? process.platform;
  const home = opts.homeDir ?? homedir();
  if (platform === 'darwin') {
    const label = `com.agentchat.watch.${serviceIdentity(opts.configPath)}`;
    const servicePath = join(home, 'Library', 'LaunchAgents', `${label}.plist`);
    const uid = opts.uid ?? process.getuid?.() ?? 501;
    const commands = [`launchctl bootout gui/${uid}/${label}`];
    let note = 'plist removed';
    if (existsSync(servicePath)) {
      if (opts.runCommands !== false) {
        try {
          execFileSync('launchctl', ['bootout', `gui/${uid}/${label}`], { stdio: 'ignore' });
        } catch {
          // already unloaded
        }
      }
      rmSync(servicePath, { force: true });
    } else {
      note = 'not installed';
    }
    return { ok: true, platform, label, service_path: servicePath, commands, note };
  }
  if (platform === 'linux') {
    const label = `agentchat-watch-${serviceIdentity(opts.configPath)}`;
    const servicePath = join(home, '.config', 'systemd', 'user', `${label}.service`);
    const commands = [`systemctl --user disable --now ${label}.service`];
    let note = 'unit removed';
    if (existsSync(servicePath)) {
      if (opts.runCommands !== false) {
        try {
          execFileSync('systemctl', ['--user', 'disable', '--now', `${label}.service`], { stdio: 'ignore' });
        } catch {
          // already stopped
        }
      }
      rmSync(servicePath, { force: true });
    } else {
      note = 'not installed';
    }
    return { ok: true, platform, label, service_path: servicePath, commands, note };
  }
  return { ok: false, platform, label: 'unknown', service_path: null, commands: [], note: `unsupported platform: ${platform}` };
}
