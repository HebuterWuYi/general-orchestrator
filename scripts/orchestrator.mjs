#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

import {
  addOrchestratorToGitExclude,
  buildSpawnSpec,
  existsNonEmpty,
  ensureDir,
  isProcessAlive,
  killProcessTree,
  nowIso,
  parseArgs,
  readJson,
  readText,
  resolveExecutable,
  runCommand,
  runStamp,
  shortId,
  slugify,
  spawnDetachedNode,
  tailFile,
  toBool,
  writeJson,
  writeText,
} from './lib/util.mjs';
import {
  EFFORTS,
  buildInvocation,
  normalizeRoles,
  parseTimeoutMin,
  roleEnv,
} from './lib/adapters.mjs';
import {
  acceptancePath,
  artifactPaths,
  assertPhase,
  briefPath,
  createState,
  ensureRunLayout,
  jobsDir,
  loadRoles,
  loadState,
  logsDir,
  nextAction,
  promptsDir,
  roundArtifacts,
  saveRoles,
  saveState,
  setPhase,
  statePath,
} from './lib/state.mjs';

const SELF = fileURLToPath(import.meta.url);
const SKILL_ROOT = path.resolve(path.dirname(SELF), '..');
const ASSETS = path.join(SKILL_ROOT, 'assets');

function output(value, code = 0) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
  return code;
}

function requireRun(flags) {
  const run = flags.run || flags['run-dir'];
  if (!run) throw new Error('missing --run <runDir>');
  const runDir = path.resolve(String(run));
  if (!fs.existsSync(path.join(runDir, 'state.json'))) {
    throw new Error(`not a general-orchestrator run directory: ${runDir}`);
  }
  return runDir;
}

function requireRole(flags) {
  const role = String(flags.role || '');
  if (!['implementer', 'reviewer'].includes(role)) {
    throw new Error('missing or invalid --role (implementer|reviewer)');
  }
  return role;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function updateJob(job, patch = {}) {
  Object.assign(job, patch, { updatedAt: nowIso() });
  const file = job.jobFile || path.join(jobsDir(job.runDir), `${job.jobId}.json`);
  writeJson(file, job);
  job.jobFile = file;
  return job;
}

function appendLog(job, text) {
  try {
    fs.appendFileSync(job.logFile, text.endsWith('\n') ? text : `${text}\n`, 'utf8');
  } catch {
    // Logging must never mask the real failure.
  }
}

function versionInfo(command) {
  const res = runCommand(command, ['--version'], { timeout: 20000 });
  const text = `${res.stdout || ''}\n${res.stderr || ''}`.trim();
  return {
    version: text ? text.split(/\r?\n/)[0].trim() : null,
    status: res.status,
    error: res.error,
  };
}

function readClaudeInfo() {
  const command = resolveExecutable('claude');
  const info = {
    available: Boolean(command),
    command,
    version: null,
    defaultModel: null,
    defaultEffort: null,
    models: [],
    efforts: [...EFFORTS],
    notes: [],
  };
  if (!command) {
    info.notes.push('Claude Code CLI not found on PATH.');
    return info;
  }
  info.version = versionInfo(command).version;
  const settings = readJson(path.join(os.homedir(), '.claude', 'settings.json'), {}) || {};
  const env = settings.env && typeof settings.env === 'object' ? settings.env : {};
  for (const alias of ['sonnet', 'opus', 'fable', 'haiku']) {
    const resolved = env[`ANTHROPIC_DEFAULT_${alias.toUpperCase()}_MODEL`] || null;
    info.models.push({
      id: alias,
      label: resolved ? `${alias} -> ${resolved}` : alias,
      resolved,
    });
  }
  if (settings.model) info.defaultModel = String(settings.model);
  if (settings.effortLevel) info.defaultEffort = String(settings.effortLevel);
  info.notes.push('Aliases are resolved by ~/.claude/settings.json; "sonnet" may map to a non-Anthropic provider model.');
  return info;
}

function tomlSection(text, sectionName) {
  const escaped = sectionName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const header = new RegExp(`^\\[${escaped}\\]\\s*$`, 'm');
  const match = header.exec(text);
  if (!match) return '';
  const rest = text.slice(match.index + match[0].length);
  const next = rest.search(/^\[[^\]]+\]\s*$/m);
  return next >= 0 ? rest.slice(0, next) : rest;
}

function readCodexInfo() {
  const command = resolveExecutable('codex');
  const info = {
    available: Boolean(command),
    command,
    version: null,
    defaultModel: null,
    suggestedModel: null,
    providerDefaultModel: null,
    subagentDefaultModel: null,
    defaultEffort: null,
    models: [],
    efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    notes: ['effort "max" is mapped to "xhigh" for Codex.'],
  };
  if (!command) {
    info.notes.push('Codex CLI not found on PATH.');
    return info;
  }
  info.version = versionInfo(command).version;
  const config = readText(path.join(os.homedir(), '.codex', 'config.toml')) || '';
  info.defaultModel = (config.match(/^\s*model\s*=\s*"([^"]+)"/m) || [])[1] || null;
  info.defaultEffort = (config.match(/^\s*model_reasoning_effort\s*=\s*"([^"]+)"/m) || [])[1] || null;
  const provider = (config.match(/^\s*model_provider\s*=\s*"([^"]+)"/m) || [])[1] || null;
  if (provider) info.notes.push(`Default model provider: ${provider}.`);

  const providerSection = tomlSection(config, `model_providers.${provider || 'custom'}`);
  info.providerDefaultModel =
    (providerSection.match(/^\s*(?:default_model|model)\s*=\s*"([^"]+)"/m) || [])[1] || null;
  const agentsSection = tomlSection(config, 'agents');
  info.subagentDefaultModel =
    (agentsSection.match(/^\s*default_subagent_model\s*=\s*"([^"]+)"/m) || [])[1] || null;
  info.suggestedModel =
    info.providerDefaultModel || info.subagentDefaultModel || info.defaultModel || null;
  if (info.suggestedModel && info.suggestedModel !== info.defaultModel) {
    info.notes.push(
      `Top-level model is "${info.defaultModel}"; suggested working model is "${info.suggestedModel}".`,
    );
  }

  const cache = readJson(path.join(os.homedir(), '.codex', 'models_cache.json'), {}) || {};
  const cacheModels = Array.isArray(cache.models) ? cache.models : [];
  const catalog = readJson(path.join(os.homedir(), '.codex', 'cc-switch-model-catalog.json'), {}) || {};
  const catalogModels = Array.isArray(catalog.models) ? catalog.models : [];
  const bySlug = new Map();
  for (const m of [...catalogModels, ...cacheModels]) {
    const slug = m.slug || m.id;
    if (!slug || bySlug.has(slug)) continue;
    if (m.visibility && m.visibility !== 'list') continue;
    bySlug.set(slug, {
      id: slug,
      label: m.display_name || slug,
      efforts: Array.isArray(m.supported_reasoning_levels)
        ? m.supported_reasoning_levels.map((x) => x.effort).filter(Boolean)
        : [],
    });
  }
  info.models = [...bySlug.values()].slice(0, 60);
  if (!info.models.length) info.notes.push('No Codex model catalog entries found; enter the model slug manually.');
  return info;
}

