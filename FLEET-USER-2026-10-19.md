# Which Unix user fleetd runs as — discussion

Raised 2026-10-19, thought through and ruled the same day: C with C2, issue chats in neutral folders with no shell, B deferred, toolchains in `fleet`'s home, and projects at `<source>/<org>/<repo>` for both people. The ruling is folded into DESIGN.md §2b; this file keeps the reasoning.

## The question

DESIGN.md assumes everything runs as the owner's Unix user: fleetd, its sandboxed agents, the issue chats of both people (N-S1 assumes a second `CLAUDE_CONFIG_DIR` on the same Unix user), and every path under `~/.cache/fleet/`, `~/.config/fleet/` and `~/.local/share/fleet/`.

The owner's rationale for a dedicated user: the fleet should have no access to the machine setup, chiefly the llama-router setup and its admin keys, and the owner's own keys. The only secrets fleetd would hold are its router client key, each person's Anthropic token, and any cloud keys a type needs (kept out of the sandbox, §15 D-P1). The owner could keep read access to fleetd's home through membership of its group.

## What the design already gives, running as the owner

- An agent's `$HOME` is a tmpfs holding only the toolchain dirs its type declares (`home_binds`); `~/.claude`, `~/.ssh` and `~/.config` are out of reach (§6 Sandboxes).
- The Anthropic tokens and `router.key` are mounted in no sandbox (§8). ESA's proxies inject the router key host-side.
- Local workers run with `--unshare-all` (ESA `src/sandbox.ts`); the job's proxy socket is their only route out.
- Anthropic agents share the host network but today have no Bash, WebFetch or WebSearch (§6); A-P2 and D-P1 already note that a shared network namespace opens loopback services and abstract Unix sockets.

So a separate user adds nothing while the sandbox holds. It is defence in depth for when it does not:

- a bubblewrap or kernel escape (unprivileged user namespaces are the usual local privilege-escalation surface);
- a `home_binds` entry that is too broad or holds a credential (`~/.cargo/credentials.toml`, `~/.npmrc`, a `gh` config);
- a git bug triggered by worker-written content in fleetd's own, unsandboxed git operations (integrate, merge, snapshots);
- the issue chats, the one fleet component that runs unsandboxed and reads model-written text (`fleetd:` messages built from handoffs and digests), with Bash behind permission prompts.

What no option protects: whatever runs as fleetd's user holds both Anthropic tokens and the router client key, so an escape to that user gets them.

## Options

### A. fleetd as the owner (the design today), hardened

Keep everything as is, and add the hardening listed at the end. Cheapest; an escape lands on the owner's user, with the router admin keys and the owner's SSH and GitHub credentials.

### B. fleetd as the owner, agents as `fleet-agent`

Drop privilege at the sandbox boundary only. fleetd launches every sandboxed process (Anthropic agents, ESA jobs, script runs, bootstrap) through a fixed wrapper that sudoers allows to run bwrap as `fleet-agent`, a user with no home and no secrets. ESA's `sandbox.bwrap` is a configured path (`src/config.ts`), so the wrapper needs no ESA change.

- **No per-project onboarding.** Agents only read a repo's git dir (already read-only) and write fleetd's own worktrees, artifact and job dirs, which fleetd creates in a group `fleet`, setgid, umask 002. Every repo write stays fleetd's, as the owner. Issue chats, `gh`, the session sockets and the in-mod launcher are unchanged.
- **One-time machine setup**: traversal ACLs for `fleet-agent` on `~` and `~/.cache`; read on the binaries and toolchains the sandbox binds (on this machine `claude` is under `~/.local/share/claude/versions/`, pi under `~/.pi/agent/bin/`, and `~/.local` is 0700), or pinned copies under `/opt/fleet`; `safe.directory` for the agent-side git, set through `GIT_CONFIG_COUNT` (command-line scope counts as protected config).
- **Egress**: an nftables rule on `meta skuid fleet-agent` can restrict Anthropic agents to the Anthropic API, nothing on loopback, which is the precondition A-P2 names. It also defeats services on abstract sockets that accept a peer by uid.
- **Costs**: sudo strips the environment, so the wrapper passes the agent's variables through bwrap's `--setenv`; ESA's proxy socket and job dir need group access; a worker can chmod its own files to block cleanup, so fleetd falls back to cleaning up through the wrapper.
- **Exposure after an escape**: the one token in that process's environment, plus whatever `fleet-agent` can read. The owner's umask is 002 (files 0664, dirs 0775 under `~/src`), so once `~` is traversable most of the owner's tree is readable: every secret must be 0600 first (router keys included).

