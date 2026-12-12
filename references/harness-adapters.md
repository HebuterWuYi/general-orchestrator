# Harness 适配器 - 精确参数、权限与排错

所有 Harness 都由 `scripts/lib/adapters.mjs` 构造命令，由 `scripts/orchestrator.mjs`
的监督进程执行。实现者与审查者都通过环境变量 `GENERAL_ORCHESTRATOR_ACTIVE=1` 和
`GENERAL_ORCHESTRATOR_ROLE=...` 标记为 worker。

提示词统一先写到 `prompts/<role>-round-N.md`：

- Claude / Codex：完整提示从 **stdin** 送入。
- Gemini / Antigravity：传一个单行 launcher，要求 worker 读取提示文件。
- custom：按 `promptDelivery` 决定 stdin 或 launcher。

这样避免 Windows 命令行里塞多行大段文本的引号问题。

## Claude Code

可执行文件：`claude`（Windows 通常是 `%APPDATA%\npm\claude.cmd`）。

实现者命令形状：

```text
claude -p
  --permission-mode acceptEdits
  --allowed-tools Read,Write,Edit,Bash,PowerShell,Glob,Grep
  --permission-prompts none
  --model <model>
  --effort <low|medium|high|xhigh|max>
  --output-format json
  --no-session-persistence
  [--max-budget-usd <n>]
```

审查者：

```text
claude -p
  --permission-mode manual
  --allowed-tools Read,Glob,Grep,Bash,PowerShell
  --disallowed-tools Write,Edit
  --permission-prompts none
  --model <model> --effort <e> --output-format json --no-session-persistence
```

- 完整提示写 stdin；`-p` 不带 positional prompt。
- 模型别名由 `~/.claude/settings.json` 的 `ANTHROPIC_DEFAULT_*_MODEL` 决定；`doctor` 会显示映射。
- **模型可用性取决于 provider 渠道**。本机曾出现 `haiku` 别名对应的模型在网关上没有可用渠道，
  `claude -p` 会长时间无输出甚至挂起。若某个别名卡住，换用 `sonnet`/`opus` 等已验证的别名，
  或先手工运行一次 `claude -p "hi" --model <alias>` 确认。
- 审查者是只读工具集：可以读、搜、跑 Bash/PowerShell（含测试），但不能用 Write/Edit 改源码。
  它把 JSON verdict 放在最终消息里，脚本会提取。
- `--permission-prompts none` 防止 headless 卡在确认框；未授权的工具会被拒绝。
- `fullAuto` 会用 `--dangerously-skip-permissions` 替代权限相关参数，只在用户明确同意时使用。
- 嵌套调用：在 Codex 里调用 `claude -p` 是普通子进程；Claude 的认证/配置沿用当前用户环境。

排错：

- `command not found`：确认 `claude` 在 PATH，或 `npm i -g @anthropic-ai/claude-code`。
- 认证失败：先在终端跑一次 `claude -p "hi"` 确认登录/额度。
- 审查者没能写 `review.json`：正常，脚本从最终消息提取；若提取不到，检查日志里是否有完整 JSON。

## Codex

可执行文件：`codex`（Windows 通常是 `%APPDATA%\npm\codex.cmd`）。

实现者命令形状：

```text
codex exec
  --skip-git-repo-check
  --ephemeral
  -C <workdir>
  -m <model>
  -c model_reasoning_effort=<low|medium|high|xhigh>
  --json
  -o <logs/job.last.md>
  -s workspace-write
  [-c sandbox_workspace_write.network_access=true]
  -
```

审查者把 `-s workspace-write` 换成 `-s read-only`，并且 `fullAuto` 被忽略。

- 完整提示从 stdin 送入，末尾的 `-` 表示从 stdin 读 prompt。
- `-o` 保存最后一条消息，便于审查 verdict 提取与排错。
- `--json` 把事件以 JSONL 写到 stdout，进入日志。
- `max` 映射为 `xhigh`（Codex 的有效等级到 xhigh）。
- 模型建议用 `doctor` 的 `suggestedModel`；顶层 `model` 可能是 `codex-auto-review` 之类的特殊模式。
- `--skip-git-repo-check` 允许在非 git 目录工作；`--ephemeral` 不持久化会话。
- `fullAuto` 使用 `--dangerously-bypass-approvals-and-sandbox`，仅限用户明确同意。
- 审查者 `-s read-only` 可能无法跑会写文件的测试；这是故意的安全默认。让审查者在 `checks`
  里注明无法运行，由主导者在验收阶段补跑；不要为了跑测试放开审查者写权限。

排错：

- `codex` 认证：先在终端跑 `codex exec --skip-git-repo-check "reply OK"` 确认。
- 自定义 provider：`~/.codex/config.toml` 的 `model_provider`/`base_url` 由 Codex 自己读取；
  本技能不传 token，也不打印配置。
- 超时：调大 `timeoutMin`；构建/安装可能超过 15 分钟。

## Gemini CLI

可执行文件：`gemini`（Windows 通常是 `%APPDATA%\npm\gemini.cmd`）。

