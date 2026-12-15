# Protocol - 状态机、工件与失败恢复

## 运行目录

```text
<workdir>/.orchestrator/runs/<YYYYMMDD-HHmmss>-<task-slug>/
├── state.json
├── roles.json
├── brief.md
├── acceptance-report.md
├── prompts/
│   ├── implementer-round-1.md
│   ├── implementer-round-2.md
│   ├── reviewer-round-1.md
│   └── ...
├── jobs/
│   ├── implementer-r1-<id>.json
│   ├── implementer-r1-<id>.supervisor.json
│   └── ...
├── logs/
│   ├── implementer-r1-<id>.log
│   ├── implementer-r1-<id>.last.md
│   └── ...
└── rounds/round-N/
    ├── implementer-report.md
    ├── review.json
    └── review.md
```

- `.orchestrator/` 若在 git 仓库中，会写入 `.git/info/exclude`，不碰用户的 `.gitignore`。
- 不要手工改 `state.json` 来跳过流程；用脚本命令，保证历史和轮次一致。

## 状态机

```text
designing
  └─ approve-brief ──> awaiting_roles  (roles 未选)
  └─ roles ──────────> ready           (brief 已批准)
  └─ approve-brief ──> ready           (roles 已选)
ready
  └─ start ──────────> implementing(round=1)
implementing(r)
  └─ record-implementation ──> reviewing(r)
reviewing(r)
  ├─ record-review PASS ─────> review_passed
  ├─ record-review FAIL, r<3 > reworking(r+1)
  └─ record-review FAIL, r=3 > blocked
reworking(r)
  └─ record-implementation ──> reviewing(r)
review_passed
  └─ accept (requires acceptance-report.md) ──> accepted
任意非终态
  └─ block --reason ──> blocked
```

- `state.round` 表示当前审核轮次，范围 1..`maxReviewRounds`（默认 3）。
- 返修时 `state.round` 先加 1，再派发实现者；实现报告与审查文件都落在新的 `round-N` 目录。
- 第 3 轮 FAIL 后 `phase=blocked`；脚本拒绝 `invoke --round 4`。
- Harness 崩了/超时/没写工件，不是一次“审核 FAIL”；修好后重派同一轮，不增加轮次。

## 命令速查

| 命令 | 作用 | 关键参数 |
|---|---|---|
| `doctor` | 探测 Harness、版本、模型、effort、agy 登录 | `--no-probe` 跳过 `agy models` |
| `init` | 创建运行目录、state、brief 模板 | `--workdir --task --title --max-rounds` |
| `approve-brief` | 记录用户已确认 brief | `--run [--brief <file>]` |
| `roles` | 校验并保存两个角色 | `--run --file <json>` 或 `--json` 或分角色 flags |
| `start` | 进入第 1 轮 | `--run` |
| `invoke` | 渲染 prompt、构造命令、启动 job（默认不设硬超时） | `--run --role --round [--timeout <min|0>] [--dry-run] [--foreground]` |
| `wait` | 轮询 job 状态，最多 9 分钟/次 | `--job <file> --max-seconds 540` |
| `status` | 查看 phase/round/jobs/工件 | `--run` |
| `record-implementation` | 校验实现报告，进入 reviewing | `--run --round` |
| `record-review` | 校验 review.json，推进状态 | `--run --round` |
| `accept` | 记录主导者验收 | `--run`（要求 acceptance-report.md） |
| `block` | 主动停止 | `--run --reason` |

`invoke` 默认异步：启动 detached 的 `__run-job` 监督进程后立即返回 `jobFile`。`wait` 的退出码：

- `0`：job `done`。
- `1`：job `failed`。
- `2`：等待超时但 job 仍在跑；再调一次 `wait`。

`invoke --foreground` 会在当前进程里等待；适合 mock、极短审查、调试。真实实现任务优先异步，
避免被单次 shell 超时杀掉。

## 工件契约

### 实现报告 `rounds/round-N/implementer-report.md`

至少包含：

