# Step 4 plan: the client mod

Agent-only document (no human section, per `~/.claude/user-memory/project-docs-format.md`). The owner's view of progress is BUILD-STATUS.md.
What changed: 2026-11-04 08:35 -06:00: the agent-role stub entries now point at STEP-2-PLAN §3 4j (the mod's agent role) and 4d (G61 at the gate, G433). Created 2026-10-20 11:55 -05:00 by the step 4 planning subagent.

## Orchestrator digest

Scope: DESIGN §16 step 4 ("mod, client role") with BUILD-PLAN's step 4 notes: `/fleet on|off` with the per-project memory, the allowlist guard (SendMessage and ListAgents allowed), `prompt.compose` and `tool.describe`, the `fleet_*` tools with the `fleet_assign` schema, `fleet_unseen` and the parcel tools, attach (cwd, account, kind), detach, re-attach on `/clear`, the `session.compact` hook, wake polling and digests, plus `git push fleet <base>` on `create_task` and the fast-forward after a `build` merge. It also takes the fleetd side those need (wakes, `unseen`, parcels, attach changes), which `LATER_CALLS` assigns to step 4. The band, pane, other `/fleet` commands and toasts are step 6; the agent role is step 2's Anthropic half, planned 2026-11-04 as STEP-2-PLAN §3 4j (kept here as a stub entry). Runs alongside step 2 (BUILD-PLAN): it needs only step 1's socket. Process: BUILD-STATUS "Agent detail". Gaps: §6, G61–G72 (STEP-2-PLAN ends at G60).

**Waits on the `$.prompt.submit` step-0 check:** only 4e's delivery of a digest into a terminal chat. The plugin reference (2.1.299) already says a submit "starts a turn of its own once the session is idle (never folded into a running turn…)"; the open case is a draft the person has typed but not sent. 4e is built on G66's default (defer while `$.prompt.read()` shows a draft) and finished once the check is recorded in SPIKE.md. Everything else proceeds now.

**Other dependencies on other steps:** 4f's push and fast-forward need STEP-2-PLAN 2a (`fleet project add` adds the remote `fleet`) for their end-to-end test; the `ff` wake comes from STEP-2-PLAN 6d (until then a test injects it through F1); `fleet_result` reaches `result`, which STEP-2-PLAN 8c builds (until then fleetd answers 501 with the step, and the tool says so); Haiku digests are step 3 (until then F1's plain renderer, G65).

**Dependency graph** (a ← b means a needs b):
```
4b ← 4a F4        4c ← 4b          4d ← 4b          4e ← 4b F1       4f ← 4b (e2e: STEP-2 2a; ff: F1)
4g ← 4b F2 F3     4h ← 4c 4d 4e 4f 4g                F1, F2, F3, F4, L1 ← nothing (step 1 only)
4c, 4d, 4e, 4f, 4g ← L1 (pure helpers)
```

**Parallel groups:**
- P0 (now): 4a (mod scaffold), L1 (pure helpers and schemas), F1, F2, F3, F4 (fleetd side, disjoint files).
- P1: 4b (after 4a, F4).
- P2: 4c, 4d, 4e, 4f, 4g in parallel (one file each under `mod/hooks/client/`, after 4b; 4e after F1, 4g after F2 and F3).
- P3: 4h, the step's exit (after P2). Critical path: 4a → 4b → 4e → 4h.

