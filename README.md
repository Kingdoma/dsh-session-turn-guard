# dsh-session-turn-guard

**English** | [简体中文](./README.zh.md)

A [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH) plugin that keeps a long
session alive when the model provider counts **model replies per conversation** and hard-caps them.

Some OpenAI-Responses gateways (Codex-style proxies in particular) reject a request once a conversation
has seen N assistant replies:

```json
{"code":"session_turn_limit_exceeded",
 "message":"This conversation has reached 100 model turns. Run /compact to continue with a summarized context, or /new to start a new session."}
```

`/compact` exists in DSH, but the session still runs into the same wall, and a fresh session loses all
context. This plugin automates the sane middle ground: **at a configurable reply count it compacts the
session (the model writes the work summary), opens a new session, and seeds it with that summary.**

## What it does

On every committed `turn/end`, the plugin reads the session's model-reply count (`step/end` count, the
same unit the gateway counts) through the `sessionStats` projection. When the count since the last
handoff reaches the threshold, and the session's route matches the watched provider/model list, it:

1. waits for the agent to go idle, then calls `ctx.compaction.compactNow()` — the model summarizes the
   work so far (`compaction/summary`);
2. creates a new session with `ctx.sessionController.create()`, keeping the same `cwd` and agent preset;
3. copies the old session's model selection (`provider` / `model` / `reasoningEffort`) to it;
4. sends the summary as the new session's first message (`agent.followup()`, which also wakes the loop).

The old session is left compacted and usable; the new session starts with a clean counter.

## Install

The plugin ships a host half (`lib/index.js`) and a browser half (`client.js`, the settings page).
It only uses host services, plus `@deepseek-ai/schemastery` for the config schema.

> Requires a DSH profile that composes `compaction-basic`, `session-stats`, `commands` and (for the web
> UI) `session-controller`. The shipped `web` profile has all of them.

**1. Put the package inside the profile**

```powershell
$profile = Join-Path $env:DSH_HOME 'profiles\web'
New-Item -ItemType Directory -Force "$profile\node_modules\dsh-session-turn-guard" | Out-Null
Copy-Item .\* "$profile\node_modules\dsh-session-turn-guard" -Recurse -Force
```

**2. Add the entry to the profile patch layer**

Append to `$env:DSH_HOME/profiles/web/cordis.patch.yml`:

```yaml
- insert:
    - id: session-turn-guard
      name: dsh-session-turn-guard
      config:
        enabled: true
        # comma separated; empty means "protect nothing"
        providers: 'my-gateway'
        # comma separated model ids; empty means "every model of those providers"
        models: ''
        # model replies in this session before it is summarized and handed off
        thresholdSteps: 90
        mode: compact-and-new-session
        maxRotationsPerSession: 1
```

`scripts/install.ps1` does both steps (and is idempotent):

```powershell
pwsh -File .\scripts\install.ps1 -Profile web
```

The user patch layer is hot-reloaded, so the host half arms without restarting. The **browser half needs
one restart** of `dsh` (plus a page reload) because the client module manifest is scanned at boot.

Verify the host half armed:

```powershell
Get-Content (Join-Path $env:DSH_HOME 'dsh-session-turn-guard\trace.jsonl') -Tail 3
# {"time":"...","kind":"armed","providers":["my-gateway"],...}
```

## Settings page

`设置 → 插件 → 会话轮次保护` (Settings → Plugins → Session turn guard) renders a card with:

| Field | Config key | Meaning |
| --- | --- | --- |
| Protected providers | `providers` | provider route ids, comma separated |
| Protected models | `models` | model ids, comma separated, empty = all models of those providers |
| Summarize at | `thresholdSteps` | model replies in this session before the handoff |
| Mode | `mode` | `compact-and-new-session` \| `compact` \| `new-session` |
| Handoffs per session | `maxRotationsPerSession` | how many automatic handoffs one session may perform |

These fields are declared `.volatile()` in the config schema, which is what makes them editable live:
saving goes through `fiber.resolveConfig()` and the running plugin sees the new values without a remount.
The provider/model lists are comma separated text because the shared settings form only ships text and
number fields.