### C. fleetd as its own user, `fleet` (the owner's lean)

fleetd, its agents and the issue chats run as `fleet`, with its own home (say `/var/lib/fleet`). Combinable with B (agents as `fleet-agent` under a `fleet` daemon) if an escape should not reach the tokens either.

What it gains over B: an escape, a bad bind or an injected issue chat lands on a user that cannot read the owner's home at all (`~` is 0750 with no ACL for `fleet`), holds no owner credential, and has its own GitHub credentials. The owner's machine setup is out of reach by construction rather than by permission audit.

What changes, area by area:

- **Paths.** `~/.cache/fleet/`, `~/.config/fleet/` and `~/.local/share/fleet/` are derived from `$HOME`, so they move to `fleet`'s home for free. Secrets stay 0600 and owned by `fleet`; the owner reads the rest through the group, and secrets through sudo.
- **Launch.** A system unit with `User=fleet` (or a user unit with `loginctl enable-linger fleet`). The client mod's fallback (`setsid node fleetd.js --daemon` when the socket is dead, §11a) cannot start another user's daemon; it goes, or stays only for a dev fleetd under the owner with `--state-dir`.
- **Chat → fleetd.** The socket moves to a shared directory (`/run/fleet/fleetd.sock`, group `fleet`, 0660). Its path is already client `userConfig`. `SO_PEERCRED` then tells the owner's terminal chats from issue chats, though not one person from the other (the second person has no Unix user here).
- **Issue chats.** A session's socket is `/run/user/<uid>/cc-socks/<pid>.sock`, 0700 per user, so fleetd can write only into sessions of its own user: issue chats run as `fleet`, with each person's `CLAUDE_CONFIG_DIR` under `fleet`'s home, each signed in once at the host (as the second person's `setup-token` already is). Needs linger, so `/run/user/<fleet uid>` exists. Gains: N-S1 becomes symmetric (two config dirs on `fleet`, neither the owner's), and an injected issue chat no longer runs as the owner. Losses: the owner's `claude agents`, `claude stop` and SendMessage do not reach issue chats without `sudo -u fleet`. Nothing in the fleet uses SendMessage (§11), so only the owner's manual reach is lost.
- **Repos.** fleetd writes into each project's git dir: gate commits, `refs/fleet/` snapshots, `.git/worktrees/`, integrate, merge (§4). Across users there are two ways:
  - *C1, shared repos*: `chgrp -R fleet`, `chmod -R g+ws` on the dirs, `core.sharedRepository=group`, `safe.directory` in `fleet`'s global config, and traversal of the owner's home for `fleet`. The owner's umask 002 helps, but the group must become `fleet`. It reopens the owner's world-readable tree to `fleet`, which gives back much of C's gain.
  - *C2, fleet-owned clones*: each project is a clone in `fleet`'s home, group-writable by `fleet`. Onboarding runs as the owner (`fleet project add`): create the clone, push the owner's branches into it, add it as the remote `fleet` in the owner's repo, record the mapping, trust the clone for issue chats. `fleet` never reads the owner's home. A chat's cwd maps to a project through that recorded mapping instead of `git rev-parse --git-common-dir` alone (§2). The owner's uncommitted work is invisible to the fleet, which never used it. Merge returns differently: a `pr` project merges on the forge; a local-only project's merge reaches the owner's repo only when the owner fetches from `fleet` (by hand, or the client mod doing it on attach), since `fleet` cannot write the owner's repo.
- **Existing projects.** Under C1, a conversion per repo; under C2, `fleet project add` per repo, with the pipelines' worktrees then cut from the clone. Either way it is a step per project that B does not need.
- **The second person's projects.** DESIGN.md gives them no home on the fleet host today: parcels import into a repo the recipient names (§3 Parcels), usually the owner's, and her own pipelines, and her `neutral_cwd`, have no defined location. Her repos come from her laptop or her GitHub, so some onboarding exists for them under every option. Under C2 they sit naturally beside the owner's clones (`projects/<account>/<repo>` in `fleet`'s home), with one onboarding path for both people. This gap needs an answer whatever is decided here.
- **GitHub.** Land pushes and `gh pr merge` (§4) today use the owner's `gh` login and SSH key implicitly. `fleet` needs its own: fine-grained tokens scoped to the onboarded repos, per account, including the second person's repos, which the owner's login may not reach anyway.
- **Toolchains.** `home_binds` point into `fleet`'s home, so toolchains (rustup, uv, node versions, package caches) are installed for `fleet`, and drift from the owner's; or the owner's are bound read-only through ACLs, which again needs traversal of the owner's home.
- **ESA.** Its profiles live in `~/.config/external-subagents/config.json`, shared by every ESA caller on the machine (§12). `fleet` needs its own copy or group read on the owner's; this lands on E-P3.
- **Tokens and the router key.** `fleet token set` and `fleet router-key set`, run by the owner, write through fleetd's socket or `sudo -u fleet`. The router's admin config stays in the owner's home, out of reach.