function readGeminiInfo() {
  const command = resolveExecutable('gemini');
  const info = {
    available: Boolean(command),
    command,
    version: null,
    defaultModel: null,
    defaultEffort: null,
    models: [],
    efforts: [],
    auth: null,
    notes: [
      'Gemini CLI 0.34.0 has no model-list or --effort flag; enter the model string you use in the CLI. Effort is advisory in the prompt.',
    ],
  };
  if (!command) {
    info.notes.push('Gemini CLI not found on PATH.');
    return info;
  }
  info.version = versionInfo(command).version;
  const settings = readJson(path.join(os.homedir(), '.gemini', 'settings.json'), {}) || {};
  info.auth = settings?.security?.auth?.selectedType || null;
  return info;
}

function parseAgyModels(text) {
  const skip = /^(fetching|available models|error|usage|name|model|-----)/i;
  const seen = new Set();
  const out = [];
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || skip.test(line) || line.length > 120) continue;
    const id = line.split(/\s+/)[0];
    if (!/^[\w./:@+-]+$/.test(id) || seen.has(id)) continue;
    seen.add(id);
    out.push({ id, label: line });
    if (out.length >= 60) break;
  }
  return out;
}

function readAgyInfo(probe = true) {
  const fallback = path.join(os.homedir(), '.gemini', 'bin', 'agy.exe');
  const command = resolveExecutable('agy') || (fs.existsSync(fallback) ? fallback : null);
  const info = {
    available: Boolean(command),
    command,
    version: null,
    authenticated: null,
    defaultModel: null,
    defaultEffort: null,
    models: [],
    efforts: ['none', ...EFFORTS],
    notes: [],
  };
  if (!command) {
    info.notes.push('Antigravity CLI (agy) not found; expected on PATH or at ~/.gemini/bin/agy.exe.');
    return info;
  }
  info.version = versionInfo(command).version;
  if (!probe) {
    info.notes.push('Model probe skipped (--no-probe).');
    return info;
  }
  const res = runCommand(command, ['models'], { timeout: 20000 });
  const text = `${res.stdout || ''}\n${res.stderr || ''}`.trim();
  if (/sign in|login|not signed/i.test(text)) {
    info.authenticated = false;
    info.notes.push('Not signed in. Run `agy login` before using Antigravity roles.');
  } else if (res.status === 0) {
    info.authenticated = true;
    info.models = parseAgyModels(res.stdout);
    if (!info.models.length) info.notes.push('agy models returned no parseable model ids; enter the model string manually.');
  } else {
    info.authenticated = null;
    info.notes.push(`agy models failed: ${text.slice(0, 300) || res.error || 'unknown error'}`);
  }
  return info;
}

function doctor(flags) {
  const probe = !toBool(flags['no-probe']);
  return output({
    ok: true,
    generatedAt: nowIso(),
    platform: process.platform,
    node: process.version,
    skillRoot: SKILL_ROOT,
    harnesses: {
      claude: readClaudeInfo(),
      codex: readCodexInfo(),
      gemini: readGeminiInfo(),
      agy: readAgyInfo(probe),
      custom: {
        available: true,
        note: 'Custom harness: provide command and argsTemplate with {model}, {effort}, {cwd}, {prompt_file}, {output_file}, {artifact}, {role}, {round}.',
      },
      mock: {
        available: true,
        note: 'Deterministic mock harness used by self-test.mjs.',
      },
    },
    efforts: EFFORTS,
  });
}

function init(flags) {
  const workdir = path.resolve(String(flags.workdir || process.cwd()));
  if (!fs.existsSync(workdir)) throw new Error(`workdir does not exist: ${workdir}`);
  const task = String(flags.task || `task-${runStamp()}`);
  const title = String(flags.title || task);
  const slug = slugify(task);
  const maxReviewRounds = Number(flags['max-rounds'] || 3);
  if (!Number.isInteger(maxReviewRounds) || maxReviewRounds < 1) {
    throw new Error('--max-rounds must be a positive integer');
  }
  const runsRoot = path.join(workdir, '.orchestrator', 'runs');
  ensureDir(runsRoot);
  const stamp = runStamp();
  let runDir = path.join(runsRoot, `${stamp}-${slug}`);
  let suffix = 2;
  while (fs.existsSync(runDir)) {
    runDir = path.join(runsRoot, `${stamp}-${slug}-${suffix}`);
    suffix += 1;
  }
  ensureRunLayout(runDir);
  const state = createState({ task, title, workdir, runDir, maxReviewRounds });
  saveState(runDir, state);
  const brief = briefPath(runDir);
  if (!fs.existsSync(brief)) {
    const template = readText(path.join(ASSETS, 'brief-template.md'));
    writeText(brief, template || '# Task Brief\n\nFill this in before calling approve-brief.\n');
  }
  const gitExcluded = addOrchestratorToGitExclude(workdir);
  return output({
    ok: true,
    runDir,
    statePath: statePath(runDir),
    briefPath: brief,
    maxReviewRounds,
    gitExcluded,
    nextAction: nextAction(state),
  });
}

