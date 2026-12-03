# dsh-session-turn-guard

[English](./README.md) | **简体中文**

给 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（DSH）的「会话轮次保护」插件。

有些 OpenAI-Responses 网关（尤其是 Codex 风格的代理）按**每会话模型回复数**硬限流，超了直接 400：

```json
{"code":"session_turn_limit_exceeded",
 "message":"This conversation has reached 100 model turns. Run /compact to continue with a summarized context, or /new to start a new session."}
```

DSH 里 `/compact` 能压，但会话本身还是会撞到硬边界；直接 `/new` 又丢光上下文。本插件取中间路线：
**到设定的回复轮数时，先让模型压缩/总结当前工作，再新开一个会话并把摘要交接过去。**

## 它做什么

每次提交 `turn/end` 时，插件通过 `sessionStats` 投影读本会话的「模型已回复轮数」（`step/end` 计数，
与网关计的是同一个单位）。当距上次交接的轮数达到阈值、且路由命中受保护的 provider/model 名单时：

1. 等 agent 空闲，调 `ctx.compaction.compactNow()` —— 摘要由模型自己写（`compaction/summary`）；
2. 用 `ctx.sessionController.create()` 新开会话，沿用同 `cwd`、同 agent preset；
3. 把旧会话的 model selection（`provider` / `model` / `reasoningEffort`）复制过去；
4. 把摘要作为新会话的第一条消息发出（`agent.followup()`，同时唤醒驱动）。

旧会话保持「已压缩」状态可继续用，新会话计数从 0 开始。

## 安装

包分两半：宿主半身 `lib/index.js`，浏览器半身 `client.js`（设置页）。除 `@deepseek-ai/schemastery`
（配置 schema）外只用宿主服务。

> 需要 profile 组合了 `compaction-basic`、`session-stats`、`commands`，Web 设置页还需要
> `session-controller`。官方的 `web` profile 都有。

**1. 把包放进 profile**

```powershell
$profile = Join-Path $env:DSH_HOME 'profiles\web'
New-Item -ItemType Directory -Force "$profile\node_modules\dsh-session-turn-guard" | Out-Null
Copy-Item .\* "$profile\node_modules\dsh-session-turn-guard" -Recurse -Force
```

**2. 在 profile 的 patch 层插入条目**

追加到 `$env:DSH_HOME/profiles/web/cordis.patch.yml`：

```yaml
- insert:
    - id: session-turn-guard
      name: dsh-session-turn-guard
      config:
        enabled: true
        # 逗号分隔；留空表示不保护任何 provider
        providers: 'my-gateway'
        # 逗号分隔模型 id；留空表示这些 provider 下的所有模型
        models: ''
        # 本会话模型回复多少轮后开始总结并交接
        thresholdSteps: 90
        mode: compact-and-new-session
        maxRotationsPerSession: 1
```

`scripts/install.ps1` 会做这两步（幂等）：

```powershell
pwsh -File .\scripts\install.ps1 -Profile web
```

profile 的用户 patch 层是热重载的，宿主半身不需要重启就生效；**浏览器半身要重启一次 `dsh`**
（再刷新页面），因为客户端模块清单是启动时扫描的。

验证宿主半身已挂载：

```powershell
Get-Content (Join-Path $env:DSH_HOME 'dsh-session-turn-guard\trace.jsonl') -Tail 3
# {"time":"...","kind":"armed","providers":["my-gateway"],...}
```

## 设置页

`设置 → 插件 → 会话轮次保护`：

| 字段 | 配置键 | 含义 |
| --- | --- | --- |
| 受保护的 provider | `providers` | provider 路由 id，逗号分隔 |
| 受保护的模型 | `models` | 模型 id，逗号分隔；留空 = 该 provider 下全部模型 |
| 触发轮数 | `thresholdSteps` | 本会话模型回复多少轮后交接 |
| 触发动作 | `mode` | `compact-and-new-session` / `compact` / `new-session` |
| 单会话交接次数 | `maxRotationsPerSession` | 一个会话最多自动交接几次 |

这些字段在 schema 里标了 `.volatile()`，所以可以热改：保存走 `fiber.resolveConfig()`，运行中的插件
直接读到新值，不重挂。名单用逗号文本而不是多选框，是因为通用设置表单只提供文本/数字控件。

