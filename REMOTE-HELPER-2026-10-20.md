# Proposal: reach fleet's clones through fleetd (replaces G133)

## For humans

What changed: 2026-10-23 13:05 -05:00. Agreed by the owner with decisions 1–4 as recommended; decision 5 after the spike. DESIGN §2b now carries it.
Human section checked: 2026-10-20 20:47 -05:00

**Read this first**

- **Problem (G133):** today the owner's git reads and writes fleet's clones directly, by path. In that mode git runs its server half (`git-upload-pack` for a fetch, `git-receive-pack` for a push) as the owner, inside a directory `fleet` can write, and it reads that repo's config. So anything that compromises `fleet` can make the owner's own git run a command. Git has a guard against exactly this (`safe.directory`), and DESIGN §2b tells the owner to turn it off. Four 2a reviews failed on this, and checks can only detect it, never prevent it.
- **Proposal:** the checkout's `fleet` remote becomes `fleet::<project key>`. Git hands the transfer to `git-remote-fleet`, a small program shipped with the CLI. It asks fleetd over its socket to run the server half as `fleet` and streams the bytes both ways. The owner's git only ever runs in the owner's own checkout.
- **What it buys:** the clones become `fleet`-only (no group write, no setgid, no `safe.directory`). fleetd decides per account who may fetch or push what, and it enforces no-force-push itself. G127, G129 and G134 go away, G98's allowlist shrinks, and the same streaming call may carry big parcels (G104).
- **What it costs:** a small helper program, a streaming call in fleetd's socket, and 2a reworked as a fleetd call (most of its checks move to fleetd's side). Fetching fleet's work needs fleetd up; `sudo -u fleet git` stays the emergency way in.
- **Needs you:** rule on the proposal (the decisions are below). A short spike comes first and needs nothing from you; the `fleet` user (already in your queue) is needed only for its last check.

### How a push and a fetch go

```
owner's checkout                         fleetd (as fleet)
  git push fleet main
    └─ git-remote-fleet  ──socket──▶  checks the caller (SO_PEERCRED), project, rights
         "connect git-receive-pack"      runs git receive-pack in ~/projects/<key>
         ◀═══════ raw git protocol ═══════▶  with fleetd's own -c set and pre-receive
```

The client mod's `git fetch fleet` and `git push fleet <base>` (DESIGN §2b, §4 Merge) keep their exact commands: only the remote's URL changes.

### Who uses it

| Account | Uses the helper? |
|---|---|
| Owner | Yes: the client mod's push on `create_task`, its fetch and fast-forward after a merge, and `fleet project add`. |
| Second person | No. She runs no git and onboards no projects from the command line; her projects' git work is done by the fleet or the owner. Her projects' clones come from her forge with her account's token (DESIGN §2b, unchanged). |

So in this first version only the owner's account gets git rights. A per-account rights table can come later if it's ever needed.

### `fleet project add` under this design

1. The CLI asks fleetd to create the project. fleetd runs `git init --bare` as `fleet`, writes its own config (§ "Clone config" below) and records the project.
2. The CLI sets the checkout's remote: `git remote add fleet fleet::<key>`. That's the owner's git, in the owner's checkout.
3. The CLI runs `git push fleet <target branch>` through the helper.

None of these steps has the owner's git act in fleet's tree, so 2a's symlink, commondir and race checks are no longer needed on the owner's side. fleetd still checks its own clones (G98) before it runs git in them.

### Decisions for you

| # | Decision | Recommendation |
|---|---|---|
| 1 | Adopt the helper in place of path remotes (DESIGN §2b rewritten; G133 closed) | Yes |
| 2 | Only the owner's account gets git rights for now | Yes (it matches how the second user works) |
| 3 | Branch rules on push: no force-push and no delete of the target branch; other branches may be created and moved forward | Yes, plus: fleetd's own `fleet/*` branches can't be pushed by anyone |
| 4 | The 18:15 rulings: `receive.denynonfastforwards=true` stays (fleetd writes it); `core.sharedrepository` is no longer allowed at all; sha256 unchanged | Yes |
| 5 | Big parcels (G104) use the same streaming call instead of chunked upload | Decide after the spike |