## `/turn-guard` command

`/turn-guard` registers a slash command for verifying the plugin from inside a conversation:

- `/turn-guard` or `status` — route, reply counts, threshold, rotations, mode, dry-run state.
- `/turn-guard check` — would the next `turn/end` trigger? Nothing is changed.
- `/turn-guard now` — compact and hand off immediately.
- `/turn-guard dry on|off` — process-local dry run (logs only).

## Configuration reference

| Key | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | master switch |
| `providers` | `''` | protected provider routes (comma separated) |
| `models` | `''` | protected models (comma separated, empty = all) |
| `thresholdSteps` | `90` | trigger threshold, in model replies |
| `mode` | `compact-and-new-session` | `compact-and-new-session` / `compact` / `new-session` |
| `maxRotationsPerSession` | `1` | automatic handoffs allowed per session |
| `dryRun` | `false` | log only, never compact or create a session |
| `skipSubagentSessions` | `true` | ignore subagent sessions |
| `ignoreSessionIds` | `[]` | session ids to skip |
| `idleTimeoutMs` | `180000` | how long to wait for the agent to go idle |
| `compactTimeoutMs` | `900000` | summarization timeout |
| `busyRetryDelayMs` | `5000` | retry delay when compaction reports `busy` |
| `maxAttempts` | `12` | compaction attempts |
| `traceFile` | `''` | JSONL trace file (armed / trigger / compacted / handoff / error) |
| `handoffHeader` / `handoffFooter` | see code | wording around the handed-off summary |

## How the pieces fit

- **Counting**: `sessionStats.steps` is a whole-log fold, so it survives resume and is not affected by
  compaction, which is exactly what the provider counts. A process-local fallback counter is used when
  the projection is missing.
- **Handoff wake**: the summary is delivered with `agent.followup()`. `agent.inbox.append()` would queue
  the message *without* waking the loop — a silent no-op for an idle agent.
- **Duplicate safety**: profile hot reload can apply the plugin more than once, so the "already handed
  off" bookkeeping lives in a `globalThis`-shared guard keyed by session id.
- **Failure containment**: every path is wrapped; a failed compaction or session creation is logged and
  traced, never thrown at the host. The plugin is a non-required loader entry, so it cannot break boot,
  and a broken browser half only costs the settings card.
- **Never an empty handoff**: compaction can legitimately produce nothing (a provider route the token
  meter cannot price, a surface with no compactable span). Instead of shipping an empty summary, the
  plugin keeps a rolling buffer of the last 8 user prompts and 3 assistant snippets and hands those over,
  and it records `compact-skip` with the reason (`no-range`, `error:<message>`) in the trace file.
- **Same workspace**: the new session is created with the `workspaceId` of the workspace that already
  contains the old session, so it lands in that group rather than in an ungrouped `cwd` session; the
  agent preset is carried over as before.

## Tests

No dependencies beyond `@deepseek-ai/schemastery` and `@deepseek-ai/cordis` (dev only):

```powershell
npm test
```

- `tests/config-smoke.mjs` — schema defaults, overrides, volatile flags, invalid input.
- `tests/smoke.mjs` — fake ctx/agent/session driving the real event entry: below threshold is inert,
  full handoff path, per-session cap, two concurrent instances hand off once, other providers untouched,
  `compact` mode, `dryRun`, `/turn-guard status|check|now`.
- `tests/client-smoke.mjs` — the browser bundle registers exactly one settings page with five fields.
- `tests/cordis.mjs` — the plugin activates (fiber state 2) under a real Cordis context and unloads clean.

## Limitations

- The handoff opens a **new session**; the Web GUI tab stays on the old one. The new session shows up in
  the sidebar (auto-switching tabs would need a client-side navigation hook).
- Without the `sessionStats` projection the fallback counter starts at 0 after a resume, so the threshold
  fires later than configured.
- Changing the config only needs the hot reload; changing `client.js` needs a `dsh` restart.

## License

MIT. See [LICENSE](./LICENSE).
