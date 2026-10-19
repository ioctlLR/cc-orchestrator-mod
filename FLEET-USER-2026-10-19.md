# Which Unix user fleetd runs as — discussion

Raised 2026-10-19, tabled for a later session. Not a ruling: DESIGN.md is unchanged except for the open item D-P3 that points here. The owner leans towards a dedicated fleetd user (option C) and wants it thought through before deciding.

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

## For the later session

- C1 or C2, if C. C2 looks like the one that keeps C's gain; its merge return path for local-only projects is the awkward part.
- Whether C should also drop agents to `fleet-agent` (B under C), so an escape does not reach the tokens.
- The onboarding command: what it records, how a project is removed, how existing pipelines move if adopted after implementation starts (best decided before §16 step 2, which builds the git acts).
- Where the second person's projects and `neutral_cwd` live (needed under every option).
- Toolchains for `fleet`: own installs or ACL'd binds of the owner's.
- To verify: issue chats under a lingering system user register their socket and push (N-S1 on `fleet`); `safe.directory` through `GIT_CONFIG_COUNT`; bwrap through sudo with the environment passed by `--setenv`; nftables `skuid` matching for processes inside bwrap's user namespace.
