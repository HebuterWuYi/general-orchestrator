# General Orchestrator

A cross-harness orchestration skill for coding agents. The model you are talking to becomes the
**lead**; it plans with you, then delegates implementation and review to other CLI agents
(Claude Code, Codex, Gemini CLI, or Antigravity `agy`) with per-role model and reasoning-effort
selection.

The lead owns the conversation. The implementer does the work. The reviewer verifies it. The lead
accepts it.

## What it does

- The lead chats with you, writes a task brief, and gets explicit approval before dispatching.
- You choose two roles after the plan is settled:
  - implementation agent: `harness:model:effort`
  - review agent: `harness:model:effort`
- The lead dispatches the implementation, then the review, and routes review findings back to the
  implementer for rework.
- At most **3 complete review-rework cycles**: round 1 is initial implementation + review; rounds
  2–3 are rework + re-review.
- If the third review still fails, the run stops as `blocked` and the lead reports the unresolved
  issues instead of looping forever.
- After a PASS, the lead re-runs the acceptance checks, writes an acceptance report, and reports
  the result to you.

The lead never implements. The reviewer is read-only and never edits source code.

## Supported harnesses

| Harness | Non-interactive invocation | Model / effort |
|---|---|---|
| Claude Code | `claude -p ...` with the prompt on stdin | `--model`, `--effort` |
| Codex | `codex exec ... -` with the prompt on stdin | `-m`, `-c model_reasoning_effort=...` (`max` maps to `xhigh`) |
| Gemini CLI | `gemini -p <launcher>` | `-m`; effort is advisory in 0.34.0 (no native flag) |
| Antigravity (`agy`) | `agy --print=<launcher>` | `--model`, `--effort` |
| Custom | `argsTemplate` placeholders | user-defined |
| Mock | deterministic, for self-tests | none |

Each CLI uses its own authentication and quota. The skill never reads or forwards API keys.

## Requirements

- Node.js 18+
- At least one of: `claude`, `codex`, `gemini`, `agy`
- Claude Code and/or Codex if you want to invoke the skill as a skill

## Install

Clone the repository and link it into the user-level skill directories:

```powershell
git clone https://github.com/HebuterWuYi/general-orchestrator.git
$repo = (Resolve-Path ".\general-orchestrator").Path
New-Item -ItemType SymbolicLink -Path "$HOME\.claude\skills\general-orchestrator" -Target $repo
New-Item -ItemType SymbolicLink -Path "$HOME\.codex\skills\general-orchestrator" -Target $repo
```

Or copy the folder instead of linking it. This is a local, project-independent skill; do not put it
inside a project repository.

## Use

In Claude Code:

```text
/general-orchestrator
```

or simply ask: “Use general-orchestrator to build X in `D:\path\to\project`.”

In Codex:

```text
$general-orchestrator
```

The lead runs `doctor` first, then talks through the task. After the brief is settled it asks for
the two roles. Example reply:

```text
实现=codex:gpt-6.1-sol:high；审查=claude:sonnet:xhigh
```

`doctor` shows the live environment, including Claude alias mappings and the Codex model to prefer.
For example, a Claude `sonnet` alias may resolve to a non-Anthropic provider model.

## Verify

```powershell
node scripts/orchestrator.mjs doctor --json
node scripts/self-test.mjs
```

`self-test.mjs` uses the deterministic mock harness and never calls a real model. It covers:

- happy path: implement → review PASS → accept
- one FAIL → rework → PASS
- three FAIL reviews → blocked, round 4 rejected
- a read-only reviewer whose verdict is extracted from its final message

A real cross-harness smoke test can use a tiny task in a temporary workspace:

```powershell
node scripts/orchestrator.mjs init --workdir <temp-dir> --task smoke
```

## Safety

- Implementer defaults to workspace-write. Network installs or out-of-workspace writes require
  explicit escalation and user consent.
- Reviewer is always read-only: Codex `-s read-only`, Gemini/agy `plan`, Claude without Write/Edit.
- Child workers receive `GENERAL_ORCHESTRATOR_ACTIVE=1` and must not re-enter the lead role.
- Briefs, prompts, reports, and logs must not contain API keys or tokens.

## Layout

```text
general-orchestrator/
├── SKILL.md
├── references/
│   ├── protocol.md
│   ├── role-selection.md
│   └── harness-adapters.md
├── scripts/
│   ├── orchestrator.mjs
│   ├── self-test.mjs
│   └── lib/{adapters,state,util}.mjs
├── assets/
│   ├── brief-template.md
│   ├── implementer-prompt.md
│   ├── reviewer-prompt.md
│   ├── rework-prompt.md
│   └── review-schema.json
└── agents/openai.yaml
```

## 中文快速开始

- 在 Claude Code 里输入 `/general-orchestrator`，或在 Codex 里输入 `$general-orchestrator`。
- 先和主导模型把目标、边界、验收标准聊清楚；方案确认后，它会问实现 Agent 和审查 Agent。
- 回复格式：`实现=codex:gpt-6.1-sol:high；审查=claude:sonnet:xhigh`。
- 审查者始终只读；实现者默认工作区自动；最多 3 轮完整“审核—返修”循环。
- Antigravity 角色需要先 `agy login`；Gemini CLI 需要能访问 Gemini API。
- 运行 `node scripts/self-test.mjs` 可以不花钱验证状态机。