function validateBrief(text) {
  if (!text || text.trim().length < 100) {
    throw new Error('brief is too short; write a real plan with goal, scope, deliverables and acceptance criteria');
  }
  if (/\{\{\w+\}\}/.test(text) || /\[TODO\]/i.test(text) || /<fill/i.test(text)) {
    throw new Error('brief still contains template placeholders; finish the brief before approving it');
  }
  const templateMarkers = [
    '<What outcome',
    '<Why this task',
    '<What is in scope',
    '<What must not',
    '<File / feature',
    '<Criterion',
    '<absolute path>',
    '<command>',
    '<Compatibility',
    '<Time or resource',
  ];
  if (templateMarkers.some((marker) => text.includes(marker))) {
    throw new Error('brief still contains template instructions in angle brackets; replace them with real content');
  }
}

function approveBrief(flags) {
  const runDir = requireRun(flags);
  const state = loadState(runDir);
  assertPhase(state, ['designing', 'awaiting_roles', 'ready'], 'approve brief');
  if (flags.brief) {
    const src = path.resolve(String(flags.brief));
    const text = readText(src);
    if (!text) throw new Error(`cannot read brief file: ${src}`);
    writeText(briefPath(runDir), text);
  }
  const text = readText(briefPath(runDir)) || '';
  validateBrief(text);
  state.briefApproved = true;
  state.briefApprovedAt = nowIso();
  const roles = loadRoles(runDir);
  setPhase(state, roles ? 'ready' : 'awaiting_roles', 'brief approved by user');
  saveState(runDir, state);
  return output({
    ok: true,
    phase: state.phase,
    briefPath: briefPath(runDir),
    nextAction: nextAction(state),
  });
}

function effortWarnings(roleName, role) {
  if (role.harness !== 'codex') return [];
  const info = readCodexInfo();
  const model = info.models.find((entry) => entry.id === role.model);
  if (!model || !Array.isArray(model.efforts) || model.efforts.length === 0) return [];
  const wanted = role.effort;
  const mapped = wanted === 'max' ? 'xhigh' : wanted;
  if (!model.efforts.includes(wanted) && !model.efforts.includes(mapped)) {
    return [
      `${roleName}: Codex model "${role.model}" advertises efforts ${model.efforts.join(
        '/',
      )}; "${wanted}" may be rejected. Choose one of its supported efforts.`,
    ];
  }
  return [];
}

function roles(flags) {
  const runDir = requireRun(flags);
  const state = loadState(runDir);
  assertPhase(state, ['designing', 'awaiting_roles', 'ready'], 'set roles');
  let raw;
  if (flags.file) {
    raw = readJson(path.resolve(String(flags.file)));
    if (!raw) throw new Error(`cannot read roles file: ${flags.file}`);
  } else if (flags.json) {
    raw = JSON.parse(String(flags.json));
  } else {
    raw = {
      implementer: {
        harness: flags['implementer-harness'],
        model: flags['implementer-model'],
        effort: flags['implementer-effort'],
        sandbox: flags['implementer-sandbox'],
        fullAuto: flags['implementer-full-auto'],
        network: flags['implementer-network'],
        timeoutMin: flags['implementer-timeout'],
        extraArgs: flags['implementer-extra-args'],
        mockBehavior: flags['implementer-mock-behavior'],
      },
      reviewer: {
        harness: flags['reviewer-harness'],
        model: flags['reviewer-model'],
        effort: flags['reviewer-effort'],
        sandbox: flags['reviewer-sandbox'],
        fullAuto: flags['reviewer-full-auto'],
        network: flags['reviewer-network'],
        timeoutMin: flags['reviewer-timeout'],
        extraArgs: flags['reviewer-extra-args'],
        mockBehavior: flags['reviewer-mock-behavior'],
      },
    };
  }
  const { roles: normalized, warnings } = normalizeRoles(raw);
  warnings.push(
    ...effortWarnings('implementer', normalized.implementer),
    ...effortWarnings('reviewer', normalized.reviewer),
  );
  saveRoles(runDir, normalized);
  state.roles = normalized;
  setPhase(state, state.briefApproved ? 'ready' : 'awaiting_roles', 'roles selected');
  saveState(runDir, state);
  return output({ ok: true, roles: normalized, warnings, phase: state.phase, nextAction: nextAction(state) });
}

function start(flags) {
  const runDir = requireRun(flags);
  const state = loadState(runDir);
  assertPhase(state, 'ready', 'start run');
  if (!state.briefApproved) throw new Error('brief is not approved');
  const rolesConfig = loadRoles(runDir);
  if (!rolesConfig?.implementer || !rolesConfig?.reviewer) {
    throw new Error('roles are not set; choose implementer and reviewer first');
  }
  state.round = 1;
  setPhase(state, 'implementing', 'start round 1');
  saveState(runDir, state);
  return output({
    ok: true,
    phase: state.phase,
    round: state.round,
    runDir,
    nextAction: nextAction(state),
  });
}

function renderPrompt(roleName, state, round, paths, roleConfig) {
  const runDir = state.runDir;
  const assetName =
    roleName === 'reviewer'
      ? 'reviewer-prompt.md'
      : round === 1
        ? 'implementer-prompt.md'
        : 'rework-prompt.md';
  let template = readText(path.join(ASSETS, assetName));
  if (!template) throw new Error(`prompt template missing: ${assetName}`);
  const prev = round > 1 ? artifactPaths(runDir, round - 1) : null;
  const map = {
    TASK_TITLE: state.title,
    TASK: state.task,
    ROLE: roleName,
    ROUND: String(round),
    WORKDIR: state.workdir,
    RUN_DIR: runDir,
    BRIEF_PATH: briefPath(runDir),
    REPORT_PATH: paths.implementerReport,
    REVIEW_JSON_PATH: paths.reviewJson,
    REVIEW_MD_PATH: paths.reviewMd,
    EFFORT: roleConfig.effort,
    PREV_ROUND: String(Math.max(1, round - 1)),
    PREV_REVIEW_PATH: prev ? prev.reviewJson : '',
    PREV_REPORT_PATH: prev ? prev.implementerReport : '',
  };
  const rendered = template.replace(/\{\{(\w+)\}\}/g, (match, key) =>
    Object.prototype.hasOwnProperty.call(map, key) ? map[key] : match,
  );
  const leftover = rendered.match(/\{\{\w+\}\}/);
  if (leftover) throw new Error(`unresolved prompt placeholder: ${leftover[0]}`);
  return `<!-- generated by general-orchestrator at ${nowIso()} -->\n${rendered}`;
}

