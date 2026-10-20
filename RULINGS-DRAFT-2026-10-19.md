# Draft rulings for nine §15 items — 2026-10-19

## For humans

What changed: 2026-10-19 21:09 -05:00, gaps 2 and 3 ruled as recommended and folded into DESIGN.md as D-P5 (socket allowlist) and D-P6 (Anthropic agents behind the egress proxy); the item count corrected to nine. First draft written 19:45 from a crosscheck of DESIGN.md §15 against DESIGN.md, `FLEET-USER-2026-10-19.md`, SPIKE.md, RC-SPIKE-2026-10-17.md and ESA's docs. None of the nine items is ruled yet.
Human section checked: 2026-10-19 21:09 -05:00

**Read this first**

- Nine open items: A-P2, A-P4, A-P6, D-P1, N-P1, N-P2, N-P4, N-P5, N-P6. Three are housekeeping (A-P6, N-P1, A-P4), six need your ruling.
- The crosscheck found four problems §15 doesn't list. Gaps 2 and 3 are now ruled; gaps 1 and 4 go with N-P6 and D-P1 (see "Gaps found").
- Biggest one: the second person has no way to approve her own spec or merge today. N-P6 is that way, not a nicety.
- Recommended in one line each: no writable Anthropic types in v1; settle the networked-type shape now, build it later; a standing home chat per person instead of the Remote Control daemon; retire the MCP front; approvals in chat through the engine's own permission prompt.
- Needs you: accept, change or reject each recommendation below, then they get folded into DESIGN.md.

### Gaps found

1. **The second person can't approve anything.** Approvals happen only at the pane or with `/fleet`, which she never uses, and the chat tools have no approve tool. Her spec and merge approvals have no path.
2. **The socket check blocks chat approvals and lets daemon sessions through.** fleetd refuses approvals from its own issue chats, so any in-chat approval is refused. Sessions a Remote Control daemon starts aren't fleetd's, so they would be accepted. *Ruled 2026-10-19 (D-P5): an allowlist by Unix user, today only yours; N-P6 would add one narrow exception.*
3. **Anthropic agents still share the host network.** The fleet-user discussion recommended putting every sandbox behind fleetd's proxy; only the bootstrap fetch got it. *Ruled 2026-10-19 (D-P6): every Anthropic agent goes behind the proxy from the start, with only the Anthropic API allowed.*
4. **Networked types clash with the download rule.** A networked type with a shell could install packages with the network open, which the D-P4 ruling forbids.

### Housekeeping

| Item | What it is | Recommendation |
|---|---|---|
| A-P6 | Old spike notes on the dropped hub (SPIKE.md §1, §2): keep or trim | Keep as history with a note; mark the two §2 rows still in use; fix DESIGN.md §13's "no longer load-bearing" line |
| N-P1 | Who launches issue chats | Mark ruled: fleetd's own launch, as §11a already says; add a check for a session that never registers |
| A-P4 | The Anthropic token visible to a shell through `/proc` | Fold into A-P2 as a precondition; moot if A-P2 is "no" |

### Rulings

| Item | Question | Recommendation |
|---|---|---|
| A-P2 | Any Anthropic worker types that write code, in v1? | No. Revisit after the first end-to-end run. (Its network precondition is already met by the gap 3 ruling.) |
| D-P1 | How agent types with network access work | Settle the shape now, build it with the first cloud project: a proxy with a per-type host list, cloud credentials added outside the sandbox, no package registries on the list |
| N-P2 | Starting new work from the phone or laptop | A standing home chat per person, launched like an issue chat; not the Remote Control daemon |
| N-P4 | How long issue chats live, how many at once | Idle-close only chats with nothing waiting on the person; overflow goes to the home chat; a closed issue's news starts a new chat; numbers set at step 5 |
| N-P5 | Whether the claude.ai connector ("MCP front") survives | Retire it, if the issue-chat checks pass; file uploads fall back to her pushing to her own GitHub |
| N-P6 | Saying yes or no to an approval inside an issue chat | The engine's own permission prompt on a mod tool; covers her spec and merge approvals too; "no" can come from the model, "yes" only from her |

<!-- agents: read the whole file. Humans can stop here. -->

## Agent detail

### Gaps, with sources