## Facts checked on this machine, 2026-10-19

`~` 0750, `~/.config` 0700, `~/.local` 0700, `~/.cache` 0755; `~/src` and the repos 0775; umask 0002; `claude` at `~/.local/share/claude/versions/2.1.303`, pi at `~/.pi/agent/bin/pi`, node and bwrap in `/usr/bin`; git 2.53. The owner is in `sudo`, `lxd`, `kvm` and `render`, among others; a `fleet` user needs only what its sandbox binds (`render` or `video` for the diagnostics set).

## Hardening worth doing under any option

- Refuse `home_binds` under `~/.ssh`, `~/.config`, `~/.claude`, the router's directory, and known credential files, when fleetd loads an agent type.
- Give fleetd its own scoped GitHub token rather than inheriting the owner's `gh` login and SSH key.
- Check that every secret on the host (router keys, admin keys) is 0600, given umask 002.
- Consider a tighter tool set for issue chats, which are thin clients (§2), since they are unsandboxed and read model-written text.

## Second pass, 2026-10-19: implications and gotchas

### What actually runs unsandboxed on model-written content

A separate user limits what a failure reaches; it does not stop the failure. The failures that matter are the fleet's unsandboxed parts acting on what a model or a downloaded package wrote:

- **Issue chats.** Interactive, unsandboxed, Bash behind permission prompts, and today their cwd is the project (§9). A trusted folder applies its committed `.claude/settings.json` (hooks, `env`, `apiKeyHelper`), `.mcp.json` servers already approved by name, `CLAUDE.md`, skills and commands without a new prompt (Claude Code docs, settings and permissions pages, checked 2026-10-19). So once the fleet merges a hook into a project, the next issue chat opened there runs it, as whichever user the chats run as. Separately, an issue chat with Bash can reach fleetd's socket and send `approve` itself: "approvals are human-only" holds only while no model-driven process can reach the socket.
- **fleetd's git acts** on worker-written trees (integrate, `commit-tree`, snapshots, worktree removal). Low risk: filter, merge and diff drivers and `core.fsmonitor` need git config, which workers cannot write (the git dir is read-only); only drivers already in the running user's global config (git-lfs, say) can be triggered from a worker's `.gitattributes`.
- **Land and CI.** `pr` land pushes without approval, so CI runs worker-written code and newly fetched dependencies with whatever secrets its workflows expose (§15 D-P4).
- **A person's own tools after a merge** (§15 D-P4). Outside the fleet, so no fleet user covers it.

Two fixes follow under every option, and they are worth more than the choice of user:

1. **Issue chats never run in a project.** Their cwd is always the account's neutral folder, they start with `--setting-sources user`, and their tool set is the `fleet_*` tools and PushNotification: no Bash, no file tools, no web tools. They are thin clients (§2) and need nothing else. That removes the hook route, the socket route and most of the prompt-injection surface at once, and makes the "consider a tighter tool set" item below a requirement.
2. **fleetd authenticates its socket's peers** with `SO_PEERCRED`: an `approve`, `token`, `router-key` or `grants` call is accepted only from a terminal chat (the owner's uid, or a person's uid if they ever get one), never from an issue chat's process or anything else. `node:net` does not expose peer credentials, so this needs a small native addon; under C, where issue chats share `fleet`'s uid, the uid alone does not tell them from fleetd's own children, so the check matches the peer's pid against the issue chats fleetd launched. Without it, fix 1 is the only barrier.

### Egress does not need a second user

Option B's strongest argument was nftables by `skuid`. ESA already shows the better shape: `--unshare-net` (no loopback services, no abstract sockets, which are per network namespace), a Unix socket bound in, and a forwarder inside the sandbox bridging `127.0.0.1:PORT` to it (ESA `docs/DESIGN.md`, "The per-job model proxy"). Applied to every sandbox, network is only what fleetd's proxy on that socket allows: the Anthropic API for Anthropic agents (`claude` honours `HTTPS_PROXY`), the registries for a bootstrap fetch (D-P4), a per-type allowlist for D-P1. That answers A-P2's egress precondition and D-P1's loopback note together, under any user, and leaves B with only one gain: an escape from a local worker's sandbox would not reach the tokens.

### Option C in detail: what changes that the first pass did not list

- **Nothing of the owner's is readable, including the code.** `~` is 0750 and `~/.local` 0700, so fleetd cannot run from `~/src/cc-orchestrator-mod`, link `../external-subagents` from the owner's tree, or use the owner's `claude`, `pi` or `uv` (all under `~/.local`). Production becomes a deploy: `fleet deploy` installs fleetd, ESA and the pinned mod as a release under `fleet`'s home (as the mod already is, `~/.local/share/fleet/<version>/`). `claude` and `pi` are installed for `fleet` and pinned, with auto-update off: the facts in §13 are per version, so a pinned engine is an improvement. Node, npm and corepack are in `/usr/bin` and shared.
- **A dev fleetd stays the owner's.** Implementing and spiking happen as the owner, with `--state-dir` and test repos, as the CLAUDE.md spike rules already assume. Whatever the spikes verify about sockets, Remote Control and trust has to be re-checked once as `fleet` (the N-S1 line below).
- **fleetd as `fleet`'s lingering user service**, not a system unit: `loginctl enable-linger fleet` and a unit under `fleet`'s `~/.config/systemd/user/`. The issue chats need `XDG_RUNTIME_DIR` (`/run/user/<uid>/cc-socks`), which only a user manager provides. The unit's `MemoryMax`, `CPUQuota` and `TasksMax` cap the whole fleet, so a runaway build cannot starve the owner's own work: a gain of C that A gets only with a hand-made slice.
- **The socket** cannot live in `/run/user/<fleet uid>` (0700). It goes in a dir under `fleet`'s home, mode 0750 group `fleet`, socket 0660; the owner joins group `fleet` (a re-login).
- **Repos: C2, with the owner pushing.** Each project is a bare clone in `fleet`'s home (bare, since no issue chat runs in it any more). `fleet` never reads the owner's repo; the owner's client mod pushes instead:
  - on `create_task`, the client mod runs `git push fleet <base>` as the owner, so the fleet starts from what the owner has committed, not from a stale clone. Uncommitted work stays invisible, as today.
  - The bare clone has `core.sharedRepository=group` and setgid dirs, so objects the owner pushes stay writable to `fleet` for gc.
  - The owner's git refuses a repo owned by another user: the owner adds `safe.directory = <fleet home>/projects/*` to their global config (trailing `/*` patterns work since git 2.46; this machine has 2.53).
  - On merge, a `pr` project merges on the forge and the owner pulls as usual. A `build` project's target moves in the clone, and the owner's client mod fast-forwards the owner's checkout on its next `poll_wakes` with §4's rules (clean tree, `--ff-only`, no branch switch). With no chat open, the merge waits in the clone and the merge report says so.