**Sub-items** (T = test-writer, I = implementer; C = Claude subagent, `impl` = local `implement`, `scaf` = local `scaffold`):
| # | What | T / I |
|---|---|---|
| 4a | mod scaffold: `plugin.json` userConfig (role client\|agent, socket, account, issue; agent's task, attempt, git), `register.ts` role switch, `$.state` contract, spike code removed | C / C |
| L1 | `mod/hooks/lib/`: tool input schemas (§10), wake and digest formatting, git porcelain parsing, mode keys; `node --test` | C / impl |
| 4b | fleetd client over `$.http.fetch({ socketPath })`; attach on `session.start`, re-attach when the id changes (`turn.start`), detach on `session.end`; 410 → re-attach, 426 → one-line status; the poll timer as liveness | C / C |
| 4c | `fleet_assign`, `fleet_status`, `fleet_result`, `fleet_answer`, `fleet_cancel`, `fleet_retry` as `$.tool.register` tools, `isDeferred: false` | C / C |
| 4d | orchestrator mode: `/fleet on`, `/fleet off`, per-project `$.store`; the allowlist guard; `tool.describe` rewrites; the `prompt.compose` section | C / C |
| 4e | wakes: digests submitted as one batched turn (G66), acked (G67); `session.compact` instructions and the fresh summary after it | C / C |
| 4f | `git push fleet <target>` before `create_task` (G63); the fast-forward on an `ff` wake (DESIGN §4 Merge) | C / C |
| 4g | `fleet_unseen` and the parcel tools: send, list, read, import | C / C |
| F1 | fleetd: wake queue and routing (DESIGN §2), `poll_wakes` returning wakes with ids and taking acks, the plain digest renderer, the `ff` wake kind | C / impl |
| F2 | fleetd: `unseen` (completions, wait messages, parcels) with a per-account seen cursor | C / impl |
| F3 | fleetd: `parcel_send`, `parcel_list`, `parcel_read`, `parcel_import`; caps; the arrival issue (G69) | C / C (import), impl (the other three) |
| F4 | fleetd: attach with `account` optional (resolved from the peer or the issue, G62) and the project's target in the reply (G63) | C / C |
| 4h | exit: `claude plugin validate mod`, `tsc -p mod`, `claude plugin test mod`, and one live interactive run against a dev fleetd (spike rules) | C / orchestrator |

**Who:** mod hooks are Claude's: they are tested only by `claude plugin test`, which a local ESA job cannot run (its sandbox hides HOME, so no `claude`). Local jobs take L1 (pure, `node --test`) and the fleetd handlers F1–F3 from typed stubs beside a Claude-written exemplar (step 1's 6c fan-out). F4 and parcel import are Claude's (the allowlist; git bundles).