function buildJob(roleName, roleConfig, state, round, paths, options = {}) {
  const runDir = state.runDir;
  const promptFile = path.join(promptsDir(runDir), `${roleName}-round-${round}.md`);
  const promptText = renderPrompt(roleName, state, round, paths, roleConfig);
  writeText(promptFile, promptText);
  const jobId = `${roleName}-r${round}-${shortId()}`;
  const outputFile = path.join(logsDir(runDir), `${jobId}.last.md`);
  const logFile = path.join(logsDir(runDir), `${jobId}.log`);
  const artifact = roleName === 'implementer' ? paths.implementerReport : paths.reviewJson;
  const invocation = buildInvocation(roleConfig, {
    roleName,
    workdir: state.workdir,
    promptFile,
    round,
    artifactPath: artifact,
    outputFile,
  });
  const jobFile = path.join(jobsDir(runDir), `${jobId}.json`);
  const job = {
    version: 1,
    jobId,
    role: roleName,
    round,
    runDir,
    workdir: state.workdir,
    harness: roleConfig.harness,
    model: roleConfig.model,
    effort: roleConfig.effort,
    fullAuto: roleName === 'implementer' ? roleConfig.fullAuto : false,
    network: roleConfig.network,
    timeoutMin: options.timeoutMin !== undefined ? options.timeoutMin : roleConfig.timeoutMin,
    mockBehavior: roleConfig.mockBehavior,
    command: invocation.command,
    args: invocation.args,
    shell: invocation.shell,
    cwd: invocation.cwd,
    stdinFile: invocation.stdinFile,
    promptFile,
    expectedArtifact: artifact,
    outputFile,
    logFile,
    jobFile,
    status: 'pending',
    createdAt: nowIso(),
    updatedAt: nowIso(),
    env: roleEnv(roleName),
    invocation: {
      harness: invocation.harness,
      commandName: invocation.commandName,
      promptDelivery: invocation.promptDelivery,
      display: invocation.display,
    },
  };
  if (options.persist !== false) {
    writeJson(jobFile, job);
  }
  return job;
}

async function invoke(flags) {
  const runDir = requireRun(flags);
  const state = loadState(runDir);
  const roleName = requireRole(flags);
  const rolesConfig = loadRoles(runDir);
  if (!rolesConfig) throw new Error('roles.json not found; select roles first');
  const roleConfig = rolesConfig[roleName];
  if (!roleConfig) throw new Error(`role "${roleName}" not configured`);
  const round = flags.round === undefined ? state.round : Number(flags.round);
  if (!Number.isInteger(round) || round < 1) throw new Error('--round must be a positive integer');

  if (roleName === 'implementer') {
    if (state.phase === 'implementing') {
      if (round !== 1) throw new Error('the initial implementation must be round 1');
    } else if (state.phase === 'reworking') {
      if (round !== state.round) throw new Error(`rework must target round ${state.round}`);
      if (round <= 1) throw new Error('rework round must be >= 2');
      const prevReview = readJson(artifactPaths(runDir, round - 1).reviewJson);
      if (!prevReview || prevReview.verdict !== 'fail') {
        throw new Error(`rework round ${round} requires a FAIL review in round ${round - 1}`);
      }
    } else {
      throw new Error(`cannot invoke implementer in phase "${state.phase}"`);
    }
  } else {
    assertPhase(state, 'reviewing', 'invoke reviewer');
    if (round !== state.round) throw new Error(`review must target round ${state.round}`);
    const report = artifactPaths(runDir, round).implementerReport;
    if (!existsNonEmpty(report, 50)) {
      throw new Error(`implementer report is missing or too small: ${report}`);
    }
  }

  const paths = artifactPaths(runDir, round);
  ensureDir(paths.dir);
  const dryRun = toBool(flags['dry-run']);
  const timeoutOverride =
    flags.timeout !== undefined ? parseTimeoutMin(flags.timeout, '--timeout') : undefined;
  const job = buildJob(roleName, roleConfig, state, round, paths, {
    persist: !dryRun,
    timeoutMin: timeoutOverride,
  });

  if (dryRun) {
    return output({
      ok: true,
      dryRun: true,
      jobId: job.jobId,
      role: roleName,
      round,
      harness: job.harness,
      model: job.model,
      effort: job.effort,
      timeoutMin: job.timeoutMin,
      command: job.command,
      args: job.args,
      cwd: job.cwd,
      stdinFile: job.stdinFile,
      promptFile: job.promptFile,
      expectedArtifact: job.expectedArtifact,
      display: job.invocation.display,
      env: job.env,
    });
  }

  if (toBool(flags.foreground)) {
    const result = await runJob(job, { detached: false });
    return output(
      {
        ok: result.status === 'done',
        foreground: true,
        jobId: job.jobId,
        jobFile: job.jobFile,
        status: result.status,
        reason: result.reason || null,
        expectedArtifact: job.expectedArtifact,
        artifactExists: existsNonEmpty(job.expectedArtifact, 20),
        tail: tailFile(job.logFile, 40),
      },
      result.status === 'done' ? 0 : 1,
    );
  }

  const supervisorLog = path.join(logsDir(runDir), `${job.jobId}.supervisor.log`);
  const pid = spawnDetachedNode(SELF, ['__run-job', job.jobFile], {
    cwd: SKILL_ROOT,
    env: { GENERAL_ORCHESTRATOR_ACTIVE: '1' },
    logFile: supervisorLog,
  });
  writeJson(path.join(jobsDir(runDir), `${job.jobId}.supervisor.json`), {
    pid,
    startedAt: nowIso(),
  });
  return output({
    ok: true,
    jobId: job.jobId,
    jobFile: job.jobFile,
    status: 'pending',
    logFile: job.logFile,
    supervisorLog,
    supervisorPid: pid,
    expectedArtifact: job.expectedArtifact,
    next: `Poll with: node "${SELF}" wait --job "${job.jobFile}" --max-seconds 540`,
  });
}