1. DESIGN.md §10: "There is no approve, merge or token tool: those are a person's, through the pane and `/fleet`." §3 Accounts: the second person uses none of the owner's tools and gets "plain decisions about their own work (approve this result, send this back)". §6 "Who answers" scopes N-P6 to permission asks only. So `user` checks on her pipelines (spec approval, merge approval) are unanswerable as written. Her pipelines' grey-zone asks go to the owner, so for her, N-P6 is *only* about checks.
2. §2b Service: fleetd accepts `approve`, `deny`, `grants`, `revoke` "only from a peer that is not one of its issue chats, checked with `SO_PEERCRED` against the issue chats' pids". The mod's socket calls come from the `claude` process, so an in-chat approval has an issue chat's pid. It is a denylist: any `fleet`-uid process fleetd did not launch passes, which includes sessions spawned by a `claude remote-control` daemon. Consider making it an allowlist (the owner's uid; `sudo -u fleet` CLI calls by their own route) regardless of N-P6. Ruled so as D-P5: DESIGN.md §2b (the peer's uid must be an account's `unix_user`, new in §12's `accounts/<name>.json`; `fleet token set` and `fleet router-key set` write files and never call), §16 step 1.
3. §6 Sandboxes, Anthropic agents: "with the network shared … and no proxy. The shared network is accepted for today's read-only types". `FLEET-USER-2026-10-19.md` second pass recommended "every sandbox in its own network namespace behind fleetd's proxies"; the ruling (§2b last bullet) cites only "§4 Bootstrap, Egress". Read-only types have no Bash, so the present risk is low (loopback services, abstract sockets), but A-P2 and D-P1 both depend on it. A-S4 tests the shared-network line and would change. Ruled as D-P6, built up front: DESIGN.md §2, §4 Bootstrap (Egress), §6 Sandboxes, §11a (forwarder, `HTTPS_PROXY`/`HTTP_PROXY`, `NO_PROXY` unset), §15 A-P2, D-P1 and A-S4, §16 step 2. The owner noted that Claude Code supports `HTTP_PROXY` and `HTTPS_PROXY` officially; A-S4 still measures the wire hook and stream-json through it, and the proxy's refused log shows any other host the engine tries.
4. §4 Bootstrap: "Code the fleet downloads runs only in a sandbox, and never while the network is open (§1; ruled 2026-10-19, D-P4)." A networked type with Bash breaks that unless the allowlist excludes registries.

### A-P6

- SPIKE.md §2's rows "hook `allow` overrides an engine `ask`" and "hook `deny` overrides a settings allow rule" are cited by DESIGN.md §6 (line 481, "SPIKE.md §2, §6") and stated in §13 (line 717). §13 line 754 calls §1 and §2 "History, no longer load-bearing"; amend to except those rows.
- SPIKE.md §1's "Workspace trust" row (`--bg` refuses an untrusted cwd) is replaced by §7 item 9 (trust per git root).
- Trimming was rejected: it loses the evidence behind the cited rows and saves little.

### N-P1

- §11a already specifies the launch; S4 (SPIKE.md §7 items 8–12) verified it without cc-gui-mod.
- The `fleet` user ruling strengthens it: neutral folders trusted once per config dir, no shell, so no dialog to answer; a .NET `ClaudeCodeHost` would be another runtime in `fleet deploy`.
- Addition to §11a: if `sessions/<pid>.json` does not appear within a few seconds of launch, treat it as an unanswerable dialog (trust, update notice, consent), kill the session and raise an owner issue. Pinned `claude` with auto-update off makes this rare.

### A-P2 and A-P4

