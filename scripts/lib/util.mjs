import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, spawnSync } from 'node:child_process';

export function nowIso() {
  return new Date().toISOString();
}

export function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

export function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''));
  } catch {
    return fallback;
  }
}

export function writeJson(file, value) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, file);
}

export function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8').replace(/^﻿/, '');
  } catch {
    return null;
  }
}

export function writeText(file, text) {
  ensureDir(path.dirname(file));
  fs.writeFileSync(file, text, 'utf8');
}

export function fileSize(file) {
  try {
    return fs.statSync(file).size;
  } catch {
    return -1;
  }
}

export function existsNonEmpty(file, minBytes = 1) {
  return fileSize(file) >= minBytes;
}

export function slugify(value, fallback = 'task') {
  const s = String(value || '')
    .toLowerCase()
    .replace(/[^\p{Letter}\p{Number}]+/gu, '-')
    .replace(/^-+|-+$/g, '');
  return s || fallback;
}

export function runStamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

export function shortId() {
  return Math.random().toString(36).slice(2, 10);
}

export function resolveExecutable(name) {
  if (!name) return null;
  if (path.isAbsolute(name) || name.includes('/') || name.includes('\\')) {
    return fs.existsSync(name) ? name : null;
  }
  const finder = process.platform === 'win32' ? 'where.exe' : 'which';
  const res = spawnSync(finder, [name], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 10000,
  });
  if (res.status === 0 && res.stdout) {
    const lines = res.stdout
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    const exe = lines.find((p) => /\.exe$/i.test(p));
    const cmd = lines.find((p) => /\.cmd$/i.test(p));
    if (exe || cmd) return exe || cmd;
    return lines[0];
  }
  const npmDir = process.env.APPDATA ? path.join(process.env.APPDATA, 'npm') : '';
  const fallbacks = {
    claude: [path.join(npmDir, 'claude.cmd')],
    codex: [path.join(npmDir, 'codex.cmd')],
    gemini: [path.join(npmDir, 'gemini.cmd')],
    agy: [path.join(os.homedir(), '.gemini', 'bin', 'agy.exe')],
    node: [process.execPath],
  };
  for (const candidate of fallbacks[name] || []) {
    if (candidate && fs.existsSync(candidate)) return candidate;
  }
  return null;
}

export function quoteCmdArg(value) {
  const s = String(value);
  if (s === '') return '""';
  if (!/[\s"&|<>^()%!]/.test(s)) return s;
  return `"${s.replace(/"/g, '""')}"`;
}

export function buildSpawnSpec(command, args = []) {
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(command)) {
    const line = [command, ...args].map(quoteCmdArg).join(' ');
    return { file: line, args: [], shell: true };
  }
  return { file: command, args, shell: false };
}

export function runCommand(command, args = [], options = {}) {
  const spec = buildSpawnSpec(command, args);
  const res = spawnSync(spec.file, spec.args, {
    cwd: options.cwd,
    timeout: options.timeout ?? 30000,
    encoding: 'utf8',
    windowsHide: true,
    shell: spec.shell,
    env: { ...process.env, ...(options.env || {}) },
  });
  return {
    status: res.status,
    stdout: res.stdout || '',
    stderr: res.stderr || '',
    error: res.error ? String(res.error.message || res.error) : null,
  };
}

export function spawnDetachedNode(scriptPath, args, options = {}) {
  const logFile = options.logFile;
  const fd = logFile ? fs.openSync(logFile, 'a') : 'ignore';
  const child = spawn(process.execPath, [scriptPath, ...args], {
    cwd: options.cwd,
    env: { ...process.env, ...(options.env || {}) },
    detached: true,
    windowsHide: true,
    stdio: ['ignore', fd, fd],
  });
  child.unref();
  if (typeof fd === 'number') {
    try {
      fs.closeSync(fd);
    } catch {
      // The child has its own duplicate of the descriptor.
    }
  }
  return child.pid;
}

export function isProcessAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error && error.code === 'EPERM';
  }
}

export function killProcessTree(pid) {
  if (!pid) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {
      windowsHide: true,
      encoding: 'utf8',
      timeout: 15000,
    });
    return;
  }
  try {
    process.kill(-pid, 'SIGTERM');
  } catch {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      // Already gone.
    }
  }
  const timer = setTimeout(() => {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Already gone.
      }
    }
  }, 5000);
  timer.unref();
}

export function gitTopLevel(cwd) {
  const res = runCommand('git', ['-C', cwd, 'rev-parse', '--show-toplevel'], { timeout: 10000 });
  return res.status === 0 ? res.stdout.trim() : null;
}

export function addOrchestratorToGitExclude(workdir) {
  const top = gitTopLevel(workdir);
  if (!top) return false;
  const res = runCommand('git', ['-C', workdir, 'rev-parse', '--git-path', 'info/exclude'], {
    timeout: 10000,
  });
  if (res.status !== 0) return false;
  const rel = res.stdout.trim();
  const excludeFile = path.isAbsolute(rel) ? rel : path.join(workdir, rel);
  ensureDir(path.dirname(excludeFile));
  const current = readText(excludeFile) || '';
  if (/^\.orchestrator\/?$/m.test(current)) return true;
  const prefix = current.endsWith('\n') || current === '' ? '' : '\n';
  fs.appendFileSync(excludeFile, `${prefix}.orchestrator/\n`, 'utf8');
  return true;
}

export function tailFile(file, lines = 40) {
  const text = readText(file);
  if (!text) return '';
  const all = text.split(/\r?\n/);
  return all.slice(Math.max(0, all.length - lines)).join('\n');
}

export function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--') {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (!arg.startsWith('--')) {
      positional.push(arg);
      continue;
    }
    const eq = arg.indexOf('=');
    let key;
    let value;
    if (eq >= 0) {
      key = arg.slice(2, eq);
      value = arg.slice(eq + 1);
    } else {
      key = arg.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        value = next;
        i += 1;
      } else {
        value = true;
      }
    }
    if (Object.prototype.hasOwnProperty.call(flags, key)) {
      const old = flags[key];
      flags[key] = Array.isArray(old) ? [...old, value] : [old, value];
    } else {
      flags[key] = value;
    }
  }
  return { positional, flags };
}

export function parseMinutes(value, fallback) {
  if (value === undefined || value === null || value === true || value === '') return fallback;
  const s = String(value).trim().toLowerCase();
  if (/^\d+$/.test(s)) return Number(s);
  const m = s.match(/^(\d+(?:\.\d+)?)\s*(m|min|minutes?)$/);
  if (m) return Number(m[1]);
  const h = s.match(/^(\d+(?:\.\d+)?)\s*(h|hr|hours?)$/);
  if (h) return Number(h[1]) * 60;
  return fallback;
}

export function toBool(value) {
  if (value === true || value === undefined || value === null) return Boolean(value);
  return /^(1|true|yes|on)$/i.test(String(value));
}

export function toList(value) {
  if (!value) return [];
  if (Array.isArray(value)) return value.flatMap((v) => String(v).split(/[\s,]+/)).filter(Boolean);
  return String(value)
    .split(/[\s,]+/)
    .filter(Boolean);
}