**Spike rules for 4h's live run and the `$.prompt.submit` check** (CLAUDE.md): an already-trusted git root, `env -i` plus HOME, PATH, locale, TERM and `XDG_RUNTIME_DIR`, a distinctly named session, `--plugin-dir mod/` and the mod's `socket` pointed at a dev fleetd on `--state-dir`, cleanup with `claude agents --json --all` and `claude stop|rm <id>`, logs under `~/.cache/fleet/spike/`, results in SPIKE.md and DESIGN §13. Needs nothing from the owner (it runs on the owner's own login, as earlier spikes did).

<!-- agents: read the whole file. -->

## 0. Facts found while planning (load-bearing)

- **`mod/` is the spike.** `hooks/register.ts` (196 lines) has roles `client` and `hub`, a tail client (`fleet-tail.js`, deleted with step 1), `fleet:probe` agent types, `session.send` nudges and a `tool.call` guard on `CHAT_ALLOW` plus `mcp__fleet__*`; `plugin.json` has one userConfig field, `role` (`client` | `hub`). Its types are laid (`mod/.claude-plugin/types/claude-code{,-mcp,-tools}`, `tsconfig.json` extends them). The installed engine is 2.1.304; this plan read the plugin-authoring reference of 2.1.299.
- **A mod may span files**: the module "and every file it imports from the plugin" load as ES modules through `import` declarations; a module holding `import()` does not load. `$` is the only way out (no Node). So `mod/hooks/lib/*.ts` with no `$` can also run under `node --test` (type imports from `claude-code` are erased).
- **Tools:** `$.tool.register({ name, description, inputSchema, isDeferred })` lists the tool as `mcp__<plugin>__<name>` (here `mcp__fleet__<name>`), behind ToolSearch unless `isDeferred: false`; it is served by a `tool.call` hook with the matcher `{ tool: 'mcp__fleet__<name>' }`. Register in `session.start` (awaited before the first prompt). Tools cannot be hidden, only denied (`tool.call` → `{ deny }`) and re-described (`tool.describe` → `{ description }`, `isDeferred` movable).
- **`$.prompt.submit`** "Submits a prompt: the event `prompt.submit`, … a turn of its own, once the session is idle"; it resolves as that turn starts; `e.origin` is `{ kind: 'plugin', name }`. `$.prompt.read()` returns the draft and cursor (`{ text: '', cursor: 0 }` with no box). Whether a submit while a draft sits in the box clobbers, queues or interleaves is the open step-0 case.
- **`$.http.fetch(url, { method, headers, body, socketPath })`**: 30 s, non-streaming. Hook budget 10 s, paused while a `$.*` call is in flight; `$.clock.every`/`after` timers run until cancelled or the module reloads; a reload runs `register` and `session.start` again, keeping `$.state` and `$.store` (module variables start over).
- **`session.compact`**: `next({ ...e, instructions })` changes what the summarizer is told; the result is `{ messages, … }` or `{ skip }` (no summary string; the summary is a message). **`session.end`** carries `reason` (`clear` on `/clear`, with no `session.start` after it); the mod re-reads `$.session.id()` on `turn.start` (DESIGN §2).
- **`$.process.run(argv, { cwd, env, stdin, timeoutMs })`** runs a host command as the person (30 s default, 10 min max; stdout capped at 4 MiB). This is how the owner's mod runs `git push fleet <target>` and the fast-forward: as the owner, in the owner's checkout, which `fleet` cannot read (DESIGN §2b).
- **fleetd's socket today** (`fleetd/src/socket/protocol.ts`): `PROTOCOL = 1`; built in: `attach`, `detach`, `poll_wakes` (answers `{ wakes: [] }`); handlers: `status`, `endpoints`, `create_task`, `cancel`, `retry`, `answer`, `approve`, `deny`, `grants`, `revoke`; `LATER_CALLS` answers 501 naming the step: `result`, `guide`, `gc`, `pause`, `resume`, `stop`, `token` (2), `unseen`, `parcel_send`, `parcel_list`, `parcel_read`, `parcel_import` (4). `attach` requires `account` and refuses (403) an account's `unix_user` claiming another account; `kind` is `chat` or `issue:<n>`; it returns `{ attachment, project, protocol, poll_interval_ms }`, `project` from the recorded checkouts, lexically (G33).
- **Store tables ready:** `attachments`, `parcels`, `parcel_items`, `issues` (one per top-level pipeline or standalone key), `issue_events`, `issue_chats`. No wake or seen-cursor table.
- **The issue chat's launch line** (DESIGN §11a) passes `role: client`, `socket`, `issue`, and no account; the issue chat runs as `fleet`, whose uid the allowlist refuses for acting calls but accepts for `attach`, `status`, `create_task` (STEP-1-PLAN 6b).
- **The client is the person's own process**: no fleet-side code reads the owner's tree; the push and the fast-forward happen in the client mod (DESIGN §2b, §4 Merge).

## 1. Layout and seams

```
mod/
  .claude-plugin/plugin.json      userConfig: role (client|agent), socket, account?, issue? ; agent: task, attempt, git
  types/index.d.ts                $.state contract (PluginState.fleet: connection, attachment, mode, wake cursor)
  hooks/hooks.json                { "modules": ["./register.ts"] }
  hooks/register.ts               role switch: client → ./client/index.ts; agent → ./agent/index.ts (stub, item 4 of step 2)
  hooks/client/index.ts           wires the parts below
  hooks/client/socket.ts          call(name, body) over the socket, the envelope, 410 / 426 handling
  hooks/client/attach.ts          attach, re-attach, detach, the poll timer
  hooks/client/tools.ts           fleet_assign … fleet_retry
  hooks/client/mode.ts            /fleet on|off, the guard, tool.describe, prompt.compose
  hooks/client/wakes.ts           digests, acks, session.compact
  hooks/client/git.ts             push before create_task, fast-forward on ff
  hooks/client/parcels.ts         fleet_unseen, parcel tools
  hooks/agent/index.ts            registers nothing yet; built by STEP-2-PLAN 4j (index.ts, stubs.ts, git.ts, lib/agent-schemas.ts)
  hooks/lib/*.ts                  pure: schemas.ts, digest.ts, porcelain.ts, mode-key.ts (no $)
  hooks/**/*.test.ts              claude plugin test mod
  test/lib/*.test.ts              node --test for hooks/lib (run from the repo root)
fleetd/src/socket/handlers/       wakes.ts (F1), unseen.ts (F2), parcels.ts (F3), attach.ts (F4)
fleetd/src/wakes/                 queue.ts route.ts render.ts (F1)
fleetd/src/store/                 wakes.ts seen.ts (+ schema migration; coordinate the number with STEP-2-PLAN 0b's version 2)
```

- **Roles.** `userConfig.role` is `client` or `agent`; `hub` and `worker` are gone. `mod-warden/` stays as a reference until step 2's agent role replaces it (CLAUDE.md layout).
- **One socket client** (`socket.ts`) for every call, so the envelope, protocol and error handling live in one place. Errors reach the model as plain text, never a stack.
- **Mode** is a pure function of `$.store` and the project root (`lib/mode-key.ts`); the guard, `tool.describe` and `prompt.compose` read it, so `/fleet on` takes effect on the next call with no reload.
- **Step 6 seams:** the band and pane read the `$.state` values 4b and 4e write (connection, attachment, project, mode, last status, unseen count). Step 6 adds the components and the other commands; nothing here draws, except `$.ui.status` for a connection problem (G71).
- **Step 2 Anthropic seam:** `hooks/agent/index.ts` is where the `fleet_*` stubs and `fleet_git_*` land: **STEP-2-PLAN §3 4j** (planned 2026-11-04; `registerAgent(on, opts)` beside `registerClient` in `register.ts`, the measured `tool.check` + `tool.call` pattern, G434, G451, G452; `mod-warden/` deleted there). They are listed as `mcp__fleet__fleet_<name>`; fleetd removes that prefix at the gate's entry for the `claude` backend, not only in the classifier (STEP-2-PLAN 4d, G433, which amends G61's last clause).

