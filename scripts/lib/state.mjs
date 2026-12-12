import fs from 'node:fs';
import path from 'node:path';
import { ensureDir, nowIso, readJson, writeJson } from './util.mjs';

export const PHASES = [
  'designing',
  'awaiting_roles',
  'ready',
  'implementing',
  'reviewing',
  'reworking',
  'review_passed',
  'accepted',
  'blocked',
  'cancelled',
];

export function createState({ task, title, workdir, runDir, maxReviewRounds = 3 }) {
  const at = nowIso();
  return {
    version: 1,
    task,
    title: title || task,
    workdir,
    runDir,
    phase: 'designing',
    round: 0,
    maxReviewRounds,
    briefApproved: false,
    briefApprovedAt: null,
    roles: null,
    blockedReason: null,
    createdAt: at,
    updatedAt: at,
    history: [{ at, event: 'init', detail: `run created for ${task}` }],
  };
}

export function statePath(runDir) {
  return path.join(runDir, 'state.json');
}

export function rolesPath(runDir) {
  return path.join(runDir, 'roles.json');
}

export function briefPath(runDir) {
  return path.join(runDir, 'brief.md');
}

export function acceptancePath(runDir) {
  return path.join(runDir, 'acceptance-report.md');
}

export function roundDir(runDir, round) {
  return path.join(runDir, 'rounds', `round-${round}`);
}

export function artifactPaths(runDir, round) {
  const dir = roundDir(runDir, round);
  return {
    dir,
    implementerReport: path.join(dir, 'implementer-report.md'),
    reviewJson: path.join(dir, 'review.json'),
    reviewMd: path.join(dir, 'review.md'),
  };
}

export function promptsDir(runDir) {
  return path.join(runDir, 'prompts');
}

export function jobsDir(runDir) {
  return path.join(runDir, 'jobs');
}

export function logsDir(runDir) {
  return path.join(runDir, 'logs');
}

export function ensureRunLayout(runDir) {
  for (const dir of [
    runDir,
    promptsDir(runDir),
    jobsDir(runDir),
    logsDir(runDir),
    path.join(runDir, 'rounds'),
  ]) {
    ensureDir(dir);
  }
}

export function loadState(runDir) {
  const state = readJson(statePath(runDir));
  if (!state) throw new Error(`state.json not found or invalid in ${runDir}`);
  return state;
}

export function saveState(runDir, state) {
  state.updatedAt = nowIso();
  writeJson(statePath(runDir), state);
}

export function addHistory(state, event, detail = '') {
  state.history.push({ at: nowIso(), event, detail });
}

export function setPhase(state, phase, detail = '') {
  if (!PHASES.includes(phase)) throw new Error(`unknown phase: ${phase}`);
  state.phase = phase;
  addHistory(state, `phase:${phase}`, detail);
}

export function assertPhase(state, allowed, action) {
  const list = Array.isArray(allowed) ? allowed : [allowed];
  if (!list.includes(state.phase)) {
    throw new Error(
      `Cannot ${action}: phase is "${state.phase}", expected ${list.map((p) => `"${p}"`).join(' or ')}.`,
    );
  }
}

export function loadRoles(runDir) {
  return readJson(rolesPath(runDir));
}

export function saveRoles(runDir, roles) {
  writeJson(rolesPath(runDir), roles);
}

export function nextAction(state) {
  switch (state.phase) {
    case 'designing':
      return 'Finish the brief, then call approve-brief (roles can be chosen before or after).';
    case 'awaiting_roles':
      return 'Ask the user for implementer and reviewer roles, then call roles --file.';
    case 'ready':
      return 'Call start, then invoke the implementer for round 1.';
    case 'implementing':
      return `Invoke the implementer for round ${state.round}, then call record-implementation.`;
    case 'reviewing':
      return `Invoke the reviewer for round ${state.round}, then call record-review.`;
    case 'reworking':
      return `Invoke the implementer for rework round ${state.round}, then call record-implementation.`;
    case 'review_passed':
      return 'Run lead acceptance checks, write acceptance-report.md, then call accept.';
    case 'accepted':
      return 'Done. Report the acceptance result to the user.';
    case 'blocked':
      return `Stopped: ${state.blockedReason || 'blocked'}. Report to the user and ask how to proceed.`;
    case 'cancelled':
      return 'Run cancelled.';
    default:
      return 'Unknown phase.';
  }
}

export function roundArtifacts(runDir, maxRounds) {
  const rounds = [];
  for (let round = 1; round <= maxRounds; round += 1) {
    const paths = artifactPaths(runDir, round);
    rounds.push({
      round,
      implementerReport: fileExists(paths.implementerReport),
      reviewJson: fileExists(paths.reviewJson),
      reviewMd: fileExists(paths.reviewMd),
    });
  }
  return rounds;
}

function fileExists(file) {
  try {
    return fs.statSync(file).size > 0;
  } catch {
    return false;
  }
}
