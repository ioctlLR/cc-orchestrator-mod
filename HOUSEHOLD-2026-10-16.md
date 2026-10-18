# Two people on one fleet, 2026-10-16: wait classes, parcels, her interfaces

Sidecar for the review session to fold into DESIGN.md, after PIVOT-2026-10-11.md (it builds on the later-phase multi-account note there, §11). Written from a chat of 2026-10-16 in which the user added what is needed for him and a second, non-technical user to share the fleet: scheduling by how much each person minds waiting, sending work to each other for review, and how she reaches the fleet. Rulings are labelled R1–R11, open points P1–P9; cite them as written. All nine were ruled later the same day; each points to its ruling, and P9's awaits a spike. Nothing here is in DESIGN.md yet.

All of it assumes one fleetd for the household, with each person's Anthropic work on their own login (the household plan in `~/.claude/user-memory/subscription-third-party-apps.md`). That answers PIVOT §11's first question, whether the fleetd is shared, for this household.

## 1. Wait classes

When both people's work needs the local GPU, the scheduler orders it by how much each person minds waiting, not by how much each has used. The user's example: he is fine with "<other user> is currently doing things, your work ETA HH:mm"; she is better served by "Andrew's work is being parked, your work will begin in a moment". The gap between the two is extreme on purpose. In this document's terms his work is held (§5), not parked (§4 States: `needs-approval`, `needs-input`); the message wording is copy and may say what reads best.

This replaces the PIVOT §11 Scheduler bullet's "local endpoint capacity stays shared and is not accounted per user": capacity is still not accounted per person, but it is ordered per person.

**R1. The wait class belongs to the requester, not the task.** The pipeline root's `account` (PIVOT §11) picks a wait class from config. Two classes to start: `patient` (him) and `urgent` (her). It is not the per-task `priority` of §4 Record, which keeps its meaning (order within one model's ready work, §5); the two must not share a name.

**R2. Each class has a max wait; urgent goes first until patient work reaches its max wait.** Starting values `urgent` 5 min and `patient` 30 min, in `policy.json`; both are expected to move after use, and 5 min is almost certainly too short for his work to get anything meaningful done. A class's wait is the wall time its ready work has been kept off the GPU, by a hold or by not being launched; it ends when the work is running, so swap time counts against the side that swapped in (P2 ruled). When urgent work becomes ready on a GPU that patient work occupies with another model, fleetd holds the patient attempts at once by the §5 mechanism and demands the urgent model. When patient work has waited its max wait, fleetd does the same in reverse: urgent work is held and the patient model is demanded, until the patient work has no in-flight or ready work or the urgent work reaches its own max wait, whichever comes first. Under steady contention that alternates about 30 min of hers with up to 5 min of his, swaps included. These per-class max waits are REVIEW-2026-10-11.md Item 14's quantum applied across classes; within one class Item 14 stands as written.

**R3. Same-model work runs side by side, with the patient work throttled.** Urgent work takes slots first. Patient concurrent attempts on that model are capped at its `max_parallel` minus the urgent attempts running, minus one, which keeps §5's free slot (P1 ruled). Patient work that the cap keeps from starting at all is waiting, so R2's max wait gets it a slot.

**R4. The messages follow from the max waits.** Every hold is structurally bounded (at most one in-flight request per held worker, plus the target model's load time, which fleetd records), so each side's time is a "by" time, not a guess:
- To the person whose work is held: who has the GPU and when theirs resumes at the latest, the moment their wait reaches the class max wait, plus the recorded load time; earlier if the other side's work drains. For him: "<other user> is using the GPU; your work resumes by HH:mm". For her when his max wait comes due: "Andrew's work has the GPU for a few minutes; yours resumes by HH:mm".
- To her when her work holds his: "Andrew's work is being parked, your work will begin in a moment".

Messages reach each person on their own interfaces (R8); for her they arrive unasked (R9, P6).

**R5. Only fleet work counts.** She never uses the GPU outside the fleet, so the trigger is an urgent account's fleet work being ready; fleetd does not attribute router load it did not launch. Non-fleet load stays as today (§5's free slot).

**R6. Anthropic is out of scope.** Each account runs on its own token with its own usage windows (PIVOT §11), so the two do not contend there.

## 2. Parcels: sending work between people for review

She builds proof-of-concept code by vibe coding and sends it to him; he directs the fleet to turn it into a finished product, making most of the engineering decisions himself, and sends results back for her to look at. That needs a channel between the two accounts.

**R7. A parcel is sent from one person to the other for human review, through fleetd, and never reaches a model on its own.** A parcel has a sender account, a recipient account, a note, and attachments of four kinds: text, links (artifact shares and the like; fleetd stores the link and never fetches it), plain files, and git items (a bundle, so it works across repos, logins and machines). Size caps are generous and set in `policy.json` (P3 ruled). fleetd stores the parcel and the recipient's interfaces list it. It is never a wake, never in a digest beyond "a parcel arrived from <sender>", never in a chat turn, never in an agent's first turn. The recipient's chat reads a parcel only when its person asks, and then as data, not instructions. To build on one, the recipient imports it (fleetd fetches a bundle into a `parcel/<id>` branch of a repo the recipient names, and files into the project) and cites it in a spec's requirements (TEMPLATES R2: requirements are refined with the user in chat). That import is the human gate: work built from a parcel runs on the recipient's account and wait class, so polishing her PoC is patient work on his login (P5 ruled). Sending results back is a parcel the other way. SendMessage stays within one person's own sessions (PIVOT R1); parcels are the only path between accounts.