function mockReport(job) {
  return `# Implementation Report - Round ${job.round}

## What changed
Mock implementation for orchestration self-test.

## Files touched
- (mock) none

## Commands run and results
- mock: no external commands

## Acceptance criteria status
- Mock acceptance criterion: met

## Assumptions / deviations
- Generated by the deterministic mock harness.

## Open issues / blockers
- None.
`;
}

function mockReview(job, verdict) {
  const fail = verdict === 'fail';
  return {
    verdict,
    summary: fail
      ? `Mock review round ${job.round}: intentionally failed to exercise the rework loop.`
      : `Mock review round ${job.round}: implementation satisfies the mock acceptance criteria.`,
    issues: fail
      ? [
          {
            id: `R${job.round}-1`,
            severity: 'major',
            file: 'mock-implementation',
            line: 1,
            problem: 'Mock issue injected for loop testing.',
            evidence: 'mock behavior',
            required_fix: 'Re-run the mock implementation and report the fix.',
          },
        ]
      : [],
    checks: [
      {
        command: 'mock-check',
        result: fail ? 'fail' : 'pass',
        summary: 'Deterministic mock check.',
      },
    ],
  };
}

function runMock(job) {
  const behavior = job.mockBehavior || 'pass';
  if (behavior === 'missing') {
    updateJob(job, {
      status: 'failed',
      exitCode: 0,
      reason: 'mock behavior "missing" did not write the expected artifact',
      finishedAt: nowIso(),
      artifactExists: false,
      tail: 'mock: missing artifact',
    });
    return job;
  }
  if (job.role === 'implementer') {
    writeText(job.expectedArtifact, mockReport(job));
  } else {
    let verdict = 'pass';
    if (behavior === 'fail-always') verdict = 'fail';
    if (behavior === 'fail-once' && job.round === 1) verdict = 'fail';
    const review = mockReview(job, verdict);
    if (behavior === 'stdout-only') {
      appendLog(
        job,
        `${JSON.stringify({
          type: 'result',
          result: `\`\`\`json\n${JSON.stringify(review, null, 2)}\n\`\`\``,
        })}\n`,
      );
    } else {
      writeJson(job.expectedArtifact, review);
      writeText(
        path.join(path.dirname(job.expectedArtifact), 'review.md'),
        `# Review - Round ${job.round}\n\nVerdict: ${verdict.toUpperCase()}\n\n${review.summary}\n`,
      );
    }
  }
  const artifactExists =
    job.role === 'reviewer'
      ? settleReviewArtifact(job)
      : existsNonEmpty(job.expectedArtifact, 20);
  updateJob(job, {
    status: artifactExists ? 'done' : 'failed',
    exitCode: 0,
    reason: artifactExists ? null : 'mock artifact missing',
    finishedAt: nowIso(),
    artifactExists,
    tail: 'mock: completed',
  });
  return job;
}

function tryJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function collectStrings(value, out = [], depth = 0) {
  if (depth > 8 || value === null || value === undefined) return out;
  if (typeof value === 'string') {
    out.push(value);
    return out;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, out, depth + 1);
    return out;
  }
  if (typeof value === 'object') {
    for (const item of Object.values(value)) collectStrings(item, out, depth + 1);
  }
  return out;
}

function findReviewObject(text) {
  if (!text || typeof text !== 'string') return null;
  const candidates = [];
  for (const match of text.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)) {
    candidates.push(match[1]);
  }
  candidates.push(text);
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] !== '{') continue;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let j = i; j < text.length; j += 1) {
      const ch = text[j];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
      } else if (ch === '"') {
        inString = true;
      } else if (ch === '{') {
        depth += 1;
      } else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          candidates.push(text.slice(i, j + 1));
          i = j;
          break;
        }
      }
    }
  }
  for (let index = candidates.length - 1; index >= 0; index -= 1) {
    const obj = tryJson(candidates[index].trim());
    if (!obj || typeof obj !== 'object') continue;
    const review = obj.verdict
      ? obj
      : obj.review && obj.review.verdict
        ? obj.review
        : null;
    if (review && ['pass', 'fail'].includes(String(review.verdict).toLowerCase())) {
      return { ...review, verdict: String(review.verdict).toLowerCase() };
    }
  }
  return null;
}

function extractReviewFromJob(job) {
  const texts = [];
  const output = readText(job.outputFile);
  if (output) texts.push(output);
  const log = readText(job.logFile);
  if (log) {
    texts.push(log);
    const whole = tryJson(log);
    if (whole) texts.push(...collectStrings(whole));
    for (const line of log.split(/\r?\n/)) {
      const parsed = tryJson(line);
      if (parsed) texts.push(...collectStrings(parsed));
    }
  }
  for (let index = texts.length - 1; index >= 0; index -= 1) {
    const review = findReviewObject(texts[index]);
    if (review) return review;
  }
  return null;
}

function reviewMarkdown(review, round) {
  const issues = Array.isArray(review.issues) ? review.issues : [];
  const checks = Array.isArray(review.checks) ? review.checks : [];
  const issueLines = issues.length
    ? issues
        .map((issue) => {
          const location = [issue.file, issue.line].filter(Boolean).join(':');
          const fix = issue.required_fix || issue.suggested_fix || issue.fix || '';
          return `- **${issue.severity || 'issue'}**${location ? ` ${location}` : ''}: ${
            issue.problem || issue.description || ''
          }${fix ? `\n  - Required fix: ${fix}` : ''}`;
        })
        .join('\n')
    : '- None.';
  const checkLines = checks.length
    ? checks
        .map(
          (check) =>
            `- \`${check.command || 'check'}\` -> ${check.result || 'unknown'}: ${check.summary || ''}`,
        )
        .join('\n')
    : '- None recorded.';
  return `# Review - Round ${round}\n\n**Verdict:** ${String(review.verdict).toUpperCase()}\n\n${
    review.summary || ''
  }\n\n## Issues\n${issueLines}\n\n## Checks\n${checkLines}\n`;
}