<!-- agents: read the whole file. Humans can stop here. -->

## Agent detail

### Why the current design can't be fixed in place

- Verified 2026-10-20 (git 2.53, `GIT_TRACE=1`): `git push <path>` runs `git-receive-pack '<path>'` and `git fetch <path>` runs `git-upload-pack '<path>'` as the invoking user, and the fetch's `rev-list ... --alternate-refs` honours the repo's `core.alternateRefsCommand`. Each of those reads the repo's own config, which `fleet` writes. G98's listing before the command leaves a window (Fable ruling, 2a impl), and `commondir` or symlinked `refs/`/`objects/` in an existing clone need no window at all (the 2a impl-4 review).
- `safe.directory` exists to refuse exactly this (a repo owned by another uid). DESIGN §2b's `safe.directory = /home/fleet/projects/*` switches it off, so the design itself waives git's guard.
- Rejected alternatives (owner, 2026-10-20): (1) sudoers or ssh so the server half runs as `fleet`: extra system setup for a fix that should live in fleet; (2) moving only `project add` to `fleet`: leaves the daily fetch and push exposed; (3) detection only: the hole stays open.

### The helper

- `git-remote-fleet` is installed beside `fleet` in the release (DESIGN §2b Deploy) and on the owner's PATH. Git runs it as `git-remote-fleet fleet fleet::<key>` (gitremote-helpers(7)).
- Capabilities: `connect` only (also `stateless-connect` if the spike shows protocol v2 needs it; it's marked experimental in git's docs, so `connect` with v0/v1 is the baseline). On `connect git-upload-pack` or `connect git-receive-pack`, the helper opens fleetd's socket, sends `POST /v1/git_stream` with `Connection: Upgrade`, `Upgrade: fleet-git` and a JSON head `{ project: <key>, service: 'upload-pack' | 'receive-pack', protocol: <GIT_PROTOCOL or null> }`, waits for `101`, replies to git with an empty line, then copies stdin↔socket until both sides close. Any refusal is printed to stderr as fleetd's message, and the helper exits non-zero (git shows it as the push or fetch error).
- No state, no config of its own: the socket path comes from the same default as `fleet` (`src/daemon/args.ts`).

### fleetd's side (`git_stream`)

