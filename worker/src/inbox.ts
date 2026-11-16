// The web app's inbox (STEP-5-PLAN items 8–9; DESIGN §9 "Issues, the inbox and the connector"): the item list, an
// item's page with its history and what waits on the person (answer, approve, deny), a merge approval's report, and
// the "Talk to Claude about this" link. Every value from fleetd is escaped here: agents and repos wrote some of it.
import type { Env } from './env.ts';
import type { Reply } from './uplink.ts';
import { esc, isPlainObject } from './util.ts';

export const webCall = (env: Env, googleSub: string, call: string, body: Record<string, unknown>): Promise<Reply> =>
  env.UPLINK.get(env.UPLINK.idFromName('fleet')).call({ channel: 'web', google_sub: googleSub, call, body }) as Promise<Reply>;

const CSS = `:root{color-scheme:light dark;--bg:#fff;--fg:#1a1a1a;--mute:#666;--line:#ddd;--accent:#2457c5;--warn:#a33}
@media (prefers-color-scheme:dark){:root{--bg:#141414;--fg:#eee;--mute:#999;--line:#333;--accent:#7aa2ff;--warn:#f88}}
body{font:16px/1.45 system-ui,sans-serif;max-width:40rem;margin:1.5rem auto;padding:0 16px;background:var(--bg);color:var(--fg)}
a{color:var(--accent)}ul.items{list-style:none;padding:0}ul.items li{border-bottom:1px solid var(--line);padding:.6rem 0}
.mute{color:var(--mute);font-size:.9em}.new{font-weight:600}.badge{font-size:.8em;border:1px solid var(--line);border-radius:1em;padding:0 .5em;margin-left:.3em}
.box{border:1px solid var(--line);border-radius:.5rem;padding:.8rem;margin:.8rem 0}pre{white-space:pre-wrap;word-break:break-word;margin:.3rem 0}
button{font:inherit;padding:.4rem .9rem;margin:.2rem .3rem .2rem 0}textarea{width:100%;box-sizing:border-box;font:inherit}.err{color:var(--warn)}`;

