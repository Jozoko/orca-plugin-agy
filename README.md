# AGY Swarm Bridge (`agy-swarm`)

> **English** | [Русский](./README.ru.md)

**AGY Swarm Bridge** is a native [Orca](https://github.com/orca-hq) plugin (Manifest v2, `trusted-worker` + HTML panel + MCP server) that connects **Google Antigravity (`/swarm`)** multi-agent sessions with Orca's workspace sidebar, terminals, git worktrees, status bar, notifications, and external Codex reviews.

## Key Features

- **Live AGY `/swarm` Dashboard** inside Orca's right sidebar (auto-themed via `--orca-*` tokens in light & dark mode, full English / Russian localization):
  - **Overview**: Displays `plan.json` goals/threads and `view.json` narrator summaries in a safe DOM Plain View, plus a hardened `<iframe sandbox="allow-scripts">` host for custom Narrator `view.html` with strict CSP, payload/rate limits, and 3-second watchdog fallback.
  - **Board**: Incremental tail feed of `board.jsonl` with channel chips, member filters, live search, `Follow` / `Latest` scroll tracking, clickable `#seq` jump citations, `@mention` pills, and unread dividers.
  - **Members & Git**: `added_by` hierarchy tree with status dots, model badges (`neon-xhigh` / `carbon-high`), step/post/unread counts, live activity indicators, safe `Terminal (agy -r)` attachment (automatically disabled while a member is `working`), and inline **Git Worktree Cards**.
  - **Graph**: Interactive deterministic SVG `@mention` topology with `Hide inactive`, `Expand @all`, and full **Time-Travel Replay** (`#1..#head`, `1x/2x/4x`, step back/forward, live preview).
- **Ephemeral `share` / `branch` Git Worktree Bridge**:
  - Cross-platform normalization of AGY Windows/POSIX paths (`/C:/...`, `file:///...`).
  - Live detection of dirty/untracked files, `+ahead` / `-behind` commits, cross-worker **file collisions**, and **unmerged kill-loss risks** before `swarm kill`.
  - Slide-over unified **Diff** inspector with clickable file links into Orca's editor, worktree terminal launcher, safe **`Merge`** / **`Cherry-pick`** (with automatic `--abort` rollback on conflicts), and **Promote to Orca Worktree**.
- **Curated Multi-Model Swarm Presets & External Codex Review**:
  - **Mixed Swarm** (`gemini-4-neon-xhigh` + `gemini-4-carbon-high` + dedicated verifiers + stall monitor + optional `agy-fast` CLI worker bootstrap).
  - **Architecture & Security Review Swarm** and **Parallel Bug Investigation Swarm**.
  - One-click **External Orca Codex Review** (`gpt-6.2-astra` with `xhigh` effort by default; shortcut `Mod+Alt+Shift+R`).
- **Watchdog Status Bar & Deduplicated Notifications**:
  - Persistent status bar indicator (`agy-swarm-status`) with live counts and alert tone.
  - Deduplicated desktop alerts for `429` quota exhaustion, `[stall]`, file collisions, unmerged `share` branches on `[done]` workers, Narrator high-severity alerts, and swarm completion.
- **Standalone Zero-Dependency MCP Server (`agy_swarm_bridge`) + `--cli` Mode**:
  - Contributed to Orca agents (`agy`, Claude Code, Codex, OpenCode) over stdio JSON-RPC (both line-delimited and `Content-Length` framed), plus direct `--cli` invocation for swarm workers.

## Requirements

- **Orca** `>= 1.4.276`
- **Node.js** `>= 22.13.0`
- **Google Antigravity CLI (`agy`)** for running `/swarm` sessions

## Installation

### From Git Repository
```bash
orca plugin install https://github.com/Jozoko/orca-plugin-agy
orca plugin enable Jozoko.agy-swarm --approve # use `local.agy-swarm` when installed from a local path
```

### Local Development
```bash
git clone https://github.com/Jozoko/orca-plugin-agy.git
cd orca-plugin-agy
npm run build:mcp
orca plugin types .
orca plugin dev load .
```

## Commands & Keybindings

| Command ID | Title | Scope | Shortcut |
| --- | --- | --- | --- |
| `agy-swarm.openPanel` | AGY Swarm: Refresh & Update Status | Global | — |
| `agy-swarm.preset.mixedSwarm` | AGY Swarm: Launch Mixed Swarm (Neon XHigh + Carbon High + Reviewers) | Workspace | — |
| `agy-swarm.preset.codeReview` | AGY Swarm: Launch Architecture & Security Review Swarm | Workspace | — |
| `agy-swarm.preset.bugHunt` | AGY Swarm: Launch Parallel Bug Investigation Swarm | Workspace | — |
| `agy-swarm.codexReview` | AGY Swarm: Run External Orca Codex Review (GPT-6.2-Astra XHigh) | Workspace | `Mod+Alt+Shift+R` |
| `agy-swarm.auditWorktrees` | AGY Swarm: Audit Worker Share/Branch Worktrees | Workspace | — |

## Settings

| Setting Key | Type | Default | Description |
| --- | --- | --- | --- |
| `autoSendCoordinatorPrompts` | `boolean` | `false` | Automatically press Enter when sending prompts to the coordinator terminal. When `false`, text is pasted and focused for review. |
| `notificationsLevel` | `enum` (`critical` \| `all` \| `off`) | `"critical"` | Controls which swarm alerts emit Orca desktop notifications. |
| `includeAgyFastBootstrap` | `boolean` | `true` | Embed `agy-fast --cli` guidance and disjoint ownership rules into generated swarm preset prompts. |
| `codexReviewModel` | `string` | `"gpt-6.2-astra"` | Model used for external Orca Codex review launches. |
| `codexReviewEffort` | `enum` (`low` \| `medium` \| `high` \| `xhigh`) | `"xhigh"` | Reasoning effort passed to external Orca Codex reviews. |
| `customWorkerBootstrap` | `string` (multiline) | `""` | Optional extra instructions appended to generated preset prompts and worker briefs. |

## MCP Server (`agy_swarm_bridge`) & CLI Mode

Orca automatically exposes the `agy_swarm_bridge` MCP server via a foreign-cwd-safe bootstrap (auto-provisioned to `~/.gemini/agy-swarm-bridge/mcp-server.mjs` on activation, with installed Orca plugin fallback and zero `process.cwd()` lookups) with 5 tools:

- `swarm_list` — Discover active and historical AGY swarms across `~/.gemini/*/brain/`.
- `swarm_snapshot` — Compact (`<= 16 KB`) roster, board tail, channels, mentions, and attention summary.
- `swarm_worker_transcript` — Tail recent transcript steps, tool calls, and errors for a named swarm member.
- `swarm_worktree_audit` — Audit worker `share`/`branch` git worktrees for dirty files, ahead commits, collisions, and `safeToKillAll`.
- `swarm_brief_builder` — Generate structured worker briefs with auto-detected `agy-fast` paths and ownership rules.

Swarm workers can also invoke the same toolset directly from the shell without MCP overhead:

```bash
node dist/mcp-server.mjs --cli list --json
node dist/mcp-server.mjs --cli snapshot --workspace . --json
node dist/mcp-server.mjs --cli transcript --member worker-name --json
node dist/mcp-server.mjs --cli audit --workspace . --json
```

## Security & Safety Guarantees

- **Zero Shell Injection**: All `git` commands execute via `execFile('git', [...], { windowsHide: true })` with argument arrays only.
- **Safe Remote/WSL Launches**: The `agent.launch.before` hook completes well under 2 seconds and never rewrites WSL (`\\wsl.localhost\`, `\\wsl$\`), SSH (`ssh:`), or `runtime:` launches.
- **Session State Protection**: Refuses `agent.resume` while a swarm member is actively `working`.
- **Safe Git Rollbacks**: `merge` and `cherry-pick` abort cleanly (`--abort`) on conflicts and refuse to run on dirty trees.
- **Hardened UI**: Strict DOM `textContent` rendering (no unescaped `innerHTML` of agent output) and sandboxed narrator iframe (`sandbox="allow-scripts"` only, never `allow-same-origin`).

## Declared Capabilities

`workspace:read`, `workspace:write`, `workspace:create`, `agent:read`, `agent:launch`, `terminal:send`, `notifications:show`, `storage:own`, `settings:own`.

## Verification & Testing

```bash
npm run build:mcp
orca plugin types .
npm run typecheck
npm run validate
npm run test
npm run check
```

## License

[MIT](./LICENSE) © 2026 Jozoko