## 3. Her interfaces

**R8. She has the same interfaces he does, plus a GUI on her Windows laptop** (P4 ruled). The chat, pane and band where she runs Claude Code, and the messaging-platform client (§12b). Her desktop is a GUI on Windows, not a TUI, which brings back the idea of exposing the fleet as an MCP server that claude.ai (and the Claude desktop app) can reach: a further fleetd client, like the messaging bot, offering the `fleet_*` operations, the parcel operations and her messages. That makes fleetd reachable from another machine for the first time: the MCP front is served over public HTTPS, probably through Cloudflare, with the OAuth that claude.ai's custom connectors require, and each request is tied to the account that signed in (P7 ruled). She uploads files to her chat and Claude attaches them to a parcel, though the usual attachments are files the session made or artifacts (P9).

**R10. Her messages reach her by push through the messaging client, and by asking in plain words.** MCP itself cannot do the push here. The protocol allows a server to send a request such as `elicitation/create` that no client request asked for, on the stream a client opens with GET (spec 2025-11-25, Transports, "Listening for Messages from the Server"). But that only reaches a client that is connected at the time, and vendor documentation from mid-2026 reports that claude.ai does not support elicitation for custom connectors (Claude Code does). So the messaging-platform client is her push channel (P6 ruled), and the MCP front has a tool that returns everything for her she has not yet seen: R4 messages, results and parcels. Its description tells the model to call it whenever she refers to something she was told about, in any phrasing ("that thing I just got a message about"), so a new conversation needs no setup from her. Elicitation stays the better path wherever a client supports it, and is worth re-checking.

**R11. Asks that need engineering judgement go to him** (P8 ruled). On her pipelines the grey-zone permission asks and the engineering questions that reach the user rung go to him; she gets only plain decisions about her own work (approve this result, send this back).

**R9. Her side must be frictionless.** The user's caution: every specific step she has to remember is a way for the fleet to get him in trouble. So for her account:
- Nothing fleet-specific to type or remember: no slash commands, no `/fleet on` (the fleet tools are simply there wherever she is), no task ids, no repo or branch names. Her chat does the mechanics from plain requests ("send this to Andrew", "has Andrew sent me anything?", "how's my thing going?").
- With two accounts the recipient of a parcel is implicit: "Andrew", "Andy" or any generic phrasing for him resolves to his account. Each account carries a list of names in config for the chat to match, but nothing fails on a name it does not list. And the chat picks the attachments from what is in front of it: the folder or repo she is working in, an artifact she just made, files she names.
- Messages (R4), results and parcels arriving reach her unasked, wherever she is (R10).
- Anything put to her is plain language with a yes or no, never a fleet term, an id or a policy name; asks that need engineering judgement go to him (R11).
- Failures she sees are explained in the same plain terms, with what happens next.

## 4. Open points

- **P1. The throttle on patient same-model work.** Ruled: R3.
- **P2. Does a swap count against patient GPU time?** Ruled: yes, R2.
- **P3. Parcel contents.** Ruled: R7.
- **P4. How she reaches fleetd.** Ruled: R8.
- **P5. Whose account runs work started from a parcel.** Ruled: the recipient's, R7.
- **P6. Unasked delivery to a GUI.** Ruled: R10.
- **P7. Reaching fleetd from her laptop.** Ruled: R8.
- **P8. Which asks on her work go to her.** Ruled: R11.
- **P9. Getting her uploaded files into a parcel.** A tool argument is text the model writes, so a file the chat holds cannot simply be passed through. Artifacts travel as links (R7) and short text files inline, which covers the usual case. Ruled for uploads and larger session files, pending a spike before the MCP front is built: the parcel tool returns a one-time upload URL on the Cloudflare host and the chat's code-execution sandbox sends the file there, which works only if that sandbox's network allowlist can reach the host. Fallback if it cannot: GitHub. The user sets up a GitHub account for her and a claude.ai connector with write access to her repos (to verify which connector can push); the chat pushes the files to a repo of hers and the parcel carries that repo and ref as a git item, which fleetd fetches on import with a read token for her repos. That is a git item, not a link, so R7's "fleetd never fetches a link" still holds. A local path from Claude Code or the desktop app's Code tab is not an option for her: she knows the Code tab but is not inclined to use it.

## 5. DESIGN.md change set

- **§1 Goal and principles**: a household of two accounts, and R9 as a principle for the second.
- **§2 Topology**: fleetd serves the household's accounts; parcels between them; the MCP front as a client (R8).
- **§4 Record**: the root carries `account` (with PIVOT §11); `priority` unchanged.
- **§5 Scheduler**: a wait-class bullet before "Swaps are fleetd's to sequence" stating R2, R3 and R5; the swap bullet's "the model with the most ready work (then priority) goes next" scoped to work of one class; the per-model limits bullet gains the R3 cap.
- **§8 Storage**: parcels and their attachments.
- **§9 UI / §12b**: the R4 messages; the parcel list; the MCP front over public HTTPS with OAuth, and the messaging client as her push channel (R8, R10).
- **§10 Mod tools**: send, list, read and import a parcel; the "what have I not seen" tool (R10), in the mod and the MCP front alike.
- **§12 Config**: per account its wait class and names (R9); the max waits and the parcel size caps in `policy.json`.
- **§15 Open questions**: the P9 spike (claude.ai's code-execution sandbox reaching the Cloudflare host; failing that, a claude.ai GitHub connector that can push), and whether claude.ai has added elicitation.
- **REVIEW-2026-10-11.md Item 14**: its ruling, when made, is scoped by R2.