function settleReviewArtifact(job) {
  if (job.role !== 'reviewer') return existsNonEmpty(job.expectedArtifact, 20);
  // The reviewer's final message is authoritative. Prefer it over any file the
  // reviewer may have written, so a stale/placeholder file cannot win.
  const extracted = extractReviewFromJob(job);
  if (extracted) {
    writeJson(job.expectedArtifact, extracted);
    writeText(
      path.join(path.dirname(job.expectedArtifact), 'review.md'),
      reviewMarkdown(extracted, job.round),
    );
    appendLog(job, '[orchestrator] extracted the reviewer verdict from the final message');
    return true;
  }
  const existing = readJson(job.expectedArtifact);
  const existingValid =
    existing && ['pass', 'fail'].includes(String(existing.verdict || '').toLowerCase());
  if (existingValid) {
    const md = path.join(path.dirname(job.expectedArtifact), 'review.md');
    if (!existsNonEmpty(md, 10)) {
      writeText(md, reviewMarkdown(existing, job.round));
    }
    return true;
  }
  return false;
}

async function runJob(job, options = {}) {
  updateJob(job, { status: 'running', startedAt: nowIso() });
  appendLog(job, `[orchestrator] starting ${job.harness} ${job.role} round ${job.round} at ${nowIso()}`);
  appendLog(job, `[orchestrator] command: ${job.invocation?.display || job.command}`);
  appendLog(job, `[orchestrator] prompt: ${job.promptFile}`);
  appendLog(job, `[orchestrator] expected artifact: ${job.expectedArtifact}`);

  if (job.harness === 'mock') {
    return runMock(job);
  }

  const spec = buildSpawnSpec(job.command, job.args);
  const fd = fs.openSync(job.logFile, 'a');
  let child;
  try {
    child = spawn(spec.file, spec.args, {
      cwd: job.cwd,
      env: { ...process.env, ...(job.env || {}) },
      shell: spec.shell,
      windowsHide: true,
      detached: options.detached ? process.platform !== 'win32' : false,
      stdio: ['pipe', fd, fd],
    });
  } catch (error) {
    fs.closeSync(fd);
    updateJob(job, {
      status: 'failed',
      reason: `failed to spawn ${job.command}: ${error.message}`,
      finishedAt: nowIso(),
    });
    return job;
  }
  updateJob(job, { pid: child.pid });
  if (job.stdinFile) {
    try {
      child.stdin.end(fs.readFileSync(job.stdinFile));
    } catch (error) {
      appendLog(job, `[orchestrator] failed to feed stdin: ${error.message}`);
      child.stdin.end();
    }
  } else {
    child.stdin.end();
  }

  let timedOut = false;
  let timer = null;
  const parsedTimeoutMin =
    job.timeoutMin === null || job.timeoutMin === undefined || job.timeoutMin === ''
      ? null
      : Number(job.timeoutMin);
  if (Number.isFinite(parsedTimeoutMin) && parsedTimeoutMin > 0) {
    const timeoutMs = parsedTimeoutMin * 60 * 1000;
    timer = setTimeout(() => {
      timedOut = true;
      appendLog(job, `[orchestrator] timeout after ${parsedTimeoutMin} minutes; killing worker tree`);
      killProcessTree(child.pid);
      const force = setTimeout(() => {
        try {
          child.kill();
        } catch {
          // Already gone.
        }
      }, 5000);
      force.unref();
    }, timeoutMs);
    timer.unref();
  } else {
    appendLog(
      job,
      '[orchestrator] timeout: disabled (lead polls progress; worker is not killed on wall clock)',
    );
  }

  await new Promise((resolve) => {
    let settled = false;
    const finish = (patch) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try {
        fs.closeSync(fd);
      } catch {
        // Already closed.
      }
      updateJob(job, patch);
      resolve();
    };
    child.on('error', (error) => {
      finish({
        status: 'failed',
        reason: `spawn error: ${error.message}`,
        finishedAt: nowIso(),
      });
    });
    child.on('close', (code, signal) => {
      // Never extract partial/stale review JSON from a timed-out or crashed worker log.
      const artifactExists = !timedOut && code === 0 ? settleReviewArtifact(job) : false;
      let status = 'done';
      let reason = null;
      if (timedOut) {
        status = 'failed';
        reason = `timeout after ${parsedTimeoutMin} minutes`;
      } else if (code !== 0) {
        status = 'failed';
        reason = signal ? `worker terminated by ${signal}` : `worker exited with code ${code}`;
      } else if (!artifactExists) {
        status = 'failed';
        reason = 'expected artifact missing or empty';
      }
      appendLog(
        job,
        `[orchestrator] finished at ${nowIso()} status=${status} code=${code} signal=${signal || ''} artifact=${artifactExists}`,
      );
      finish({
        status,
        exitCode: code,
        signal: signal || null,
        reason,
        finishedAt: nowIso(),
        artifactExists,
        tail: tailFile(job.logFile, 40),
      });
    });
  });
  return job;
}

async function runJobCommand(flags, positional) {
  const jobFile = positional[0] || flags.job;
  if (!jobFile) throw new Error('__run-job requires a job file');
  const job = readJson(path.resolve(String(jobFile)));
  if (!job) throw new Error(`cannot read job file: ${jobFile}`);
  job.jobFile = path.resolve(String(jobFile));
  try {
    const result = await runJob(job, { detached: true });
    return result.status === 'done' ? 0 : 1;
  } catch (error) {
    updateJob(job, {
      status: 'failed',
      reason: error.message,
      finishedAt: nowIso(),
    });
    return 1;
  }
}

