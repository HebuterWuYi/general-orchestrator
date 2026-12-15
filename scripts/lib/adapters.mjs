import path from 'node:path';
import os from 'node:os';
import { resolveExecutable, toBool, toList } from './util.mjs';

export const HARNESSES = ['claude', 'codex', 'gemini', 'agy', 'custom', 'mock'];
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
export const SANDBOXES = ['read-only', 'workspace-write', 'danger-full-access'];

const HARNESS_ALIASES = {
  'claude-code': 'claude',
  claudecode: 'claude',
  'codex-cli': 'codex',
  'gemini-cli': 'gemini',
  antigravity: 'agy',
  antigravitycli: 'agy',
};

export function parseTimeoutMin(rawValue, label = 'role') {
  if (rawValue === undefined || rawValue === null || rawValue === '' || rawValue === false) {
    return null;
  }
  const lowered = String(rawValue).trim().toLowerCase();
  if (lowered === '' || lowered === '0' || lowered === 'none' || lowered === 'off' || lowered === 'unlimited' || lowered === 'null') {
    return null;
  }
  const num = Number(rawValue);
  if (!Number.isFinite(num) || num < 0) {
    throw new Error(`${label}: timeoutMin must be null/0 (no hard timeout) or a positive number (got "${rawValue}")`);
  }
  return num === 0 ? null : num;
}

export function normalizeRole(raw = {}, roleName) {
  const isImplementer = roleName === 'implementer';
  const harness = HARNESS_ALIASES[String(raw.harness || '').toLowerCase()] || String(raw.harness || '').toLowerCase();
  if (!HARNESSES.includes(harness)) {
    throw new Error(`role "${roleName}": unknown harness "${raw.harness}". Supported: ${HARNESSES.join(', ')}`);
  }
  const role = {
    harness,
    model: raw.model === undefined || raw.model === null ? '' : String(raw.model),
    effort: String(raw.effort || 'high').toLowerCase(),
    sandbox: raw.sandbox || (isImplementer ? 'workspace-write' : 'read-only'),
    fullAuto: isImplementer ? toBool(raw.fullAuto) : false,
    network: isImplementer ? toBool(raw.network) : false,
    timeoutMin: parseTimeoutMin(raw.timeoutMin, `role "${roleName}"`),
    extraArgs: toList(raw.extraArgs),
    mockBehavior: raw.mockBehavior || 'pass',
    maxBudgetUsd: raw.maxBudgetUsd === undefined ? null : Number(raw.maxBudgetUsd),
    command: raw.command || '',
    argsTemplate: Array.isArray(raw.argsTemplate) ? raw.argsTemplate.map(String) : [],
    promptDelivery: raw.promptDelivery || 'launcher',
    toolMode: raw.toolMode || '',
  };
  if (!EFFORTS.includes(role.effort)) {
    throw new Error(`role "${roleName}": effort must be one of ${EFFORTS.join(', ')} (got "${role.effort}")`);
  }
  if (!SANDBOXES.includes(role.sandbox)) {
    throw new Error(`role "${roleName}": sandbox must be one of ${SANDBOXES.join(', ')}`);
  }
  if (harness !== 'mock' && !role.model && (harness === 'claude' || harness === 'codex')) {
    throw new Error(`role "${roleName}": model is required for harness "${harness}"`);
  }
  if (harness === 'custom' && !role.command) {
    throw new Error(`role "${roleName}": custom harness requires "command"`);
  }
  if (!isImplementer) {
    role.sandbox = 'read-only';
    role.fullAuto = false;
    role.network = false;
    role.toolMode = '';
  }
  return role;
}

