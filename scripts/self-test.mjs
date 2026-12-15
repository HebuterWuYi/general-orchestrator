#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SELF = fileURLToPath(import.meta.url);
const ORCH = path.join(path.dirname(SELF), 'orchestrator.mjs');

function runOrchestrator(args, workdir) {
  const res = spawnSync(process.execPath, [ORCH, ...args], {
    cwd: workdir,
    encoding: 'utf8',
    timeout: 120000,
    windowsHide: true,
  });
  let json = null;
  try {
    json = JSON.parse(res.stdout);
  } catch {
    json = null;
  }
  return { status: res.status, stdout: res.stdout, stderr: res.stderr, json };
}

function assert(condition, message, detail) {
  if (!condition) {
    const extra = detail ? `\n${JSON.stringify(detail, null, 2)}` : '';
    throw new Error(`${message}${extra}`);
  }
}

function mustOk(result, label) {
  assert(result.status === 0, `${label} failed`, result);
  assert(result.json && result.json.ok !== false, `${label} returned ok=false`, result);
  return result.json;
}

function setupScenario(name, reviewerBehavior = 'pass') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `general-orchestrator-${name}-`));
  const workdir = path.join(root, 'workspace');
  fs.mkdirSync(workdir, { recursive: true });

  const init = mustOk(
    runOrchestrator(['init', '--workdir', workdir, '--task', name], workdir),
    'init',
  );
  const runDir = init.runDir;
  const brief = `# Brief - ${name}

## Goal
Prove the orchestration state machine without calling a real model.

## Scope
Only the mock harness.

## Acceptance criteria
1. Mock implementation report exists.
2. Mock review passes.

## Environment and commands
- mock check

This text is intentionally long enough to pass the brief validation gate.
`;
  fs.writeFileSync(path.join(runDir, 'brief.md'), brief, 'utf8');
  mustOk(runOrchestrator(['approve-brief', '--run', runDir], workdir), 'approve-brief');

  const roles = {
    implementer: {
      harness: 'mock',
      model: 'mock',
      effort: 'high',
      mockBehavior: 'pass',
    },
    reviewer: {
      harness: 'mock',
      model: 'mock',
      effort: 'high',
      mockBehavior: reviewerBehavior,
    },
  };
  const rolesFile = path.join(root, 'roles.json');
  fs.writeFileSync(rolesFile, JSON.stringify(roles, null, 2), 'utf8');
  mustOk(runOrchestrator(['roles', '--run', runDir, '--file', rolesFile], workdir), 'roles');
  mustOk(runOrchestrator(['start', '--run', runDir], workdir), 'start');

  return { root, workdir, runDir };
}

function invokeRole(ctx, role, round) {
  const result = runOrchestrator(
    ['invoke', '--run', ctx.runDir, '--role', role, '--round', String(round), '--foreground'],
    ctx.workdir,
  );
  mustOk(result, `invoke ${role} round ${round}`);
  return result.json;
}

function recordRole(ctx, role, round) {
  const command = role === 'implementer' ? 'record-implementation' : 'record-review';
  return mustOk(
    runOrchestrator([command, '--run', ctx.runDir, '--round', String(round)], ctx.workdir),
    `${command} round ${round}`,
  );
}

function readState(runDir) {
  return JSON.parse(fs.readFileSync(path.join(runDir, 'state.json'), 'utf8'));
}

function writeAcceptance(ctx) {
  fs.writeFileSync(
    path.join(ctx.runDir, 'acceptance-report.md'),
    '# Acceptance Report\n\nThe mock run passed. The lead re-ran the mock checks and confirmed both acceptance criteria.\n',
    'utf8',
  );
  mustOk(runOrchestrator(['accept', '--run', ctx.runDir], ctx.workdir), 'accept');
  assert(readState(ctx.runDir).phase === 'accepted', 'phase should be accepted');
}