- The socket is HTTP/1.1 (`protocol.ts`); Node's server `upgrade` event hands over the raw socket. The 1 MiB JSON body cap (G7) doesn't apply after the upgrade; the stream gets its own byte cap per call (proposed: the project's size limit, G31 default) and an idle timeout.
- Order: peer check (`SO_PEERCRED` → account; the account must have git rights; `fleet`'s own uid refused as for every call), project exists, then G98's config check on the clone, then spawn `git <-c set> upload-pack|receive-pack <clone>` in plain mode (`connect` is a full-duplex pipe, so no `--stateless-rpc`) with fleetd's built env (no inherited `HOME`, `GIT_*` cleared, as 2a's `env.ts`).
- `-c` set for receive-pack: `core.hooksPath=<release>/git-hooks` (fleetd-owned, outside the clone; the command line beats the repo's config), `receive.denyNonFastforwards=true`, `receive.denyDeletes=true`, `receive.fsckObjects=true`, `transfer.fsckObjects=true`, `receive.advertisePushOptions=false`, plus 2a's depth set (fsmonitor off, protocol allow-list, submodule settings). The `pre-receive` hook enforces decision 3 (refuse `refs/heads/fleet/*`, tags if not wanted, anything outside `refs/heads/`). Git's push quarantine means a refused push writes no objects.
- upload-pack: `uploadpack.allowAnySHA1InWant=false` (default) and no hidden-ref exposure needed.
- Every stream is logged (account, project, service, refs updated from the hook, bytes, outcome). A push's ref updates can raise the same events a `create_task` push does today.

### Clone config (amends G98 and the 18:15 rulings)

- Created by fleetd with `git init --bare` (no `--shared`), mode 0700 under `~/projects` (the owner no longer needs group access to clones; check nothing else reads them through group `fleet`: DESIGN §2b says the owner reads "fleet state" via the group, and artifacts are under `~/.cache/fleet/`, not the clones).
- fleetd writes `receive.denyNonFastforwards=true` itself (kept from the 18:15 ruling, now also on the command line). `core.sharedrepository` moves from "pinned to 1" to refused. The sha256 rule (`extensions.objectformat` ∈ {sha1, sha256}, `core.repositoryformatversion` ∈ {0, 1}, no other `extensions.*`) is unchanged.

### What it does to the open G-items

| Item | Effect |
|---|---|
| G133 | Closed: the owner's git never acts in fleet's tree. |
| G127 (planted hook runs on the owner's push) | Gone: receive-pack runs as `fleet` with fleetd's hooksPath. The `--receive-pack` workaround isn't needed. |
| G129 (setgid `<projects>`) | Gone: no group sharing. |
| G134 (`project add` creates state as the owner) | Gone: fleetd creates its own state. |
| G98 | Shrinks: the check still runs before fleetd's own git, but no longer has to defend the owner. |
| G131 | Unchanged (sandboxes bind git dirs read-only). |
| G104 | Possibly replaced by a parcel stream over the same upgrade (decision 5). |
| 2a | Reworked: `fleet project add` becomes a fleetd call plus a helper push; the owner-side checks (component-wise symlink refusal, fd-verified writes, post-fetch re-checks) mostly move into fleetd or drop. Its committed tests (8962c76) need a pass for what moves. |
| 4f (client mod fast-forward) | Commands unchanged; the remote URL is `fleet::<key>`. Its "fleetd unreachable" path covers a fetch failing when fleetd is down. |
| DESIGN §13 / §15 "The `fleet` user" check | "The owner's push into a group-shared bare clone" and `safe.directory` become "a push and a fetch through the helper as two uids". |

### DESIGN §2b text to change (after the ruling)

- The **Projects** bullet: the clone is fleetd's (`git init --bare`, 0700), `fleet project add` asks fleetd to create it and adds `fleet::<key>` as the checkout's remote; drop `core.sharedRepository=group`, the setgid dirs and the `safe.directory` sentence; keep the force-push sentence, now enforced by fleetd.
- **The owner pushes** bullet: the push goes through the helper; add "the owner's git never runs in a `fleet` directory".
- A new short subsection, "Git through fleetd", with the helper, `git_stream`, rights and branch rules.

### Spike plan (needs nothing from the owner until S5)

Spike rules as in CLAUDE.md: logs under `~/.cache/fleet/spike/remote-helper/`, results in SPIKE.md and DESIGN §13. All git facts on git 2.53.

| # | Check | Pass when |
|---|---|---|
| S1 | A minimal `git-remote-fleet` (`connect` only) piping to a local `git upload-pack`/`receive-pack` over a socketpair, same uid | `clone`, `fetch`, `ls-remote`, `push` (new branch, fast-forward) all work; a non-fast-forward push is refused with git's normal message |
| S2 | Protocol v2: does git use v2 through `connect` if `GIT_PROTOCOL` is passed to the server side, or does it need `stateless-connect`? | Either v2 works over `connect`, or v0 is confirmed fine for fetch (push is v0 anyway) |
| S3 | The same through a tiny Node server on a Unix socket using HTTP/1.1 `Upgrade` → `101` → raw bytes, including half-close and EOF in both directions | All of S1 pass; a 200 MiB push finishes, and its throughput is recorded |
| S4 | fleetd-style `-c` set: `core.hooksPath` from the command line beats a planted repo `core.hooksPath` and `.git/hooks`; a fleetd-owned `pre-receive` refuses a delete and a `refs/heads/fleet/x` push; a killed push leaves no refs or objects (quarantine) | Every row holds |
| S5 | Two uids (needs the `fleet` user): the owner's push and fetch through the helper, `strace -f -e trace=%file` on the owner side | No file under `/home/fleet/projects` is opened by any owner process |

S1–S4 can run now as a dev fleetd-free script. The helper from S3 is the seed of the real one.