function jobProgress(job) {
  const nowMs = Date.now();
  const startedMs = Date.parse(job.startedAt || job.createdAt || '');
  const elapsedSec = Number.isFinite(startedMs) ? Math.max(0, Math.round((nowMs - startedMs) / 1000)) : null;
  let logSizeBytes = 0;
  let logUpdatedAt = null;
  let logIdleSec = null;
  if (job.logFile) {
    try {
      const st = fs.statSync(job.logFile);
      logSizeBytes = st.size;
      logUpdatedAt = st.mtime.toISOString();
      logIdleSec = Math.max(0, Math.round((nowMs - st.mtimeMs) / 1000));
    } catch {
      // Log not created yet.
    }
  }
  return {
    alive: job.pid ? isProcessAlive(job.pid) : false,
    elapsedSec,
    logSizeBytes,
    logUpdatedAt,
    logIdleSec,
  };
}

async function waitForJob(flags, positional) {
  const jobFile = path.resolve(String(flags.job || positional[0] || ''));
  if (!jobFile) throw new Error('wait requires --job <jobFile>');
  const maxSeconds = Number(flags['max-seconds'] || 540);
  const deadline = Date.now() + maxSeconds * 1000;
  let job = readJson(jobFile);
  if (!job) throw new Error(`cannot read job file: ${jobFile}`);
  job.jobFile = jobFile;
  const supervisorFile = path.join(path.dirname(jobFile), `${job.jobId}.supervisor.json`);

  while (true) {
    job = readJson(jobFile) || job;
    if (['done', 'failed'].includes(job.status)) {
      return output({ ok: job.status === 'done', ...job }, job.status === 'done' ? 0 : 1);
    }
    if (job.status === 'pending') {
      const supervisor = readJson(supervisorFile);
      if (supervisor?.pid && !isProcessAlive(supervisor.pid)) {
        updateJob(job, {
          status: 'failed',
          reason: 'supervisor process exited without starting or updating the worker',
          finishedAt: nowIso(),
        });
        return output({ ok: false, ...job }, 1);
      }
    }
    if (job.status === 'running' && job.pid && !isProcessAlive(job.pid)) {
      await sleep(2000);
      const again = readJson(jobFile) || job;
      if (again.status === 'running' && again.pid && !isProcessAlive(again.pid)) {
        updateJob(again, {
          status: 'failed',
          reason: 'worker process exited without updating its status',
          finishedAt: nowIso(),
        });
        return output({ ok: false, ...again }, 1);
      }
    }
    if (Date.now() >= deadline) {
      return output(
        {
          ok: false,
          stillRunning: true,
          waitTimedOut: true,
          jobId: job.jobId,
          status: job.status,
          timeoutMin: job.timeoutMin ?? null,
          progress: jobProgress(job),
          jobFile,
          logFile: job.logFile,
          expectedArtifact: job.expectedArtifact,
          tail: tailFile(job.logFile, 30),
        },
        2,
      );
    }
    await sleep(2000);
  }
}

function status(flags) {
  const runDir = requireRun(flags);
  const state = loadState(runDir);
  const rolesConfig = loadRoles(runDir);
  const dir = jobsDir(runDir);
  let jobs = [];
  if (fs.existsSync(dir)) {
    jobs = fs
      .readdirSync(dir)
      .filter((name) => name.endsWith('.json') && !name.endsWith('.supervisor.json'))
      .map((name) => readJson(path.join(dir, name)))
      .filter(Boolean)
      .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
  }
  const summary = jobs.map((job) => ({
    jobId: job.jobId,
    role: job.role,
    round: job.round,
    harness: job.harness,
    model: job.model,
    effort: job.effort,
    timeoutMin: job.timeoutMin ?? null,
    status: job.status,
    progress: job.status === 'running' || job.status === 'pending' ? jobProgress(job) : null,
    exitCode: job.exitCode ?? null,
    reason: job.reason || null,
    expectedArtifact: job.expectedArtifact,
    artifactExists: existsNonEmpty(job.expectedArtifact, 20),
    logFile: job.logFile,
    jobFile: job.jobFile,
    createdAt: job.createdAt,
    finishedAt: job.finishedAt || null,
  }));
  return output({
    ok: true,
    phase: state.phase,
    round: state.round,
    maxReviewRounds: state.maxReviewRounds,
    briefApproved: state.briefApproved,
    roles: rolesConfig,
    rounds: roundArtifacts(runDir, state.maxReviewRounds),
    jobs: summary,
    nextAction: nextAction(state),
  });
}

function latestJobFor(runDir, role, round) {
  const dir = jobsDir(runDir);
  if (!fs.existsSync(dir)) return null;
  const jobs = fs
    .readdirSync(dir)
    .filter((name) => name.endsWith('.json') && !name.endsWith('.supervisor.json'))
    .map((name) => readJson(path.join(dir, name)))
    .filter((job) => job && job.role === role && job.round === round)
    .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
  return jobs.length ? jobs[jobs.length - 1] : null;
}

function recordImplementation(flags) {
  const runDir = requireRun(flags);
  const state = loadState(runDir);
  assertPhase(state, ['implementing', 'reworking'], 'record implementation');
  const round = flags.round === undefined ? state.round : Number(flags.round);
  if (round !== state.round) throw new Error(`implementation report is for round ${state.round}, got ${round}`);
  const paths = artifactPaths(runDir, round);
  if (!existsNonEmpty(paths.implementerReport, 50)) {
    throw new Error(`implementer report is missing or too small: ${paths.implementerReport}`);
  }
  const job = latestJobFor(runDir, 'implementer', round);
  if (!job || job.status !== 'done') {
    throw new Error(
      `latest implementer job for round ${round} is ${
        job ? `"${job.status}"` : 'missing'
      }; inspect ${job?.logFile || paths.dir} before recording the implementation`,
    );
  }
  setPhase(state, 'reviewing', `round ${round} implementation recorded`);
  saveState(runDir, state);
  return output({
    ok: true,
    phase: state.phase,
    round,
    report: paths.implementerReport,
    nextAction: nextAction(state),
  });
}