命令形状：

```text
gemini
  -m <model>
  --approval-mode <auto_edit|yolo|plan>
  -o json
  --include-directories <workdir>
  -p "<单行 launcher>"
```

- 提示文件路径写在 launcher 里；Gemini 读取并执行该文件。
- 实现者默认 `auto_edit`；`fullAuto` 用 `yolo`；审查者默认 `plan`（只读）。
- Gemini CLI 0.34.0 没有 `--effort` 参数；effort 只写进 launcher/prompt，作为思考深度提示。
- 审查者如果处于 `plan`，无法写文件；最终消息里的 JSON 会被脚本提取。
- 模型名由用户输入；没有可靠的 headless 模型列表命令。

排错：

- `-p` 的值必须是一个参数；launcher 已压成单行。
- 如果模型名无效，Gemini 会报错；让用户用交互式 `/model` 确认名称。
- 认证：`~/.gemini/settings.json` 里通常是 `gemini-api-key`；先终端跑一次 `gemini -p "hi"`。
- 本机曾出现 `Error when talking to Gemini API ... fetch failed`：CLI 在、但网络/代理到不了
  Gemini API。`doctor` 只能确认 CLI 可用，不能保证网络可用；真实调用失败时看 `logs/<job>.log`，
  按网络问题处理，不要把它误判为审查 FAIL。

## Antigravity CLI（agy）

可执行文件：`agy`（Windows 通常在 `~/.gemini/bin/agy.exe`，也可能不在 PATH）。

命令形状：

```text
agy
  --model <model>
  --effort <none|low|medium|high|xhigh|max>
  --mode <accept-edits|auto|plan>
  --add-dir <workdir>
  --output-format json
  [--dangerously-skip-permissions]
  --print=<单行 launcher>
```

关键点：

- `--print` 的值必须**贴在 flag 上**（`--print=<launcher>`），这是 Antigravity CLI 的语法；
  否则它会把下一个 flag 当成 prompt。
- 实现者默认 `--mode accept-edits`；`fullAuto` 用 `auto` 并加
  `--dangerously-skip-permissions`（需用户同意）。
- 审查者默认 `--mode plan`（只读）；最终消息里的 JSON 会被脚本提取。
- `--effort` 支持 `none/low/medium/high/xhigh/max`。
- `agy models` 需要登录；`doctor` 会检测并提示 `agy login`。
- 未登录时 `agy --print=...` 可能等待登录/超时；先让用户完成登录。

排错：

- `agy models` 返回 “Please sign in”：运行 `agy login`。
- `--print` 解析错误：确认使用 `--print=<launcher>` 而不是 `--print <launcher> --other-flag`。
- 模式不确定：先用 `--dry-run` 看命令，再让用户确认权限。

## Custom Harness

`roles.json` 里的 custom 角色示例：

```json
{
  "harness": "custom",
  "model": "my-model",
  "effort": "high",
  "command": "my-agent-cli",
  "argsTemplate": [
    "--model", "{model}",
    "--effort", "{effort}",
    "--cwd", "{cwd}",
    "--prompt-file", "{prompt_file}",
    "--output", "{output_file}"
  ],
  "promptDelivery": "launcher"
}
```

占位符：`{model} {effort} {cwd} {prompt_file} {output_file} {artifact} {role} {round}`。

- `promptDelivery: "stdin"` 时完整提示从 stdin 送入；否则把 `{prompt_file}` 放进参数。
- 如果模板没有 `{prompt_file}` 且不是 stdin，脚本会把 prompt 文件路径追加为最后一个参数。
- custom 的权限/沙箱由该 CLI 自己决定；本技能只负责构造命令和检查工件。

## Windows 注意事项

- npm 全局命令是 `.cmd` shim；Node 的 `spawn` 通过 `cmd.exe /d /s /c` 调用，并对含空格的
  路径加引号。`doctor` 已在本机验证 `claude.cmd/codex.cmd/gemini.cmd`，`agy.exe` 直接调用。
- 提示内容不放进命令行，避免多行/引号问题；只有 launcher 是单行参数。
- 长任务用 detached 监督进程；不要依赖单次 PowerShell/Bash 调用的超时。
- 杀进程树用 `taskkill /PID <pid> /T /F`；POSIX 用进程组信号。
- 技能文件、prompt、报告都是 UTF-8 无 BOM。Windows PowerShell 5.1 手工查看中文时用
  `Get-Content -Encoding utf8`，否则可能显示乱码；这不影响 Claude/Codex 的技能加载器。

## 不要把配置里的敏感字段带出来

- `~/.claude/settings.json` 可能含 `ANTHROPIC_AUTH_TOKEN`。
- `~/.codex/config.toml` 可能含 `experimental_bearer_token`、`base_url`。
- `doctor` 只读取模型别名、默认模型、effort、provider 名称；不要把整个配置对象序列化输出。
- brief/prompt/报告/日志中不得写入上述字段；需要认证时让各 CLI 自己读配置。