## 2. Interface sketches

### 2.1 Mod config and state

```jsonc
// plugin.json userConfig
{ "role":    { "type": "string", "default": "client", "options": ["client", "agent"] },
  "socket":  { "type": "string", "default": "" },        // no default (G64): empty means unconfigured; a dev chat names a dev fleetd's
  "account": { "type": "string", "default": "" },        // empty → fleetd resolves it (G62)
  "issue":   { "type": "string", "default": "" },        // set only by the issue-chat launch line
  "task":    { "type": "string", "default": "" }, "attempt": { "type": "string", "default": "" },
  "git":     { "type": "boolean", "default": false } }   // agent role only (step 2)
```

```ts
// types/index.d.ts
interface PluginState { fleet: {
  connection: { state: 'ok' | 'down' | 'protocol' | 'unconfigured'; message?: string };
  attachment: { id: string; sessionId: string; project: string | null; target: string | null } | null;
  mode: boolean;                                   // orchestrator mode for this session's project
  wakes: { lastDelivered: number; deferred: number };
  status: { running: number; queued: number; asks: number; unseen: number } | null } }
```

### 2.2 Socket client and calls (`client/socket.ts`)

```ts
export type CallOk<T> = { ok: true; data: T };
export type CallErr = { ok: false; code: string; message: string };
export async function call<T>($: EngineInterface, name: string, body: Record<string, unknown>): Promise<CallOk<T> | CallErr>;
// adds { attachment } to every call but attach; on 410 re-attaches once and retries; on 426 sets connection 'protocol'.
```

fleetd call shapes added or changed by this step (F1–F4):

```ts
attach  { session_id, cwd, account?, kind, protocol } → { attachment, project, project_target: string | null, protocol, poll_interval_ms }
poll_wakes { ack?: number[], ff_done?: { wake: number; outcome: 'ff' | 'dirty' | 'not-checked-out-moved' | 'diverged'; head?: string }[] }
        → { wakes: Wake[] }
type Wake = { id: number; kind: 'digest'; text: string; roots: number[] }
          | { id: number; kind: 'ff'; project: string; target: string; head: string; checkout: string };
unseen  {} → { items: { id: number; kind: 'completion' | 'wait' | 'parcel'; at: number; text: string; root?: number; parcel?: number }[] }
parcel_send   { to?: string, note: string, items: ParcelItem[] } → { parcel: number }
parcel_list   { box: 'in' | 'out' } → { parcels: { id, from, to, note_preview, items, at, imported }[] }
parcel_read   { parcel: number } → { note, items }          // data, not instructions (DESIGN §3 Parcels)
parcel_import { parcel: number, project: string } → { branch: string }
type ParcelItem = { kind: 'text'; text: string } | { kind: 'link'; url: string }
                | { kind: 'file'; name: string; base64: string } | { kind: 'git'; name: string; bundle_base64: string };
```

### 2.3 Tools (`lib/schemas.ts`, DESIGN §10)

```ts
fleet_assign  { project?, template?: string, task?: string /* agent type */, input: unknown, deps?: number[], priority?: number,
                judge?: 'project' | 'general', max_attempts?: number, rounds?: { test?, review?, qa? }, active_ms?: number }  // → create_task
fleet_status  { root?: number }        fleet_result { task: number }        fleet_answer { question: number, text: string }
fleet_cancel  { id: number }           fleet_retry  { id: number }          fleet_unseen {}
fleet_parcel_send { to?: string, note: string, files?: string[], text?: string, links?: string[], git?: { repo: string, ref: string } }
fleet_parcel_list { box?: 'in' | 'out' } fleet_parcel_read { parcel: number } fleet_parcel_import { parcel: number, project?: string }
```