1. What changed
2. Files touched
3. Commands run and results（精确命令 + 结果）
4. Acceptance criteria status（逐条 met / not met / not verified + 证据）
5. Assumptions / deviations
6. Open issues / blockers

`record-implementation` 只检查文件存在且非空（>50 bytes）；内容质量由审查者检查。
`record-implementation` / `record-review` 还会检查该轮最新 job 的状态必须是 `done`，避免重新派发
后误用上一次失败尝试留下的旧报告/旧审查。

### 审查 JSON `rounds/round-N/review.json`

```json
{
  "verdict": "pass",
  "summary": "...",
  "issues": [],
  "checks": [
    { "command": "npm test", "result": "pass", "summary": "..." }
  ]
}
```

FAIL 时 `issues` 必须非空，且每条包含 `problem` 和 `required_fix`（或 `suggested_fix`/`fix`）。
`record-review` 会拒绝不含 issues 的 FAIL。

### 审查者的只读沙箱问题

审查者可能在 Codex `-s read-only`、Gemini/agy `plan` 模式下无法写文件。因此：

- 审查 prompt 要求**最终消息**带一个 ```json 代码块；
- 监督进程在 job 结束后，如果 `review.json` 不存在或不合法，会从 `logs/*.last.md` 与
  `logs/*.log` 中提取最后一个带 `verdict` 的 JSON 对象，写入 `review.json` 并生成 `review.md`；
- 如果提取不到，job 标记 failed，主导者要检查审查者最终消息/调整角色后重派同一轮。

这样审查者可以严格只读，同时仍能交付结构化结论。

## Job 生命周期

`job.json` 关键字段：

```json
{
  "jobId": "implementer-r1-ab12cd34",
  "role": "implementer",
  "round": 1,
  "harness": "codex",
  "model": "gpt-6.1-sol",
  "effort": "high",
  "timeoutMin": 30,
  "command": "C:\\...\\codex.cmd",
  "args": ["exec", "..."],
  "stdinFile": ".../prompts/implementer-round-1.md",
  "expectedArtifact": ".../rounds/round-1/implementer-report.md",
  "logFile": ".../logs/implementer-r1-....log",
  "status": "running|done|failed",
  "pid": 1234,
  "exitCode": 0,
  "reason": null
}
```

监督进程负责：启动 worker、把 stdout/stderr 写日志、超时杀进程树、检查工件、更新状态。
`wait` 还会检测“进程已死但状态没更新”的僵死 job 并标记 failed。

## 失败与恢复

| 现象 | 判断 | 处理 |
|---|---|---|
| `doctor` 显示 missing | CLI 未装/不在 PATH | 让用户安装，或改用已装 Harness |
| `agy` 未登录 | `authenticated=false` | 让用户 `agy login`；其它角色不受影响 |
| `invoke` 立刻失败 | 命令/模型名/权限错误 | 看错误，修 `roles.json`，重派同一轮 |
| `wait` 返回 failed | 看 `logFile` 尾部 | auth/额度问题交给用户；超时调大 `timeoutMin`；工件缺失检查 prompt |
| 实现者提问 | 日志里有问题 | 主导者问用户，更新 brief，重派同一轮 |
| 审查 FAIL | `phase=reworking` | 把 `review.json` 交实现者返修，进入下一轮 |
| 第 3 轮 FAIL | `phase=blocked` | 汇报未解决问题，问用户是否新开 run/改方案 |
| 审查 JSON 不合法 | `record-review` 报错 | 让审查者重写最终消息；或检查提取逻辑 |

## 安全边界

- 主导者只做编排、检查和验收；不在工作区里替实现者改代码。
- 审查者提示词明确禁止改源码；默认只读沙箱。
- 子进程带 `GENERAL_ORCHESTRATOR_ACTIVE=1`、`GENERAL_ORCHESTRATOR_ROLE=...`；worker prompt 明确
  禁止再次调用本技能。
- 不把配置里的 token、base_url 写进 brief/prompt/日志；`doctor` 只提取模型相关字段。