export function normalizeRoles(raw) {
  if (!raw || typeof raw !== 'object') throw new Error('roles must be an object with implementer and reviewer');
  const roles = {
    implementer: normalizeRole(raw.implementer || {}, 'implementer'),
    reviewer: normalizeRole(raw.reviewer || {}, 'reviewer'),
  };
  const warnings = [];
  if (
    roles.implementer.harness === roles.reviewer.harness &&
    roles.implementer.model === roles.reviewer.model
  ) {
    warnings.push(
      'implementer and reviewer use the same harness and model; review independence is reduced. Prefer a different harness/model for the reviewer.',
    );
  }
  for (const [name, role] of Object.entries(roles)) {
    if (role.harness === 'gemini') {
      warnings.push(`${name}: Gemini CLI 0.34.0 has no --effort flag; the effort level is passed as guidance in the prompt.`);
    }
    if (role.harness === 'agy' && role.model) {
      warnings.push(`${name}: Antigravity must be signed in (agy login) before this role can run.`);
    }
  }
  return { roles, warnings };
}

export function effortFor(harness, effort) {
  if (harness === 'codex') return effort === 'max' ? 'xhigh' : effort;
  if (harness === 'gemini') return null;
  return effort;
}

export function resolveHarnessCommand(harness, role = {}) {
  if (harness === 'mock') return 'mock';
  if (harness === 'custom') {
    const resolved = resolveExecutable(role.command);
    return resolved || role.command;
  }
  const resolved = resolveExecutable(harness === 'agy' ? 'agy' : harness);
  if (resolved) return resolved;
  const hints = {
    claude: 'Install Claude Code: npm install -g @anthropic-ai/claude-code',
    codex: 'Install Codex CLI: npm install -g @openai/codex',
    gemini: 'Install Gemini CLI: npm install -g @google/gemini-cli',
    agy: 'Install Antigravity CLI, or put agy.exe at ~/.gemini/bin/agy.exe',
  };
  throw new Error(`harness "${harness}" is not available on PATH. ${hints[harness] || ''}`.trim());
}

export function buildLauncher({ roleName, promptFile, workdir, round, effort, artifactPath, harness }) {
  const effortLine =
    harness === 'gemini'
      ? `Reasoning effort target: ${effort}. Gemini CLI has no native effort flag; treat this as guidance.`
      : `Reasoning effort: ${effort}.`;
  return [
    `You are the ${roleName} agent in a three-role orchestration (lead / implementer / reviewer).`,
    `Read and follow the complete instructions in this file: ${promptFile}.`,
    `Working directory: ${workdir}. Round: ${round}. ${effortLine}`,
    `Required output artifact: ${artifactPath}.`,
    'You are a worker, not the lead. Do not invoke the general-orchestrator skill,',
    'do not spawn other AI harnesses, and do not ask the user questions.',
    'Record assumptions or blockers in your artifact and finish the turn.',
  ].join(' ');
}

