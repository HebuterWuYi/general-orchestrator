---
name: general-orchestrator
description: Cross-harness multi-agent orchestration for a lead model, an implementation agent, and a review agent. Use when the user wants Claude Code, Codex, Gemini CLI, or Antigravity (agy) to implement and review each other's work, with per-role model and reasoning-effort selection, up to 3 review-rework rounds, and lead acceptance. Chinese triggers include 跨模型/跨Harness编排, 让 Codex 实现、Claude 审查, 让 Claude 实现、Codex 审查, 多模型协作, 实现+审查流水线, 指定模型和思考强度, 用别的模型实现/审查. This is a local, project-independent skill: never hardcode a project path.
---

# General Orchestrator（通用跨 Harness 编排）

> Maintenance note: this file is UTF-8 without BOM. If you inspect it with Windows PowerShell 5.1,
> use `Get-Content -Encoding utf8`; otherwise non-ASCII text may look garbled. The Claude/Codex skill
> loaders read it as UTF-8.

本技能是**本机通用技能**，不绑定任何项目。它把当前模型变成“主导者”，把实现与审查派给
Claude Code、Codex、Gemini CLI、Antigravity（`agy`）里的模型；工作目录由用户每次指定。

安装位置：把本目录放到 `~/.claude/skills/general-orchestrator` 或
`~/.codex/skills/general-orchestrator` 即可（本机源码在 `~/.cc-switch/skills`，再链接到两个
入口）。辅助脚本需要 Node 18+；不依赖 Python 或第三方 npm 包。

## 三个角色

- **主导者（你，当前模型）**：与用户对话、澄清需求、写方案与任务书、选择角色、派发、监控、
  验收、汇报。**不直接写实现代码**。
- **实现 Agent**：在用户指定的工作区里做代码实现、构建安装、测试、工具调用、仿真等，并写实现报告。
- **审查 Agent**：只读审查，检查实际改动并尽量复跑验证命令；**不改源码**；输出 PASS/FAIL 与问题清单。

审查意见由主导者原样转交实现者；审查者不直接改代码。最多 **3 轮完整“审核—返修”循环**
（第 1 轮=初次实现+审核，第 2、3 轮=返修+复审）。

## 何时使用

- 用户希望一个模型主导对话与方案，另一个模型实现，第三个模型审查。
- 用户希望跨 Harness 指定模型与思考强度，例如 Codex 里的 GPT 实现、Claude Code 里的
  DeepSeek/Claude 审查，或反过来/打乱顺序。
- 用户明确说“让 X 实现、Y 审查”“多模型协作”“跨模型编排”“用别的模型做这个任务”。

不适用：用户只想在当前会话里完成一个小改动；用户没有指定工作区；用户要求无限自动循环或
无人监督地修改工作区之外的内容。

## 铁律

1. **先探测，再编排**：开始前运行 `doctor`，不要把模型名、Harness 可用性写死。
2. **先方案，后派发**：brief 必须由用户明确确认；未确认不得 `start`。
3. **主导者不实现**：不要自己改实现代码来“帮忙”。实现交给实现 Agent。
4. **审查者不改源码**：审查者只读、可跑验证命令；返回结构化 verdict。
5. **审查意见原样转交**：主导者把 `review.json` 的 issues 交给实现者返修，不擅自弱化。
6. **最多 3 轮完整循环**：第 3 轮审核仍 FAIL 就停，向用户汇报并询问下一步，禁止静默续轮。
7. **工件落盘**：每一轮必须有实现报告与审查 JSON；没有工件视为该 Agent 失败。
8. **不泄漏密钥**：brief、prompt、报告、日志里不得写 API key/token/密码；不要回显
   `~/.claude/settings.json`、`~/.codex/config.toml` 等配置里的敏感字段。
9. **递归防护**：子进程会带 `GENERAL_ORCHESTRATOR_ACTIVE=1`。看到它时你只是 worker，
   绝不能再当主导者、再调用本技能或再派生别的 AI Harness。

## 快速开始

先确定技能根目录（本 SKILL.md 所在目录）。在 Claude/Codex 用户级安装时通常是：

```powershell
$SKILL = if (Test-Path "$HOME\.claude\skills\general-orchestrator\SKILL.md") {
  "$HOME\.claude\skills\general-orchestrator"
} else {
  "$HOME\.codex\skills\general-orchestrator"
}
```

macOS/Linux 用对应的 shell 变量即可：

```bash
SKILL="$HOME/.claude/skills/general-orchestrator"
```

所有命令都通过同一个 Node 脚本执行（需要 Node 18+）：

```powershell
node "$SKILL\scripts\orchestrator.mjs" doctor --json
```

`doctor` 会返回各 Harness 的可用性、版本、默认模型、可选模型与 effort 支持。先把它展示给用户，
再开始对话。

## 六阶段流程

### 1. 对话与设计

