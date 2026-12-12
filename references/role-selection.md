# 角色选择 - 问法、模型发现与 effort 映射

## 时机

用户的需求已经聊清、brief 草稿已经成型后，再问角色。不要一开始就丢一堆模型选项；先把
“要实现什么、验收标准是什么”说清楚，再让用户决定谁来干、谁来审。

## 先跑 doctor

```powershell
node "$SKILL\scripts\orchestrator.mjs" doctor --json
```

关注字段：

- `harnesses.<name>.available` / `version`：是否可用。
- `harnesses.claude.models`：别名与真实模型的映射；例如 `sonnet -> deepseek-v4.1-flash[1m]`
  表示用 `--model sonnet` 实际调用的是该模型。
- `harnesses.codex.defaultModel`：Codex 配置顶层模型，可能是一个特殊模式（如
  `codex-auto-review`）。
- `harnesses.codex.suggestedModel`：真正适合作为工作模型的 slug（通常来自 provider 的
  `default_model` / `[agents] default_subagent_model`）。**角色选择优先用它**。
- `harnesses.codex.models`：`models_cache.json` 与 `cc-switch-model-catalog.json` 合并后的 slug。
  每个模型可能只支持部分 effort（看 `models[].efforts`）；例如只支持 `none/high` 的模型不要选
  `medium/xhigh`，否则 Codex 可能报错。优先从该模型的 `efforts` 里选。
- `harnesses.agy.authenticated` / `models`：Antigravity 需要登录后才能列出模型。
- `harnesses.gemini.models`：通常为空；Gemini CLI 没有模型列表命令，让用户输入。
- `efforts`：统一的努力等级集合。

`doctor` 只读模型相关字段，不应把配置里的 token/base_url 打印出来。

## 怎么问

### Claude Code 里（有结构化提问工具）

分步问，避免一次塞太多：

1. 实现 Agent 用哪个 Harness？`claude / codex / gemini / agy`
2. 实现 Agent 用哪个模型？（从 doctor 列表选，或让用户输入）
3. 实现 Agent 的思考强度？`low / medium / high / xhigh / max`
4. 审查 Agent 用哪个 Harness/模型/强度？

如果用户已经用一句话给出，例如：

```text
实现=codex:gpt-6.1-sol:high；审查=claude:sonnet:xhigh
```

直接解析，不再追问。若用户只说“你决定”，给一个保守推荐：

- 实现：当前可用、代码能力强的 Harness；effort `high`。
- 审查：与实现不同的 Harness/模型；effort `high` 或 `xhigh`。
- 权限：实现 `workspace-write`，审查 `read-only`。

### Codex 里（没有 Claude 的 AskUserQuestion）

用编号表格让用户一行回复：

```text
请选择两个角色（直接回两行即可）：
实现 Agent
  1) codex:gpt-6.1-sol:high
  2) claude:sonnet:high
  3) agy:<模型>:high
  4) 自定义：harness:model:effort
审查 Agent
  1) claude:sonnet:xhigh
  2) codex:<另一个模型>:high
  3) agy:<模型>:high
  4) 自定义：harness:model:effort
```

## effort 映射

统一等级：`low | medium | high | xhigh | max`。

| Harness | 原生参数 | 映射 / 说明 |
|---|---|---|
| Claude Code | `--effort` | 原样传 `low/medium/high/xhigh/max` |
| Codex | `-c model_reasoning_effort=...` | 支持 `low/medium/high/xhigh`；`max` 映射为 `xhigh` |
| Antigravity (`agy`) | `--effort` | 支持 `none/low/medium/high/xhigh/max`；角色只用五档 |
| Gemini CLI | 无 | 写进 prompt 的 “Reasoning effort target”，仅作提示；模型选择比 effort 更重要 |
| custom | 模板 `{effort}` | 由命令模板决定 |

## roles.json

最小形式：

```json
{
  "implementer": { "harness": "codex", "model": "gpt-6.1-sol", "effort": "high" },
  "reviewer": { "harness": "claude", "model": "sonnet", "effort": "xhigh" }
}
```

完整字段：

| 字段 | 适用 | 说明 |
|---|---|---|
| `harness` | 两者 | `claude / codex / gemini / agy / custom / mock`；`antigravity` 会映射为 `agy` |
| `model` | 两者 | Claude 可用别名；Codex 用 slug；agy/Gemini 按用户输入；custom 传到模板 |
| `effort` | 两者 | 五档之一 |
| `sandbox` | 实现 | `workspace-write`（默认）/ `read-only` / `danger-full-access`；审查者强制 `read-only` |
| `fullAuto` | 实现 | 跳过权限确认；默认 `false`。审查者忽略 |
| `network` | 实现 | Codex `workspace-write` 下允许网络；默认 `false` |
| `timeoutMin` | 两者 | 默认实现 30、审查 15 分钟 |
| `extraArgs` | 两者 | 追加到命令的额外参数数组；谨慎使用 |
| `toolMode` | 仅实现 | 覆盖默认模式：Gemini `auto_edit/yolo`；agy `accept-edits/auto`；审查者强制只读 |
| `maxBudgetUsd` | Claude | 可选，传给 `--max-budget-usd` |
| `mockBehavior` | mock | `pass / fail-once / fail-always / stdout-only / missing` |
| `command` | custom | 可执行文件或命令名 |
| `argsTemplate` | custom | 参数数组，支持 `{model} {effort} {cwd} {prompt_file} {output_file} {artifact} {role} {round}` |
| `promptDelivery` | custom | `stdin` 或 `launcher`（默认） |

## 独立性

- 推荐实现与审查使用**不同 Harness 或不同模型**，减少同源盲区。
- 相同 harness+model 不禁止，但 `roles` 会返回 warning；向用户说明后再继续。
- 审查者不应是实现者的同一会话；本技能每次 `invoke` 都启动新的 CLI 会话。

## 默认推荐

| 场景 | 实现 | 审查 |
|---|---|---|
| 通用代码任务 | Codex `suggestedModel`，`high` | Claude `sonnet`（可能是 DeepSeek）或 `opus`，`xhigh` |
| 以 Claude 生态为主 | Claude `sonnet/opus`，`high` | Codex `suggestedModel`，`xhigh` |
| 以 Gemini 为主 | Antigravity `agy` + 用户指定模型，`high` | Claude/Codex，`xhigh` |
| 只做文档/审阅 | 任一 Harness 的低成本模型 | 另一个 Harness 的强模型 |

这些只是默认建议；用户指定优先。

## 权限建议

- 实现：默认工作区自动（`sandbox=workspace-write`，`fullAuto=false`）。需要 `pip/npm install`、
  访问网络、写工作区外目录时，先问用户，再设 `network=true` 或 `fullAuto=true`。
- 审查：始终只读。Codex 用 `-s read-only`，Gemini/agy 用 `plan`，Claude 禁用 Write/Edit。
  如果审查必须跑会写构建产物的测试，让审查者在 `checks` 里写 `unavailable` 并说明原因，
  由主导者在验收阶段补跑；不要为了跑测试放开审查者的写权限。
- 任何 `fullAuto` 都要用户明确同意；不要默认开。