function testHappyPath() {
  const ctx = setupScenario('happy-pass', 'pass');
  invokeRole(ctx, 'implementer', 1);
  recordRole(ctx, 'implementer', 1);

  const reviewPath = path.join(ctx.runDir, 'rounds', 'round-1', 'review.json');
  const review = invokeRole(ctx, 'reviewer', 1);
  assert(review.ok, 'reviewer job should succeed', review);
  const validReview = fs.readFileSync(reviewPath, 'utf8');

  // Reject a FAIL with no issues, then restore the valid review.
  fs.writeFileSync(
    reviewPath,
    JSON.stringify({ verdict: 'fail', summary: 'missing issues', issues: [], checks: [] }),
    'utf8',
  );
  const rejected = runOrchestrator(
    ['record-review', '--run', ctx.runDir, '--round', '1'],
    ctx.workdir,
  );
  assert(rejected.status !== 0, 'record-review should reject a FAIL with no issues', rejected);
  fs.writeFileSync(reviewPath, validReview, 'utf8');

  recordRole(ctx, 'reviewer', 1);
  assert(readState(ctx.runDir).phase === 'review_passed', 'phase should be review_passed');
  writeAcceptance(ctx);
  fs.rmSync(ctx.root, { recursive: true, force: true });
  return 'happy path: implement -> review PASS -> accept';
}

function testOneRework() {
  const ctx = setupScenario('one-rework', 'fail-once');
  invokeRole(ctx, 'implementer', 1);
  recordRole(ctx, 'implementer', 1);
  invokeRole(ctx, 'reviewer', 1);
  recordRole(ctx, 'reviewer', 1);
  let state = readState(ctx.runDir);
  assert(state.phase === 'reworking', 'round 1 FAIL should enter reworking', state);
  assert(state.round === 2, 'round should advance to 2', state);

  invokeRole(ctx, 'implementer', 2);
  recordRole(ctx, 'implementer', 2);
  invokeRole(ctx, 'reviewer', 2);
  recordRole(ctx, 'reviewer', 2);
  state = readState(ctx.runDir);
  assert(state.phase === 'review_passed', 'round 2 PASS should reach review_passed', state);
  assert(state.round === 2, 'round should stay at 2', state);
  writeAcceptance(ctx);
  fs.rmSync(ctx.root, { recursive: true, force: true });
  return 'one rework: FAIL round 1 -> rework -> PASS round 2';
}

function testMaxRounds() {
  const ctx = setupScenario('max-rounds', 'fail-always');
  for (let round = 1; round <= 3; round += 1) {
    invokeRole(ctx, 'implementer', round);
    recordRole(ctx, 'implementer', round);
    invokeRole(ctx, 'reviewer', round);
    recordRole(ctx, 'reviewer', round);
    const state = readState(ctx.runDir);
    if (round < 3) {
      assert(state.phase === 'reworking', `round ${round} FAIL should rework`, state);
      assert(state.round === round + 1, `round should advance after ${round}`, state);
    } else {
      assert(state.phase === 'blocked', 'round 3 FAIL should block', state);
    }
  }
  const overrun = runOrchestrator(
    ['invoke', '--run', ctx.runDir, '--role', 'implementer', '--round', '4', '--foreground'],
    ctx.workdir,
  );
  assert(overrun.status !== 0, 'invoke round 4 should be rejected after block', overrun);
  fs.rmSync(ctx.root, { recursive: true, force: true });
  return 'max rounds: three FAIL reviews -> blocked, round 4 rejected';
}