- Under §2b, `fleet` holds both Anthropic tokens, both issue-chat logins, the router key and both GitHub tokens; §2b already says to revisit `fleet-agent` "if Bash-bearing or networked types make an escape the likelier failure".
- Fable's escalation already gives Anthropic judgement on hard cards; its guidance is acted on by a local worker. Revisit after §16 step 8 with local failure rates.
- Egress for all Anthropic agents (gap 3): ruled and folded as D-P6 (see Gaps, 3).
- A-P4 options as written: the Bash-policy deny is unenforceable, since §6 does not check paths in Bash ("a path rule would reject `/usr/bin/python`") and any interpreter bypasses a prefix rule. Remaining: mask `/proc` in the sandbox (likely breaks tooling; and the parent's environ is readable by the same uid in the same pid namespace), or accept. Not explored: whether the engine scrubs credentials from Bash subprocess environments, or a non-dumpable parent; verify before relying on either. With egress limited to the Anthropic API, a leaked token's remaining exits are the work product (worktree, handoff) and extra API use on the account.

### D-P1

- ESA: `network` is parked in X7 and R10 (`../external-subagents/docs/fleetd-needs.md`; `docs/DESIGN.md` line 561). Proposed meaning for ESA: bind one more proxy socket and set `HTTPS_PROXY`/`HTTP_PROXY`; fleetd runs the proxy, so policy stays in fleetd. Same bridge as the per-job model proxy (`--unshare-net`, in-sandbox forwarder from `127.0.0.1:PORT` to the socket).
- Two proxy modes: CONNECT with a host allowlist for hosts needing no credentials; a reverse-proxy endpoint per credentialed service (`http://127.0.0.1:PORT/<service>/`) that re-originates TLS and injects auth host-side, as ESA injects the router key. CONNECT cannot inject headers into TLS without a MITM CA, which was not considered worth it. SigV4-style clients sign in-process, so they get short-lived scoped credentials (STS) instead; those enter the sandbox.
- `needs-human`: per-call policy cannot see a `curl` inside Bash, so decisions sit at the proxy: unlisted host → denied and logged, adding a host is `needs-human` (like `merge.json`'s build-time exceptions); on reverse-proxied services, non-GET methods outside a per-service list are `needs-human` or denied. Holding a connection open for a person's answer was rejected: clients time out.
- D-P4: no package registry on a networked type's allowlist. The merge report's dependency section (§4) already covers what such a type downloads.
- Anthropic types with network: no, with A-P2.

### N-P2

- Home session: launched exactly as §11a's issue-chat line (neutral folder, `--setting-sources user`, `--tools PushNotification`, pinned mod by `--plugin-dir`), with a title like "Fleet" and a standing instruction for taking requests. `fleet_assign` needs a project, which the neutral folder is not: the chat resolves it from the person's projects (§3: she never names repos). Restart daily or on context size, with a fresh session given a summary, until N-S5 shows long life works.
- Daemon rejected (RC-SPIKE-2026-10-17.md, §13): server-chosen model, args (`claude_code_args applied`) and a cloud-container prompt, so the tool set is not fleetd's and §2b's no-shell rule fails; daemon-spawned pids pass the socket denylist (gap 2); consent y/n every launch; no pinned mod. A `permissions.deny` in each login config dir's `settings.json` might restrict its sessions' tools, but that still leaves the rest.

### N-P4

- `accounts/<name>.json` already has `issue_chats { max_open, idle_s }` (§12); the ruling is policy and defaults.
- An idle-closed chat is archived on claude.ai (§9), so a chat with a pending check or approval for its person must not idle out; it counts toward `max_open`.
- Overflow past `max_open` goes to the home session (N-P2) as a list.
- Reopen: new chat with a summary of the old one as its first prompt; `--resume <id> --remote-control` only once N-S5 passes.
- Measure an idle interactive `claude`'s RSS at step 5 against the unit's `MemoryMax` (§2b) before setting `max_open`. `idle_s` under ~12 h avoids the bridge token refresh at ~755 min (§13) until N-S5 is checked.

### N-P5

- The front (§12b) means public HTTPS through Cloudflare plus OAuth, against the direction of the `fleet` user ruling.
- Conditions to retire: N-S1 (her login on `fleet`), N-S2 (Windows desktop app lists the sessions), N-S6 (attachments reach a Remote Control session as files).
- If N-S6 fails: §2b gives her account its own GitHub token and clones her projects from her forge, so she pushes and the parcel carries repo and ref as a git item fleetd fetches. That replaces H-P9's claude.ai GitHub-connector fallback, and H-P9's upload spike can be dropped.

### N-P6

- Mechanism: a mod tool `fleet_decide { item }` whose `tool.check` always returns `ask`; the engine's permission prompt reaches the app over Remote Control (N-S7); the person's allow runs the tool, which sends the approval. A deny means the tool never runs; "no" may be relayed by the model through an ordinary tool, since declining is the safe direction.
- §2b exception: fleetd accepts this one call from an issue chat only for an item it put into that chat (an id or nonce in the chat's issue record).
- Scope: permission asks (owner's chats) and `user` checks, spec and merge approvals included (gap 1). In a chat, permission approvals are `once`; `task` and `type` grants stay at the pane.
- Add to N-S7: the prompt shows on the phone and in the Windows app; whether a hook `ask` still prompts after the person picks "don't ask again" in that session (if not, the yes is only person-made the first time, and the mod needs another guard).
- AskUserQuestion rejected: it would join `--tools`, and its answer comes back as a tool result inside the model's turn, which the mod would have to extract from a later hook; whether it renders over Remote Control is also unverified.