## 3. Sub-items

Tests rest on the DESIGN sections in brackets. Mod tests are `mod/hooks/**/*.test.ts` (`claude plugin test mod`, `claude-code/testing`), with a fake fleetd answering `$.http.fetch` through the test's hooks; fleetd tests are `fleetd/test/socket/*.test.ts` as in step 1.

**4a. Scaffold and roles.** Files: `mod/.claude-plugin/plugin.json`, `mod/types/index.d.ts`, `mod/hooks/register.ts`, `mod/hooks/client/index.ts`, `mod/hooks/agent/index.ts`, `mod/hooks/register.test.ts`. Depends on nothing.
- `claude plugin validate mod` passes; `tsc -p mod` is clean; no `on('session.start')` registered twice unmatched; every `$` passed to a helper comes from a top-level function (CLAUDE.md working rules).
- role `client` registers the client parts; role `agent` registers none of them (and no guard); an unknown role is refused at load with a message [§2 "One mod codebase, role from userConfig"].
- nothing of the spike remains (no `fleet:probe`, no `session.send`, no tail).

**L1. Pure helpers.** Files: `mod/hooks/lib/{schemas,digest,porcelain,mode-key}.ts`, `test/lib/*.test.ts`. Depends on nothing.
- schemas: §2.3's JSON schemas; `fleet_assign` requires `input` and exactly one of `template` and `task` (the same rule as fleetd's `create_task`) [§10].
- porcelain: `git status --porcelain --untracked-files=no` empty ↔ clean; `git worktree list --porcelain` → the checkouts that have a branch checked out; `rev-parse --abbrev-ref HEAD` handling of a detached HEAD [§4 Merge].
- mode-key: the key is `mode:<git root, else cwd>`; a path is normalized (no trailing slash) (G70).
- digest: wakes batched into one turn text, each prefixed `fleetd:`, newest last, capped at 8 KiB with "and N more (fleet_unseen)" (G65).

**4b. Socket client and attachment lifecycle.** Files: `mod/hooks/client/{socket,attach}.ts`, `mod/hooks/client/attach.test.ts`. Depends on 4a, F4.
- `session.start`: attach with `$.session.id()`, the cwd, `account` from userConfig (omitted when empty, G62), `kind` `chat` or `issue:<issue>`, `protocol: 1`; the reply's project and target land in `$.state`; then a `$.clock.every(poll_interval_ms)` poll of `poll_wakes` [§2 chat sessions; §11 channel 1].
- `/clear`: `session.end` with `reason: 'clear'` detaches; the next `turn.start` sees a new id and attaches again (a new attachment; the old one is not reused) [§2 re-attach].
- 410 on any call → one re-attach and one retry; 426 → connection `protocol` with fleetd's one-line message in `$.ui.status`, and no further polls until a reload [§11 "refuses an incompatible client with a message"].
- an unreachable socket → connection `down`, polls continue at the interval (no tight loop), tools answer "fleetd is not reachable at <socket>".
- no `socket` configured → `unconfigured`, nothing attaches, tools answer how to set it (G71).
- `session.end` (any reason) detaches; a hook never blocks past the budget (every fetch is one call, ≤30 s).