function testDryRuns() {
  const harnesses = {
    claude: { model: 'sonnet', effort: 'high' },
    codex: { model: 'gpt-6.1-sol', effort: 'max' },
    gemini: { model: 'gemini-3-pro-preview', effort: 'medium' },
    agy: { model: 'gemini-3-pro', effort: 'xhigh' },
  };
  const notes = [];
  for (const [harness, cfg] of Object.entries(harnesses)) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), `general-orchestrator-dry-${harness}-`));
    const workdir = path.join(root, 'workspace');
    fs.mkdirSync(workdir, { recursive: true });
    const init = mustOk(
      runOrchestrator(['init', '--workdir', workdir, '--task', `dry-${harness}`], workdir),
      `${harness} init`,
    );
    fs.writeFileSync(
      path.join(init.runDir, 'brief.md'),
      `# Brief\n\nThis is a dry-run adapter check with enough text to pass validation.\n\n## Acceptance criteria\n1. dry run prints a command.\n`,
      'utf8',
    );
    mustOk(runOrchestrator(['approve-brief', '--run', init.runDir], workdir), `${harness} approve`);
    const rolesFile = path.join(root, 'roles.json');
    fs.writeFileSync(
      rolesFile,
      JSON.stringify(
        {
          implementer: { harness, model: cfg.model, effort: cfg.effort },
          reviewer: { harness: 'mock', model: 'mock', effort: 'high' },
        },
        null,
        2,
      ),
      'utf8',
    );
    mustOk(runOrchestrator(['roles', '--run', init.runDir, '--file', rolesFile], workdir), `${harness} roles`);
    mustOk(runOrchestrator(['start', '--run', init.runDir], workdir), `${harness} start`);
    const dry = mustOk(
      runOrchestrator(
        ['invoke', '--run', init.runDir, '--role', 'implementer', '--round', '1', '--dry-run'],
        workdir,
      ),
      `${harness} dry-run`,
    );
    assert(dry.dryRun === true, `${harness}: expected dryRun=true`, dry);
    assert(dry.command, `${harness}: missing command`, dry);
    assert(Array.isArray(dry.args) && dry.args.length > 0, `${harness}: missing args`, dry);
    if (harness === 'codex') {
      const effortArg = dry.args.find((arg) => String(arg).startsWith('model_reasoning_effort='));
      assert(effortArg && effortArg.includes('xhigh'), 'codex max should map to xhigh', dry);
    }
    notes.push(`${harness}: ${dry.display.slice(0, 120)}...`);
    fs.rmSync(root, { recursive: true, force: true });
  }
  return notes;
}

function testStdoutOnlyReview() {
  const ctx = setupScenario('stdout-only', 'stdout-only');
  invokeRole(ctx, 'implementer', 1);
  recordRole(ctx, 'implementer', 1);
  invokeRole(ctx, 'reviewer', 1);
  const reviewPath = path.join(ctx.runDir, 'rounds', 'round-1', 'review.json');
  const review = JSON.parse(fs.readFileSync(reviewPath, 'utf8'));
  assert(review.verdict === 'pass', 'stdout-only review should be extracted from the final message', review);
  recordRole(ctx, 'reviewer', 1);
  assert(readState(ctx.runDir).phase === 'review_passed', 'stdout-only review should reach review_passed');
  writeAcceptance(ctx);
  fs.rmSync(ctx.root, { recursive: true, force: true });
  return 'stdout-only review: verdict extracted from the final message';
}

function testNoHardTimeoutByDefaultAndOverride() {
  const ctx = setupScenario('timeout-policy', 'pass');
  const state = readState(ctx.runDir);
  assert(state.roles.implementer.timeoutMin === null, 'implementer default timeoutMin should be null', state.roles);
  assert(state.roles.reviewer.timeoutMin === null, 'reviewer default timeoutMin should be null', state.roles);

  const dryUnlimited = mustOk(
    runOrchestrator(
      ['invoke', '--run', ctx.runDir, '--role', 'implementer', '--round', '1', '--timeout', '0', '--dry-run'],
      ctx.workdir,
    ),
    'invoke --timeout 0 --dry-run',
  );
  assert(dryUnlimited.timeoutMin === null, '--timeout 0 should normalize to null', dryUnlimited);

  const dryPositive = mustOk(
    runOrchestrator(
      ['invoke', '--run', ctx.runDir, '--role', 'implementer', '--round', '1', '--timeout', '45', '--dry-run'],
      ctx.workdir,
    ),
    'invoke --timeout 45 --dry-run',
  );
  assert(dryPositive.timeoutMin === 45, '--timeout 45 should set 45', dryPositive);

  fs.rmSync(ctx.root, { recursive: true, force: true });
  return 'timeout policy: default null (no hard kill) and --timeout override';
}

function main() {
  const results = [];
  results.push(testHappyPath());
  results.push(testOneRework());
  results.push(testMaxRounds());
  results.push(testStdoutOnlyReview());
  results.push(testNoHardTimeoutByDefaultAndOverride());
  const dryNotes = testDryRuns();
  process.stdout.write(
    `${JSON.stringify(
      {
        ok: true,
        tests: results,
        dryRuns: dryNotes,
      },
      null,
      2,
    )}\n`,
  );
}

try {
  main();
} catch (error) {
  process.stdout.write(`${JSON.stringify({ ok: false, error: error.message }, null, 2)}\n`);
  process.exitCode = 1;
}