- 与用户澄清目标、边界、验收标准、环境与命令。
- 把方案写成 `<runDir>/brief.md`（模板：`$SKILL\assets\brief-template.md`）。
- brief 至少包含：Goal、Scope、Non-goals、Deliverables、可验证的 Acceptance criteria、
  Environment and commands、Constraints。
- 向用户复述方案，得到明确“开始/确认”后再 `approve-brief`。

### 2. 创建运行目录

```powershell
node "$SKILL\scripts\orchestrator.mjs" init --workdir "<项目绝对路径>" --task "<短任务名>" --title "<标题>"
```

从输出里记下 `runDir`。后续所有命令都用它。运行目录在 `<workdir>\.orchestrator\runs\...`，
脚本会尽量把它加入该 git 仓库的 `.git/info/exclude`（不改用户 `.gitignore`）。

### 3. 角色选择（方案敲定后）

用 `doctor --json` 的结果给用户展示候选，然后问：

```text
实现 Agent：harness:model:effort
审查 Agent：harness:model:effort
例如：实现=codex:gpt-6.1-sol:high；审查=claude:sonnet:xhigh
```

- Claude 别名可用 `sonnet/opus/fable/haiku`；`doctor` 会显示它们实际映射到什么模型。
- Codex 优先用 `doctor` 里的 `suggestedModel`（例如 `gpt-6.1-sol`），不要用顶层的
  `codex-auto-review` 作为工作模型。
- Antigravity 需要先 `agy login`；未登录时 `doctor` 会提示。
- Gemini CLI 没有模型列表/effort 参数，让用户输入模型名，effort 会写进提示。
- 推荐审查者与实现者不同 Harness/模型；相同也可用，但会提示独立性下降。

把选择写成 `roles.json`，例如：

```json
{
  "implementer": {
    "harness": "codex",
    "model": "gpt-6.1-sol",
    "effort": "high",
    "sandbox": "workspace-write",
    "fullAuto": false,
    "network": false,
    "timeoutMin": null
  },
  "reviewer": {
    "harness": "claude",
    "model": "sonnet",
    "effort": "xhigh",
    "sandbox": "read-only",
    "timeoutMin": null
  }
}
```

```powershell
node "$SKILL\scripts\orchestrator.mjs" roles --run "<runDir>" --file "<roles.json>"
```

### 4. 审批 brief、启动

```powershell
node "$SKILL\scripts\orchestrator.mjs" approve-brief --run "<runDir>"
node "$SKILL\scripts\orchestrator.mjs" start --run "<runDir>"
```

`approve-brief` 会拒绝仍含模板占位符或过短的 brief。

### 5. 实现 → 审查 → 返修循环

每轮：

```powershell
# 实现（round 1；返修时 round 用当前 state.round）
node "$SKILL\scripts\orchestrator.mjs" invoke --run "<runDir>" --role implementer --round 1
# 输出里有 jobFile；轮询直到 done/failed（exit 2 表示还在跑，继续 wait）
node "$SKILL\scripts\orchestrator.mjs" wait --job "<jobFile>" --max-seconds 540
node "$SKILL\scripts\orchestrator.mjs" record-implementation --run "<runDir>" --round 1

# 审查
node "$SKILL\scripts\orchestrator.mjs" invoke --run "<runDir>" --role reviewer --round 1
node "$SKILL\scripts\orchestrator.mjs" wait --job "<jobFile>" --max-seconds 540
node "$SKILL\scripts\orchestrator.mjs" record-review --run "<runDir>" --round 1
```

`record-review` 之后看返回的 `phase`：

- `review_passed` → 进入验收。
- `reworking` → 实现者按 `rounds/round-N/review.json` 的 issues 返修；用新的
  `state.round` 再走一遍“实现 → 审查”。
- `blocked` → 第 3 轮仍 FAIL，停止并问用户。

`invoke` 默认异步：它启动一个 detached 监督进程并立刻返回；在 Windows 环境下若子进程树易被短命 shell 回收，可使用 `--foreground` 在长运行任务里执行。默认 **不设置硬超时**（`timeoutMin: null` 或 `0`；也可用 `invoke --timeout 0` 单次覆盖），绝不因为耗时长就强杀仍在正常推进的实现者或审查者。

#### 主导者轮询与异常唤醒规则（必守）

- **不设审查/实现硬超时**：除非用户显式要求限时，否则保持 `timeoutMin: null`（关闭墙钟强杀）。
- **超 30 分钟后每 15 分钟轮询进展**：派发后若超过 **30 分钟** 仍未完成，主导者每间隔 **15 分钟** 主动检查一次 `status --run <runDir>` / `wait --job <jobFile>` 或日志文件尾部（关注 `progress.alive`、`logUpdatedAt`、`logIdleSec`）。只要 worker 仍在活跃推进，就继续等待直到任务自然完成，绝不误杀。
- **中断自动唤醒**：若轮询或返回结果发现 worker 因网络断连（如 `ECONNRESET`）、进程意外退出或崩溃而中断且未产出合法工件（此时脚本不会从残缺日志误抽旧 `review.json`），主导者应先检查现场保留的已完成进度、必要时写入断点续接说明，然后**自动重新唤醒**同一轮次继续完成（不计入审查返修轮次；同轮连续异常自动唤醒上限建议为 3 次，超过上限则停止并向用户报告根因）。