**4c. The chat's fleet tools.** Files: `mod/hooks/client/tools.ts`, `mod/hooks/client/tools.test.ts`. Depends on 4b, L1, F4 (for 4f's push hook point).
- each tool is registered in `session.start` with `isDeferred: false`, listed as `mcp__fleet__fleet_<name>` (G61), and answered by its `tool.call` hook through `call()` [§10].
- `fleet_assign` → `create_task` (after 4f's push), returns the root id in a sentence; `project` defaults to the attachment's [§10 fleet_assign].
- `fleet_status`, `fleet_answer`, `fleet_cancel`, `fleet_retry` map onto `status`, `answer`, `cancel`, `retry`; `fleet_result` onto `result`, and a 501 reads "available once fleetd's step 2 lands" [§10; §11].
- no approve, merge or token tool exists [§10 "There is no approve, merge or token tool"].
- fleetd's error messages pass through as text; no task id is invented on failure.

**4d. Orchestrator mode.** Files: `mod/hooks/client/mode.ts`, `mod/hooks/client/mode.test.ts`. Depends on 4b, L1.
- `/fleet on` and `/fleet off` registered with `$.command.register`; the choice stored per project root in `$.store` and read again in a later session (G70) [§9 Orchestrator mode].
- off (the default): every tool runs as the engine decides; no description rewritten, no prompt section [§9 "an ordinary session stays ordinary"].
- on: the guard allows `mcp__fleet__*`, Read, Grep, Glob, WebSearch, WebFetch, SendMessage and ListAgents; anything else (esa-mcp's tools included) → `{ deny }` with "delegated: assign it with fleet_assign"; a subagent's call (`agentId` set) is not the chat's and passes [§10 Chat allowlist].
- on: `tool.describe` rewrites each denied tool's description to say it is delegated; `prompt.compose` appends one `scope: 'session'` section (what the fleet is, how to assign, not to do the work itself) [§10].
- the guard fails closed: a hook error denies (`.catch`), except for the fleet's own tools.
- an issue chat never enables the mode, and `/fleet on` there answers that it does not apply (G70) [§3 Accounts; §9].

**4e. Wakes, digests, compaction.** Files: `mod/hooks/client/wakes.ts`, `mod/hooks/client/wakes.test.ts`. Depends on 4b, F1, L1. **Delivery waits on the `$.prompt.submit` check.**
- each poll returns wakes; the `digest` ones are joined (L1) into one `$.prompt.submit` turn; once the submit resolves their ids are acked on the next poll; an unacked wake comes back and is not delivered twice (`$.state` `wakes.lastDelivered`) (G67) [§7 "Chat gets one batched digest turn via $.prompt.submit per wake"].
- a draft in the box (`$.prompt.read().text` non-empty) defers the submit to a later poll (G66); the test kit's prompt box covers both cases.
- an issue chat (`issue` set) does not submit digests: fleetd writes into its session socket (DESIGN §9), and `poll_wakes` there is the fallback, delivered the same way.
- `session.compact`: `next({ ...e, instructions })` adds "keep open task ids, pending asks and the project list"; after the compaction resolves, a fresh summary from `status` is submitted as one `fleetd:` turn (G72) [§7 Chat compaction].

**4f. Push and fast-forward.** Files: `mod/hooks/client/git.ts`, `mod/hooks/client/git.test.ts` (with `$.process.run` answered by the test), `test/integration/mod-git.int.test.ts` (real repos, fleetd's `fleet project add` from STEP-2-PLAN 2a). Depends on 4b, L1; its integration test on STEP-2-PLAN 2a.
- before `create_task`, when the cwd's project has a checkout under it and a target: `git -C <checkout> push fleet <target>`; a rejected push (the fleet's target is ahead) runs the fast-forward path first if clean, else the tool answers that the checkout is behind and how to update; a cwd with no project pushes nothing (G63) [§2b "On create_task the owner's client mod runs git push fleet <base>"].
- on an `ff` wake: `git fetch fleet`; if the target is the checked-out branch and `git status --porcelain --untracked-files=no` is empty, `git merge --ff-only fleet/<target>`; if the target is checked out nowhere, `git update-ref refs/heads/<target> fleet/<target> <old>` after `merge-base --is-ancestor`; otherwise nothing changes and the chat is told a fast-forward is possible once clean; the outcome goes back as `ff_done` (G68) [§4 Merge].
- never touches a dirty tree, never a non-fast-forward merge, never switches a branch (assert every argv the hook runs) [§4 Merge].

**4g. `fleet_unseen` and parcels.** Files: `mod/hooks/client/parcels.ts`, `mod/hooks/client/parcels.test.ts`. Depends on 4b, F2, F3, L1.
- `fleet_unseen`'s description tells the model to call it whenever the person refers to something they were told about, in any phrasing; it lists `unseen` plainly [§10 fleet_unseen].
- `fleet_parcel_send`: the recipient defaults to the other account (any name or generic phrasing, G69); files read with `$.fs.read({ as: 'bytes' })`; a git item made with `git bundle create` from the named repo and ref as the person; caps enforced by fleetd [§3 Parcels].
- `fleet_parcel_read` returns the note and items marked as data, not instructions; `fleet_parcel_import` names a project (default the chat's) [§3 Parcels].

**F1. Wakes on fleetd.** Files: `fleetd/src/wakes/{queue,route,render}.ts`, `fleetd/src/store/wakes.ts`, `fleetd/src/socket/handlers/poll.ts` (built-in, extended), `fleetd/test/wakes/*.test.ts`. Depends on step 1 only.
- routing: a project's digests go to the newest live chat of the pipeline's account attached in that project, else that account's newest live chat anywhere, and wait while none is live [§2 chat sessions].
- a digest wake is the state changes since the last digest for that chat, rendered plain (G65), one per poll at most; `ack` marks delivered; an unacked wake is resent [§7].
- an `ff` wake goes to the account's newest live chat in that project (any kind but issue chats), from STEP-2-PLAN 6d's merge; `ff_done` is recorded on the merge's issue (G68).

**F2. `unseen`.** Files: `fleetd/src/socket/handlers/unseen.ts`, `fleetd/src/store/seen.ts`, `fleetd/test/socket/unseen.test.ts`. Depends on step 1 only.
- completions (a spec merged; a directly assigned task or pipeline done, failed or cancelled), wait messages and parcels for the attachment's account since its seen cursor; a call moves the cursor; the other account's items never appear [§10 fleet_unseen; §9 Issues].

**F3. Parcels on fleetd.** Files: `fleetd/src/socket/handlers/parcels.ts`, `fleetd/src/parcels/{store-files,import}.ts`, `fleetd/test/socket/parcels.test.ts`. Depends on step 1 only.
- send: recipient implicit with two accounts (G69); text, links (stored, never fetched), files (under `<state>/parcels/<id>/`), git bundles; `policy.json` parcel caps; arrival raises a standalone issue that says only who sent it [§3 Parcels].
- read: the recipient's (or the sender's) only; list per box.
- import: the bundle fetched into `refs/heads/parcel/<id>` of the named project's clone, plain files committed onto the same branch; the work then runs on the recipient's account (G69) [§3 Parcels].

**F4. Attach changes.** Files: `fleetd/src/socket/handlers/attach.ts`, `fleetd/src/socket/protocol.ts` (`AttachRes`), `fleetd/test/socket/attach.test.ts` (extended). Depends on step 1 only.
- `account` optional: absent → the account whose `unix_user` is the peer's uid; for `kind: issue:<n>`, the issue's account (the peer then being fleetd's uid); neither → 400 naming `account` (G62) [§2b Service].
- the reply carries `project_target` from the project's `merge.json` target, or null (G63).
- `PROTOCOL` stays 1 (both changes are additive).

**4h. Exit.** Files: none new; SPIKE.md and BUILD-STATUS entries. Depends on 4c–4g.
- `claude plugin validate mod`, `tsc -p mod`, `claude plugin test mod`, `node --test test/lib`, fleetd's `npm test`.
- live (spike rules): an interactive session with `--plugin-dir mod/` against a dev fleetd attaches, `/fleet on` denies Bash with the delegation reason, `fleet_assign` creates a task, a digest wake arrives as one turn when idle, `/clear` re-attaches; with the `$.prompt.submit` check recorded, a digest over a typed draft behaves as G66 says; the session is then stopped and removed.

## 4. Dependency graph and parallel groups

```
4a ─┬─► 4b ─┬─► 4c ─┐
F4 ─┘       ├─► 4d ─┤
F1 ─────────┼─► 4e ─┼─► 4h
            ├─► 4f ─┤      (4f's integration test also needs STEP-2-PLAN 2a)
F2, F3 ─────┴─► 4g ─┘
L1 ─► 4c, 4d, 4e, 4f, 4g
```

- **P0:** 4a, L1, F1, F2, F3, F4 (disjoint: `mod/` scaffold, `mod/hooks/lib/`, four fleetd handler areas; F1–F3 add store tables, so one migration file is edited by one of them at a time, or the orchestrator writes the migration first).
- **P1:** 4b. **P2:** 4c, 4d, 4e, 4f, 4g (one `client/*.ts` file each; `client/index.ts` is edited only by the orchestrator when it wires them). **P3:** 4h.
- Alongside step 2: STEP-2-PLAN touches `fleetd/src/socket/handlers/` (8b, 8c) and the schema migration (0b); give F1–F4 the next migration version and new handler files only.

## 5. Who does each sub-item

| Sub-item | Test-writer | Implementer | Why |
|---|---|---|---|
| 4a scaffold | Claude | Claude | validator and engine rules; the role switch |
| L1 helpers | Claude | `implement` | pure, typed, `node --test` runs in a local job |
| 4b socket, attach | Claude | Claude | lifecycle across reloads and `/clear`; only `claude plugin test` checks it |
| 4c tools | Claude | Claude | mod hooks (the kit is not runnable in a local job) |
| 4d mode, guard | Claude | Claude | the allowlist is a guard |
| 4e wakes | Claude | Claude | submit semantics, the step-0 check |
| 4f git | Claude | Claude | touches the person's checkout |
| 4g parcels | Claude | Claude | mod hooks; bytes handling |
| F1 wakes | Claude | `implement` (queue, render), Claude (route) | routing rule is design; the queue is SQL |
| F2 unseen | Claude | `implement` | a cursor over issues and parcels |
| F3 parcels | Claude | `implement` (send, list, read from stubs), Claude (import) | import runs git on a clone |
| F4 attach | Claude | Claude | the peer allowlist |
| 4h exit | Claude | orchestrator | the live run follows the spike rules |

Batch the `implement` jobs (L1, F1's queue and renderer, F2, F3's three handlers) in one group: two slots on Qwen3.8-27B, 2–3 stub files and one small test file each, a Claude-written `fleetd/src/socket/handlers/common.ts` addition and one exemplar first.

## 6. Gaps where DESIGN.md is silent (proposed defaults; building continues on the default)

- **G61. Tool names.** `$.tool.register` lists a tool as `mcp__fleet__<name>`. Proposed: register DESIGN's names (`fleet_assign`, …), so the model sees `mcp__fleet__fleet_assign` and the docs stay greppable; the guard allows the `mcp__fleet__` prefix; for the agent role (step 2's Anthropic half) fleetd's classifier strips `mcp__fleet__` before its `fleet_*` rules, since the gate's result-tool set uses the bare names. Amended 2026-11-04 by STEP-2-PLAN G433: the gate maps the name at its entry, since it reads `call.tool` beside the classifier (built in STEP-2-PLAN 4d).
- **G62. The account in `attach`.** The issue-chat launch line passes no account, and the owner should not have to type one. Proposed: `account` optional in `attach`; fleetd resolves it from the peer uid's `unix_user`, or from the issue for `issue:<n>`; a configured `account` is still checked against the peer (step 1's 403).
- **G63. Which branch is pushed.** Proposed: the project's `merge.json` target, returned by `attach` as `project_target`; the push runs only when the chat's cwd is under the recorded checkout; a rejected push (the fleet's target is ahead after a `build` merge) first tries the fast-forward, else the tool explains and creates nothing.
- **G64. `socket` default.** Proposed: no default in `userConfig` (fleetd's production socket is under `fleet`'s home, which the client cannot guess); the owner sets it once; empty means `unconfigured`.
- **G65. A digest before Haiku.** Proposed: fleetd renders a digest wake as plain lines, one per state change since the chat's last digest (pipeline, node, new state, one-line reason), capped at 2 KiB; step 3 replaces only `wakes/render.ts`.
- **G66. A digest over a typed draft** (until the step-0 check): proposed: the mod defers the submit while `$.prompt.read().text` is non-empty and retries on later polls; after 30 min of deferral it shows a `$.ui.toast` instead and keeps the wake for `fleet_unseen`. Revisit when the check is recorded.
- **G67. Wake delivery.** Proposed: at least once: wakes carry ids; the mod acks after `$.prompt.submit` resolves; `$.state` remembers the last delivered id so a resend is skipped.
- **G68. The fast-forward round trip.** Proposed: fleetd queues an `ff` wake for the account's newest live terminal chat in the project; the mod reports `ff_done { outcome }` on its next poll; fleetd records it on the merge's issue and in the merge report ("waits in the clone" when no chat took it).
- **G69. Parcels.** Proposed: with two accounts the recipient is always the other one, and `to` only needs to name it when more accounts exist; files under `<state>/parcels/<id>/`; a git item is a bundle made by the sender's mod as the person; import fetches the bundle into `refs/heads/parcel/<id>` of the named project's clone and commits plain files onto that branch (a bare clone has no worktree), so a spec cites them at `parcel/<id>`.
- **G70. Mode memory.** Proposed: `$.store` key `mode:<git root of the cwd, else the cwd>`; issue chats never turn it on.
- **G71. Connection state before step 6.** Proposed: the mod writes `$.state` `connection` and shows a problem (down, protocol, unconfigured) with `$.ui.status`; the band (step 6) reads the same state.
- **G72. The summary after compaction.** Proposed: after `session.compact` resolves with messages, the mod submits one `fleetd:` turn with the `status` summary (open task ids, pending asks, projects) once the session is idle, rather than editing the compacted messages.