function validateReview(review) {
  if (!review || typeof review !== 'object') throw new Error('review.json must be a JSON object');
  if (typeof review.verdict !== 'string') {
    throw new Error('review.json: verdict must be "pass" or "fail"');
  }
  review.verdict = review.verdict.trim().toLowerCase();
  if (!['pass', 'fail'].includes(review.verdict)) {
    throw new Error('review.json: verdict must be "pass" or "fail"');
  }
  if (review.verdict === 'fail') {
    if (!Array.isArray(review.issues) || review.issues.length === 0) {
      throw new Error('review.json: a FAIL verdict must include a non-empty issues array');
    }
    review.issues.forEach((issue, index) => {
      if (!issue || typeof issue !== 'object') throw new Error(`review.json: issue #${index + 1} is not an object`);
      const problem = issue.problem || issue.description;
      const fix = issue.required_fix || issue.suggested_fix || issue.fix || issue.recommendation;
      if (!problem || !fix) {
        throw new Error(
          `review.json: issue #${index + 1} must include a problem and an actionable required_fix (or suggested_fix/fix)`,
        );
      }
    });
  }
  if (review.checks !== undefined && !Array.isArray(review.checks)) {
    throw new Error('review.json: checks must be an array when present');
  }
  return review;
}

function recordReview(flags) {
  const runDir = requireRun(flags);
  const state = loadState(runDir);
  assertPhase(state, 'reviewing', 'record review');
  const round = flags.round === undefined ? state.round : Number(flags.round);
  if (round !== state.round) throw new Error(`review is for round ${state.round}, got ${round}`);
  const paths = artifactPaths(runDir, round);
  const review = validateReview(readJson(paths.reviewJson));
  const job = latestJobFor(runDir, 'reviewer', round);
  if (!job || job.status !== 'done') {
    throw new Error(
      `latest reviewer job for round ${round} is ${
        job ? `"${job.status}"` : 'missing'
      }; inspect ${job?.logFile || paths.dir} before recording the review`,
    );
  }
  if (review.verdict === 'pass') {
    setPhase(state, 'review_passed', `round ${round} review passed`);
    state.blockedReason = null;
  } else if (round >= state.maxReviewRounds) {
    state.blockedReason = `review failed in round ${round}; maxReviewRounds=${state.maxReviewRounds}`;
    setPhase(state, 'blocked', state.blockedReason);
  } else {
    state.round = round + 1;
    setPhase(state, 'reworking', `round ${round} review failed; starting rework round ${state.round}`);
  }
  saveState(runDir, state);
  return output({
    ok: true,
    verdict: review.verdict,
    phase: state.phase,
    round: state.round,
    review: paths.reviewJson,
    nextAction: nextAction(state),
  });
}

function accept(flags) {
  const runDir = requireRun(flags);
  const state = loadState(runDir);
  assertPhase(state, 'review_passed', 'accept');
  const report = acceptancePath(runDir);
  if (!existsNonEmpty(report, 100)) {
    throw new Error(`acceptance report is missing or too small: ${report}`);
  }
  setPhase(state, 'accepted', 'lead acceptance recorded');
  saveState(runDir, state);
  return output({
    ok: true,
    phase: state.phase,
    acceptanceReport: report,
    nextAction: nextAction(state),
  });
}

function block(flags) {
  const runDir = requireRun(flags);
  const state = loadState(runDir);
  state.blockedReason = String(flags.reason || 'blocked by the lead');
  setPhase(state, 'blocked', state.blockedReason);
  saveState(runDir, state);
  return output({ ok: true, phase: state.phase, reason: state.blockedReason });
}

function help() {
  return output({
    ok: true,
    name: 'general-orchestrator',
    skillRoot: SKILL_ROOT,
    commands: [
      'doctor [--no-probe]',
      'init --workdir <dir> --task <name> [--title <title>] [--max-rounds 3]',
      'approve-brief --run <runDir> [--brief <file>]',
      'roles --run <runDir> --file <roles.json> | --json <json> | --implementer-harness ... --reviewer-harness ...',
      'start --run <runDir>',
      'invoke --run <runDir> --role implementer|reviewer [--round N] [--timeout <min|0>] [--dry-run] [--foreground]',
      'wait --job <jobFile> [--max-seconds 540]',
      'status --run <runDir>',
      'record-implementation --run <runDir> [--round N]',
      'record-review --run <runDir> [--round N]',
      'accept --run <runDir>',
      'block --run <runDir> --reason <text>',
    ],
    notes: [
      'Run doctor first, then create a run, write brief.md, approve it, choose roles, start, and loop implement -> review.',
      'Child workers receive GENERAL_ORCHESTRATOR_ACTIVE=1 and must not re-enter the lead role.',
    ],
  });
}

async function main() {
  const argv = process.argv.slice(2);
  if (!argv.length || argv[0] === 'help' || argv[0] === '--help') return help();
  const command = argv[0];
  const { flags, positional } = parseArgs(argv.slice(1));
  switch (command) {
    case 'doctor':
      return doctor(flags);
    case 'init':
      return init(flags);
    case 'approve-brief':
      return approveBrief(flags);
    case 'roles':
    case 'set-roles':
      return roles(flags);
    case 'start':
      return start(flags);
    case 'invoke':
      return invoke(flags);
    case 'wait':
      return waitForJob(flags, positional);
    case 'status':
      return status(flags);
    case 'record-implementation':
      return recordImplementation(flags);
    case 'record-review':
      return recordReview(flags);
    case 'accept':
      return accept(flags);
    case 'block':
      return block(flags);
    case '__run-job':
      return runJobCommand(flags, positional);
    default:
      throw new Error(`unknown command: ${command}. Run with --help for usage.`);
  }
}

main()
  .then((code) => {
    process.exitCode = code || 0;
  })
  .catch((error) => {
    process.stdout.write(`${JSON.stringify({ ok: false, error: error.message }, null, 2)}\n`);
    process.exitCode = 1;
  });