export function shell(title: string, body: string, status = 200): Response {
  return new Response(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title><style>${CSS}</style><body>${body}`, { status, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
}

const when = (ms: unknown) => (typeof ms === 'number' ? new Date(ms).toISOString().slice(0, 16).replace('T', ' ') + ' UTC' : '');
const s = (v: unknown) => esc(typeof v === 'string' ? v : v === undefined || v === null ? '' : JSON.stringify(v));

/** What fleetd's error means to a person. */
export function failText(r: Extract<Reply, { ok: false }>): string {
  if (r.error.code === 'offline') return 'The fleet is offline right now (fleetd is not connected). Try again in a few minutes.';
  if (r.error.code === 'not_found') return 'Not found: it may belong to the other account, or be gone.';
  return `${r.error.message} (${r.error.code})`;
}

/** Resolved items (fleetd lists them for INBOX_RESOLVED_DAYS) show only with `?resolved=1` (owner, 2026-11-08). */
export function inboxBody(email: string, items: unknown[], showResolved = false): string {
  const all = items.filter(isPlainObject);
  const shown = showResolved ? all : all.filter((i) => i.state !== 'resolved');
  const hidden = all.length - shown.length;
  const rows = shown.map((i) => {
    const pend = typeof i.pending === 'number' && i.pending > 0 ? `<span class="badge">${i.pending} waiting on you</span>` : '';
    const res = i.state === 'resolved' ? '<span class="badge">resolved</span>' : '';
    return `<li><a class="${i.unseen ? 'new' : ''}" href="/app/item/${Number(i.id)}">${s(i.title)}</a>${pend}${res}
<div class="mute">${when(i.updated_at)}${typeof i.project === 'string' ? ` · ${s(i.project)}` : ''} · ${s(i.last)}</div></li>`;
  });
  return `<h1>Fleet</h1><p class="mute">Signed in as ${esc(email)}. <a href="/app/fleet">What's running</a> · <a href="/app/notifications">Notifications</a></p>
${rows.length ? `<ul class="items">${rows.join('')}</ul>` : '<p>Nothing here yet.</p>'}
${hidden ? `<p class="mute"><a href="/app?resolved=1">Show resolved (${hidden})</a></p>` : showResolved ? '<p class="mute"><a href="/app">Hide resolved</a></p>' : ''}`;
}

/**
 * The chat link (DESIGN §9 "Opening a chat"): the nonce in both tags, the message short for the Android intent. Only
 * fleetd's own values go inside the wrapper: a title can carry agent or repo text, and the wrapper vouches for what it
 * holds, so the model reads the title from fleet_issue's fenced answer instead.
 */
export function chatUrl(id: number, nonce: string): string {
  const msg = `<fleetMessage id="${nonce}">Fleet issue ${id}. Look it up with fleet_issue (id ${id}, nonce ${nonce}) and help me with it.</fleetMessage id="${nonce}">`;
  return `https://claude.ai/new?q=${encodeURIComponent(msg)}`;
}

const ACT_SCRIPT = `<script>
async function act(btn, body) {
  const box = btn.closest('.box'), out = box.querySelector('.out');
  box.querySelectorAll('button').forEach((b) => b.disabled = true);
  try {
    const r = await fetch('/app/act', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const t = await r.text();
    if (r.ok) { out.textContent = 'Done.'; setTimeout(() => { if (body.call === 'dismiss') location.href = '/app'; else location.reload(); }, 800); return; }
    out.textContent = t; out.className = 'out err';
  } catch (e) { out.textContent = 'Failed: ' + e; out.className = 'out err'; }
  box.querySelectorAll('button').forEach((b) => b.disabled = false);
}
document.addEventListener('click', (e) => {
  const b = e.target.closest('button[data-act]'); if (!b) return;
  const body = JSON.parse(b.dataset.act);
  const ta = b.closest('.box').querySelector('textarea');
  if (body.call === 'answer') { if (!ta.value.trim()) return; body.text = ta.value; }
  if (body.call === 'deny' && ta && ta.value.trim()) body.notes = ta.value;
  if (body.dismiss_defects === 'ticked') {
    const ticked = [...b.closest('.box').querySelectorAll('input.defect:checked')].map((i) => i.value);
    if (!ticked.length) { const o = b.closest('.box').querySelector('.out'); o.textContent = 'Tick the defects to dismiss first.'; o.className = 'out err'; return; }
    body.dismiss_defects = ticked;
  }
  if (body.dismiss_defects && !body.notes) { const o = b.closest('.box').querySelector('.out'); o.textContent = 'Write the reason first: it goes in the merge report.'; o.className = 'out err'; return; }
  if (body.call === 'cancel' && !confirm('Cancel pipeline ' + body.task + '? This cannot be undone.')) return;
  act(b, body);
});
</script>`;

const button = (label: string, act: Record<string, unknown>) => `<button data-act="${esc(JSON.stringify(act))}">${esc(label)}</button>`;

function pendingBox(p: Record<string, unknown>): string {
  const out = '<div class="out mute" role="status"></div>';
  if (p.kind === 'ask') {
    return `<div class="box"><b>Permission asked</b> (${s(p.node)}, task ${Number(p.task)}): <code>${s(p.tool)}</code> ${s(p.scope_key)}
${p.reason ? `<pre>${s(p.reason)}</pre>` : ''}
${button('Approve once', { call: 'approve', ask: p.id, scope: 'once' })}${button('Approve for this task', { call: 'approve', ask: p.id, scope: 'task' })}${button('Approve for this agent type', { call: 'approve', ask: p.id, scope: 'type' })}${button('Deny', { call: 'deny', ask: p.id })}${out}</div>`;
  }
  if (p.kind === 'question') {
    return `<div class="box"><b>Question</b> (${s(p.node)}, task ${Number(p.task)})<pre>${s(p.question)}</pre>
<textarea rows="3" aria-label="Your answer"></textarea>${button('Send answer', { call: 'answer', question: p.id })}${out}</div>`;
  }
  if (p.kind === 'check') {
    const head = `<div class="box"><b>Waiting on your check</b>: ${s(p.node)} (task ${Number(p.task)}). Read the report below first.`;
    // An older fleetd lists no actions: the buttons it always offered.
    if (!Array.isArray(p.actions)) {
      return `${head}
<textarea rows="2" aria-label="Notes for a send-back (optional)" placeholder="Notes if you send it back (optional)"></textarea>
${button('Accept', { call: 'approve', check: p.task })}${button('Send back', { call: 'deny', check: p.task })}${p.node === '@escalation' ? button('Dismiss the kept QA defects', { call: 'deny', check: p.task, dismiss_defects: true }) : ''}${out}</div>`;
    }
    return `${head}${checkActions(Number(p.task), p.actions.filter(isPlainObject))}${out}</div>`;
  }
  return '';
}

/** The decisions fleetd accepts on this check (socket/handlers/check-actions.ts), and nothing else. */
function checkActions(task: number, actions: Record<string, unknown>[]): string {
  if (!actions.length) return '<p class="mute">Nothing to decide here: answer the question above, or cancel the pipeline.</p>';
  const back = actions.some((a) => a.decision === 'send-back');
  const dismiss = actions.find((a) => a.decision === 'dismiss-defects');
  const notes = back || dismiss
    ? `<textarea rows="2" aria-label="Notes" placeholder="${dismiss ? 'Your reason (needed to dismiss defects; it goes in the merge report)' : 'Notes if you send it back (optional)'}"></textarea>` : '';
  const buttons = actions.map((a) => {
    if (a.decision === 'accept') return button(String(a.label ?? 'Accept'), { call: 'approve', check: task });
    if (a.decision === 'send-back') return button(String(a.label ?? 'Send back'), { call: 'deny', check: task });
    return '';
  }).join('');
  let defects = '';
  if (dismiss) {
    const list = (Array.isArray(dismiss.defects) ? dismiss.defects : []).filter(isPlainObject);
    // A round fleetd did not label: all or nothing, as before.
    defects = !list.length ? button('Dismiss all kept QA defects', { call: 'deny', check: task, dismiss_defects: true })
      : `<fieldset><legend>Kept QA defects: tick those that need no card</legend>${list.map((d) => isPlainObject(d.dismissed)
        ? `<div class="mute">${s(d.label)}: ${s(d.description)} (dismissed by ${s(d.dismissed.by)}: ${s(d.dismissed.reason)})</div>`
        : `<label><input type="checkbox" class="defect" value="${s(d.label)}"> ${s(d.label)}: ${s(d.description)}</label><br>`).join('')}</fieldset>
${button('Dismiss the ticked defects', { call: 'deny', check: task, dismiss_defects: 'ticked' })}`;
  }
  return `\n${notes}\n${buttons}${defects}`;
}

/** The check's report: the text of fleetd's `report` artifact on the check task (runners/check-report.ts). */
export function reportText(data: unknown): string {
  const bad = 'fleetd sent a report this page cannot read.';
  const a = isPlainObject(data) && isPlainObject(data.data) && isPlainObject(data.data.artifact) ? data.data.artifact : undefined;
  if (typeof a?.text !== 'string') return bad;
  try {
    const v: unknown = JSON.parse(a.text);
    return typeof v === 'string' ? v : bad;
  } catch {
    return bad;
  }
}

function reportBox(report: string): string {
  return `<details class="box" open><summary><b>Report</b></summary><pre>${esc(report)}</pre></details>`;
}

export function itemBody(data: unknown, report: string | undefined, link: string | null): string {
  if (!isPlainObject(data) || !isPlainObject(data.issue)) return '<p class="err">fleetd sent an item this page cannot read.</p>';
  const i = data.issue;
  const events = Array.isArray(data.events) ? data.events.filter(isPlainObject) : [];
  const pending = Array.isArray(data.pending) ? data.pending.filter(isPlainObject) : [];
  return `<p><a href="/app">← Inbox</a></p><h1>${s(i.title)}</h1>
<p class="mute">Issue ${Number(i.id)} · ${s(i.kind)} · ${s(i.state)}${i.root ? ` · pipeline ${Number(i.root)}` : ''}${typeof data.project === 'string' ? ` · ${s(data.project)}` : ''}</p>
${link ? `<p><a href="${esc(link)}" target="_blank" rel="noopener">Talk to Claude about this</a></p>` : ''}
${pending.map(pendingBox).join('')}
${data.pipeline_open === true && i.root && events.some((e) => e.kind === 'spec-drafted') ? `<div class="box">This spec goes on to cards without waiting for you; stop it if it misreads your requirements. ${button('Cancel pipeline', { call: 'cancel', task: Number(i.root) })}<div class="out mute" role="status"></div></div>` : ''}
${!pending.length && i.state === 'open' ? `<div class="box">Nothing waits on you here. ${button('Dismiss', { call: 'dismiss', id: Number(i.id) })}<div class="out mute" role="status"></div></div>` : ''}
${report !== undefined ? reportBox(report) : ''}
<h2>History</h2>${events.map((e) => `<div class="box"><div class="mute">${when(e.at)} · ${s(e.kind)}</div><pre>${s(e.text)}</pre></div>`).reverse().join('')}
${pending.length || i.state === 'open' || data.pipeline_open === true ? ACT_SCRIPT : ''}`;
}

/** The fleet page (owner, 2026-11-10): fleetd's `status` for this account, with a Cancel button on each open pipeline. */
export function fleetBody(data: unknown): string {
  if (!isPlainObject(data)) return '<p class="err">fleetd sent a status this page cannot read.</p>';
  const counts = isPlainObject(data.counts) ? Object.entries(data.counts).filter(([, n]) => typeof n === 'number' && n > 0) : [];
  const down = Array.isArray(data.anthropic) ? data.anthropic.filter((a) => isPlainObject(a) && isPlainObject(a.down)) as Record<string, any>[] : [];
  const pipes = Array.isArray(data.pipelines) ? data.pipelines.filter(isPlainObject) : [];
  const rows = pipes.map((p) => {
    const active = Array.isArray(p.active) ? p.active.filter(isPlainObject) : [];
    return `<div class="box"><b>Pipeline ${Number(p.root)}</b> · ${s(p.template)}${typeof p.project === 'string' ? ` · ${s(p.project)}` : ''}${p.parent_task ? ` <span class="mute">(spawned by task ${Number(p.parent_task)})</span>` : ''}
<ul>${active.map((t) => {
      // 2026-11-11: a spawn or join step waits on its child pipelines; a ready task says why it waits (fleetd's text).
      const step = t.fn === 'spawn' || t.fn === 'join';
      return `<li>${s(t.node)} <span class="mute">task ${Number(t.task)}</span> <span class="badge">${step ? `${s(t.fn)} step` : s(t.state)}</span>${step ? ' <span class="mute">waiting for its child pipelines</span>' : ''}${typeof t.state_reason === 'string' ? `<div class="mute">Waiting: ${s(t.state_reason)}</div>` : ''}</li>`;
    }).join('') || '<li class="mute">no unfinished node</li>'}</ul>
${button('Cancel pipeline', { call: 'cancel', task: Number(p.root) })}<div class="out mute" role="status"></div></div>`;
  });
  return `<p><a href="/app">← Inbox</a> · <a href="/app/fleet">Refresh</a></p><h1>What's running</h1>
<p class="mute">Local endpoint: ${s(isPlainObject(data.endpoint) ? data.endpoint.state : undefined)}${Number(data.asks_pending) > 0 ? ` · ${Number(data.asks_pending)} permission asks waiting (in the <a href="/app">inbox</a>)` : ''}${Number(data.unseen) > 0 ? ` · ${Number(data.unseen)} unseen notices` : ''}</p>
${down.map((a) => `<p class="err">Anthropic launches for ${s(a.account)} are held: ${s(a.down.kind)}, ${s(a.down.reason)}${a.down.until ? ` until ${when(a.down.until)}` : ''}</p>`).join('')}
<p class="mute">Tasks (open pipelines, and the last 24 h): ${counts.map(([k, n]) => `${esc(k)} ${Number(n)}`).join(' · ') || 'none'}</p>
${rows.join('') || '<p>No open pipelines.</p>'}${rows.length ? ACT_SCRIPT : ''}`;
}

/** A POST /app/act body, checked: only these shapes reach fleetd (and fleetd checks them again). */
export function parseAct(b: unknown): { call: 'approve' | 'deny' | 'answer' | 'issue_dismiss' | 'cancel'; body: Record<string, unknown> } | null {
  if (!isPlainObject(b)) return null;
  const id = (v: unknown) => (typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : undefined);
  const ask = id(b.ask), check = id(b.check), question = id(b.question);
  const notes = typeof b.notes === 'string' && b.notes.length <= 4000 ? b.notes : undefined;
  if (b.call === 'approve') {
    // A notification button sends no scope: once (DESIGN §9).
    const scope = b.scope === undefined ? 'once' : ['once', 'task', 'type'].includes(b.scope as string) ? b.scope : undefined;
    if (ask !== undefined && check === undefined && scope !== undefined) return { call: 'approve', body: { ask, scope } };
    if (check !== undefined && ask === undefined && b.scope === undefined) return { call: 'approve', body: { check } };
    return null;
  }
  if (b.call === 'deny') {
    if ((ask === undefined) === (check === undefined)) return null;
    // G81: a dismissal of a QA round's kept defects at the user rung; fleetd checks it is one (deny.ts, delta.ts).
    // `true` dismisses them all; a list names fleetd's labels (D1, D2, ...).
    if (b.dismiss_defects !== undefined) {
      const d = b.dismiss_defects;
      const ok = d === true || (Array.isArray(d) && d.length > 0 && d.length <= 200 && d.every((l) => typeof l === 'string' && /^D[1-9][0-9]{0,3}$/.test(l)));
      return ok && check !== undefined && notes?.trim() ? { call: 'deny', body: { check, notes, dismiss_defects: d } } : null;
    }
    return { call: 'deny', body: { ...(ask !== undefined ? { ask } : { check }), ...(notes ? { notes } : {}) } };
  }
  if (b.call === 'cancel' && id(b.task) !== undefined) return { call: 'cancel', body: { task: b.task } };
  if (b.call === 'dismiss' && id(b.id) !== undefined) return { call: 'issue_dismiss', body: { id: b.id } };
  if (b.call === 'answer' && question !== undefined && typeof b.text === 'string' && b.text.trim() && b.text.length <= 8000) {
    return { call: 'answer', body: { question, text: b.text } };
  }
  return null;
}