export function buildInvocation(role, ctx) {
  const { roleName, workdir, promptFile, round, artifactPath, outputFile } = ctx;
  const harness = role.harness;
  if (harness === 'mock') {
    return {
      harness,
      command: 'mock',
      commandName: 'mock',
      args: [],
      shell: false,
      cwd: workdir,
      stdinFile: null,
      launcher: null,
      promptDelivery: 'none',
      display: 'mock',
    };
  }
  const command = resolveHarnessCommand(harness, role);
  const launcher = buildLauncher({
    roleName,
    promptFile,
    workdir,
    round,
    effort: role.effort,
    artifactPath,
    harness,
  });
  const fullAuto = roleName === 'implementer' && role.fullAuto;
  let args = [];
  let stdinFile = null;

  if (harness === 'claude') {
    const shellTools = process.platform === 'win32' ? 'Bash,PowerShell' : 'Bash';
    args.push('-p');
    if (fullAuto) {
      args.push('--dangerously-skip-permissions');
    } else {
      args.push('--permission-mode', roleName === 'implementer' ? 'acceptEdits' : 'manual');
      args.push(
        '--allowed-tools',
        roleName === 'implementer'
          ? `Read,Write,Edit,${shellTools},Glob,Grep`
          : `Read,Glob,Grep,${shellTools}`,
      );
      if (roleName === 'reviewer') {
        args.push('--disallowed-tools', 'Write,Edit');
      }
      args.push('--permission-prompts', 'none');
    }
    args.push(
      '--model',
      role.model,
      '--effort',
      effortFor('claude', role.effort),
      '--output-format',
      'json',
      '--no-session-persistence',
    );
    if (role.maxBudgetUsd) args.push('--max-budget-usd', String(role.maxBudgetUsd));
    args.push(...role.extraArgs);
    stdinFile = promptFile;
  } else if (harness === 'codex') {
    args.push('exec', '--skip-git-repo-check', '--ephemeral', '-C', workdir, '-m', role.model);
    args.push('-c', `model_reasoning_effort=${effortFor('codex', role.effort)}`);
    args.push('--json', '-o', outputFile);
    if (roleName === 'reviewer') {
      args.push('-s', 'read-only');
    } else if (fullAuto) {
      args.push('--dangerously-bypass-approvals-and-sandbox');
    } else {
      args.push('-s', role.sandbox === 'danger-full-access' ? 'danger-full-access' : role.sandbox);
      if (role.network && role.sandbox === 'workspace-write') {
        args.push('-c', 'sandbox_workspace_write.network_access=true');
      }
    }
    args.push(...role.extraArgs);
    args.push('-');
    stdinFile = promptFile;
  } else if (harness === 'gemini') {
    if (role.model && role.model !== 'default') args.push('-m', role.model);
    const approval =
      roleName === 'reviewer'
        ? 'plan'
        : fullAuto
          ? role.toolMode || 'yolo'
          : role.toolMode || 'auto_edit';
    args.push('--approval-mode', approval, '-o', 'json', '--include-directories', workdir);
    args.push(...role.extraArgs);
    args.push('-p', launcher);
  } else if (harness === 'agy') {
    if (role.model && role.model !== 'default') args.push('--model', role.model);
    args.push('--effort', role.effort);
    const mode =
      roleName === 'reviewer'
        ? 'plan'
        : fullAuto
          ? role.toolMode || 'auto'
          : role.toolMode || 'accept-edits';
    args.push('--mode', mode, '--add-dir', workdir, '--output-format', 'json');
    if (fullAuto) args.push('--dangerously-skip-permissions');
    args.push(...role.extraArgs);
    args.push(`--print=${launcher}`);
  } else if (harness === 'custom') {
    const map = {
      model: role.model,
      effort: role.effort,
      cwd: workdir,
      prompt_file: promptFile,
      output_file: outputFile,
      artifact: artifactPath,
      role: roleName,
      round: String(round),
    };
    args = role.argsTemplate.map((arg) =>
      String(arg).replace(/\{(\w+)\}/g, (match, key) =>
        Object.prototype.hasOwnProperty.call(map, key) ? map[key] : match,
      ),
    );
    if (role.promptDelivery === 'stdin') {
      stdinFile = promptFile;
    } else if (!role.argsTemplate.some((arg) => String(arg).includes('{prompt_file}'))) {
      args.push(promptFile);
    }
  } else {
    throw new Error(`unsupported harness "${harness}"`);
  }

  return {
    harness,
    command,
    commandName: path.basename(command),
    args,
    shell: false,
    cwd: workdir,
    stdinFile,
    launcher,
    promptDelivery: stdinFile ? 'stdin' : 'launcher',
    display: [command, ...args].map((part) => (/[\s"]/.test(part) ? JSON.stringify(part) : part)).join(' '),
  };
}

export function roleEnv(roleName) {
  return {
    GENERAL_ORCHESTRATOR_ACTIVE: '1',
    GENERAL_ORCHESTRATOR_ROLE: roleName,
  };
}

export function agyFallbackCommand() {
  return path.join(os.homedir(), '.gemini', 'bin', 'agy.exe');
}