## `/turn-guard` 命令

- `/turn-guard` 或 `status`：路由、回复轮数、阈值、已交接次数、模式、演练状态。
- `/turn-guard check`：下一轮会不会触发（不改任何东西）。
- `/turn-guard now`：立刻压缩 + 交接。
- `/turn-guard dry on|off`：本进程内演练，只写 trace。

## 配置

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 总开关 |
| `providers` | `''` | 受保护的 provider 路由（逗号分隔） |
| `models` | `''` | 受保护的模型（逗号分隔，留空=全部） |
| `thresholdSteps` | `90` | 触发阈值（模型回复轮数） |
| `mode` | `compact-and-new-session` | `compact-and-new-session` / `compact` / `new-session` |
| `maxRotationsPerSession` | `1` | 单会话自动交接次数上限 |
| `dryRun` | `false` | 只记录，不压缩不开新会话 |
| `skipSubagentSessions` | `true` | 跳过 subagent 会话 |
| `ignoreSessionIds` | `[]` | 跳过的 session id |
| `idleTimeoutMs` | `180000` | 等 agent 空闲的上限 |
| `compactTimeoutMs` | `900000` | 单次压缩超时 |
| `busyRetryDelayMs` | `5000` | 压缩报 busy 时的重试间隔 |
| `maxAttempts` | `12` | 压缩尝试次数 |
| `traceFile` | `''` | JSONL 追踪文件（armed / trigger / compacted / handoff / error） |
| `handoffHeader` / `handoffFooter` | 见代码 | 交接消息的抬头与行为约束 |

## 几个实现要点

- **计数口径**：`sessionStats.steps` 是整条日志的折叠，跨 resume 有效、不受压缩影响，与网关数的东西
  一致。投影不可用时退化为进程内计数。
- **交接的唤醒**：摘要用 `agent.followup()` 投递。`agent.inbox.append()` 只入队、**不唤醒**驱动，
  对空闲 agent 等于静默失败。
- **避免重复交接**：profile 热重载可能让插件 apply 多次，所以「已交接」记账放在 `globalThis` 上的
  共享守卫里，按 session id 去重。
- **失败隔离**：所有路径都包了异常处理，压缩/建会话失败只写日志与 trace；插件是非必需 loader 条目，
  不会拖垮启动；浏览器半身挂了最多少一张卡片。
- **交接不会空手**：压缩确实可能什么都不产出（token meter 无法计价的自定义 provider 路由、或 surface
  里没有可压缩的跨度）。这时插件不再发空摘要，而是用自己滚动保存的「最近 8 条用户请求 + 3 条助手回复
  片段」作为兜底，并在 trace 里记 `compact-skip` 与原因（`no-range`、`error:<message>`）。
- **留在原 workspace**：新会话用「已包含旧会话的 workspace」的 `workspaceId` 创建，因此会落在同一个分组里，
  而不是变成一个未分组的 `cwd` 会话；agent preset 照旧沿用。

## 测试

除 `@deepseek-ai/schemastery`、`@deepseek-ai/cordis`（仅开发依赖）外无依赖：

```powershell
npm test
```

- `tests/config-smoke.mjs` —— schema 默认值、覆盖、volatile 标记、非法输入。
- `tests/smoke.mjs` —— 用假 ctx/agent/session 驱动真实事件入口：未到阈值不动、完整交接链路、
  单会话次数上限、两个实例并存只交接一次、非名单 provider 不动、`compact` 模式、`dryRun`、
  `/turn-guard status|check|now`。
- `tests/client-smoke.mjs` —— 浏览器 bundle 注册出恰好一个设置页、5 个字段。
- `tests/cordis.mjs` —— 在真 Cordis 上下文里激活（fiber state 2）并干净卸载。

## 已知边界

- 交接是**新开会话**，Web GUI 当前标签页仍停在旧会话，新会话在侧边栏（自动切标签要客户端导航钩子）。
- 没有 `sessionStats` 投影时，resume 后的计数从 0 开始，触发会比配置晚。
- 改配置只需热重载；改 `client.js` 需要重启 `dsh`。

## License

MIT，见 [LICENSE](./LICENSE)。