### 6. 验收与汇报

只有审查 PASS 后，主导者才做验收：

- 自己复跑 brief 里的关键验收命令，检查实际改动与验收标准。
- 写 `<runDir>/acceptance-report.md`（结果、证据、轮次、剩余风险）。
- `node "$SKILL\scripts\orchestrator.mjs" accept --run "<runDir>"`
- 向用户汇报：做了什么、改了哪些文件、验证命令与结果、审查轮次、剩余风险/后续建议。

## 状态与工件

运行目录结构：

```text
.orchestrator/runs/<时间>-<任务>/
├── state.json                 # phase/round/roles/历史
├── roles.json
├── brief.md
├── prompts/
├── jobs/
├── logs/
├── rounds/round-N/
│   ├── implementer-report.md
│   ├── review.json
│   └── review.md
└── acceptance-report.md
```

状态机：`designing → awaiting_roles → ready → implementing(1) → reviewing(1) →
reworking(2) → reviewing(2) → reworking(3) → reviewing(3) → review_passed → accepted | blocked`。

- 第 3 轮 FAIL 会直接 `blocked`；`invoke --round 4` 会被拒绝。
- 审查者可能处于只读沙箱，无法写文件；它的**最终消息**必须包含 JSON verdict，
  脚本会从日志/最终消息里提取并写入 `review.json`。因此审查 prompt 强调“最终消息带 JSON”。
- 实现报告缺失、审查 JSON 缺失/不合法、worker 退出码非 0、超时，都算该 job 失败；
  修好命令/权限后重派同一轮，不要把它算成一次审查返修。

## 失败处理

- **Harness 未安装/未登录/网络不可达**：未安装/未登录由 `doctor` 标明；网络/provider 不可达
  只能在真实调用失败的 `logs/<job>.log` 里发现。告诉用户装/登录/修网络，不要换掉用户选定的
  角色。例如 Gemini CLI 可能因网络代理报 `fetch failed`。
- **命令失败/意外中断**：读 `logs/<job>.log` 的尾部；auth 问题让用户处理；网络瞬断（如 `ECONNRESET`）或进程异常中断但现场已有进展时，整理断点说明后自动重新唤醒同一轮（不计入审查返修轮次，连续异常最多自动唤醒 3 次）。如需临时关闭或调整旧 run 的超时，直接传 `invoke --timeout 0`（无硬超时）或正数分钟。
- **实现者提问**：worker 被要求不要提问；如果日志里出现阻塞问题，主导者问用户，更新
  brief 后重派同一轮（还没 record 的情况下）。
- **审查 FAIL**：把 `review.json` 原样交给实现者；不要自己改代码，也不要替审查者降低标准。
- **3 轮仍 FAIL**：`blocked`；把未解决问题、轮次、证据汇报给用户，询问是否新建一个
  `--max-rounds` 更大的 run、改方案，或换角色。不要静默继续。
- **审查者无法验证**：让它把无法运行的检查写进 `checks`；主导者在验收时补跑，并在
  最终汇报里标明剩余风险。

## 权限与安全

- 默认实现者“工作区自动”：可读写项目、跑构建/测试；需要联网安装或越界写入时，主导者先问用户，
  再在 `roles.json` 里设 `"network": true` 或 `"fullAuto": true` 后重派。
- 审查者始终只读：Codex `-s read-only`、Gemini/agy `plan`、Claude 禁用 Write/Edit；
  `reviewer.sandbox` / `reviewer.toolMode` 会被强制为只读。若审查需要跑会写构建产物的测试，
  让审查者在 `checks` 里注明无法运行，由主导者在验收阶段补跑，不要为了跑测试放开审查者写权限。
- `fullAuto` 只对实现者生效；审查者始终按只读处理。
- 不要把 `~/.claude/settings.json`、`~/.codex/config.toml` 里的 token、base_url 等原样贴给
  用户或写进 brief/报告/日志。

## 参考

- 状态机、命令、工件契约、失败恢复：`references/protocol.md`
- 角色选择、doctor 字段、effort 映射、roles.json：`references/role-selection.md`
- 四个 Harness 的精确参数、权限、Windows 排错：`references/harness-adapters.md`

## 不要做

- 不要在 brief 未确认时派发实现。
- 不要让实现者审查自己的同一轮工作；不要让审查者改源码。
- 不要在 3 轮上限后继续自动返修。
- 不要把本技能复制进某个项目仓库；它是用户级通用技能。