- **Trust is per config dir.** `hasTrustDialogAccepted` lives in each config dir's `.claude.json`. With issue chats only ever in the neutral folders, onboarding trusts two folders once, not every project per person.
- **Logins.** Each person's issue-chat login (a full claude.ai login, which Remote Control needs) lives in a config dir under `fleet`'s home, signed in once at the host with `sudo -u fleet`. Under A the second person's login is already in the owner's home, so this is a move, not a new exposure.
- **GitHub.** One fine-grained token per account, scoped to that account's onboarded repos: Contents and Pull requests read-write, **no Workflows permission**, so the fleet cannot push a change to `.github/workflows` (D-P4). Tokens expire within a year, so a renewal issue, like the Anthropic tokens. fleetd hands git the token through a credential helper reading the token file, and `gh` gets `GH_TOKEN` per call; neither enters a sandbox, which has no network anyway.
- **The second person's projects** sit in `projects/<account>/<repo>`, cloned from her GitHub with her account's token, and her `neutral_cwd` is `neutral/<account>`. Her repos never touch the owner's home.
- **Home location and disk.** `/home` is the btrfs subvolume `@home` and `/var/lib` is `@`, on one filesystem. A home at `/home/fleet` follows the owner's snapshot and backup policy for `@home`. Putting it in its own subvolume allows a qgroup cap: worktrees with real `node_modules` and `.venv` per card, plus caches, grow fast (`~/.npm` is already 1.1 GB). Reflinks work across subvolumes of one filesystem, so cache copies can be cheap (D-P4).
- **ESA config.** `fleet` gets its own `~/.config/external-subagents/config.json`; the profile list is then maintained twice, or the owner's is copied in at deploy (E-P3).
- **Diagnostics** need `fleet` in `render` (and `video`) for the device nodes.
- **What the owner loses:** `claude agents`, `claude stop` and SendMessage on issue chats without `sudo -u fleet`; the client mod's fallback start of fleetd (the band says "fleetd down" instead); and reading fleet state except through the group.

### Recommendation

C with C2, issue chats in neutral folders with no shell, fleetd as `fleet`'s lingering user service, per-account GitHub tokens without Workflows, every sandbox in its own network namespace behind fleetd's proxies, and B deferred: revisit only if Bash-bearing Anthropic types or networked types make a sandbox escape the likelier failure. Decide before §16 step 2, which builds the git acts and the paths. Most paths derive from `$HOME` and need no change; the repo model (bare clones, the owner pushing, the mod fast-forwarding) does.

### Decisions for the owner

1. C, with C2 and the owner pushing, or A hardened.
2. Issue chats in neutral folders only, no shell (recommended under any option).
3. B now or deferred.
4. `fleet`'s home: `/home/fleet` or a dedicated subvolume with a cap.

## Open after the second pass

The second pass answers C1 or C2 (C2, with the owner pushing), toolchains (`fleet`'s own, pinned) and where the second person's projects and `neutral_cwd` live (`projects/<account>/`, `neutral/<account>`). Still open:

- The four decisions above.
- The onboarding command, `fleet project add`: what it records (the clone, the remote `fleet` in the owner's repo, the account, `merge.json`), how a project is removed, and how existing pipelines move if adopted after implementation starts.
- The deploy command: what a release holds (fleetd, ESA, the mod, pinned `claude` and `pi`) and how an upgrade drains running work (§5 Paused already replaces attempts from handoffs).
- To verify: issue chats under a lingering `fleet` user register their socket and push (N-S1 on `fleet`); `--setting-sources user` in an interactive session; `SO_PEERCRED` through a native addon in Node 22; the owner's push into a group-shared bare repo, and gc by `fleet` afterwards. If B is taken: bwrap through sudo with the environment passed by `--setenv`.
