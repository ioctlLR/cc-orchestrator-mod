// The inbox (STEP-5-PLAN items 8–9): pages from fleetd's answers over a real uplink socket, every fleetd value escaped,
// actions checked before they reach fleetd, the chat link's nonce in both tags, and the notification's ask buttons.
import { env as testEnv } from 'cloudflare:test';
import { exports } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { seal } from '../src/app.ts';
import type { Env } from '../src/env.ts';
import { esc } from '../src/util.ts';
import { chatUrl, inboxBody, itemBody, parseAct } from '../src/inbox.ts';

const env = testEnv as unknown as Env;
const worker = (exports as unknown as { default: Fetcher }).default;
const session = async () => `fleet_session=${await seal('test-session-key', { google_sub: 'web-sub', email: 'a@example.com', exp: Date.now() + 60_000 })}`;

/** fleetd's side of the uplink: answers each call with `answer(call, body)` and records the frames. */
async function fleetd(answer: (call: string, body: Record<string, unknown>) => object) {
  const res = await worker.fetch('https://fleet.test/uplink', { headers: { Upgrade: 'websocket', Authorization: 'Bearer test-uplink-key' } });
  const ws = res.webSocket!;
  ws.accept();
  const frames: Record<string, unknown>[] = [];
  ws.addEventListener('message', (e) => {
    const f = JSON.parse(e.data as string) as Record<string, unknown> & { body: Record<string, unknown> };
    if (typeof f.id !== 'string') return;
    frames.push(f);
    ws.send(JSON.stringify({ id: f.id, ...answer(f.call as string, f.body) }));
  });
  return { ws, frames };
}

const get = async (path: string) => worker.fetch(`https://fleet.test${path}`, { headers: { Cookie: await session() }, redirect: 'manual' });

describe('the inbox pages', () => {
  it('hides resolved items behind a link unless asked', () => {
    const items = [{ id: 1, title: 'open one', state: 'open' }, { id: 2, title: 'done one', state: 'resolved' }];
    const def = inboxBody('a@b', items);
    expect(def).toContain('open one');
    expect(def).not.toContain('done one');
    expect(def).toContain('href="/app?resolved=1">Show resolved (1)');
    const all = inboxBody('a@b', items, true);
    expect(all).toContain('done one');
    expect(all).toContain('Hide resolved');
    expect(inboxBody('a@b', [items[0]])).not.toContain('resolved');
  });

  it("shows each item's project, escaped, and nothing for an item without one", () => {
    const list = inboxBody('a@b', [{ id: 1, title: 't', state: 'open', project: 'local/afward/<RoadToHighcrest>' }, { id: 2, title: 'u', state: 'open', project: null }]);
    expect(list).toContain(' · local/afward/&#60;RoadToHighcrest&#62; · ');
    expect(list).not.toContain('null');
    expect(itemBody({ issue: { id: 1, title: 't', kind: 'ask', state: 'open', root: 5 }, events: [], pending: [], project: 'GitHub/ioctlLR/Rounds' }, undefined, null))
      .toContain('pipeline 5 · GitHub/ioctlLR/Rounds');
  });

  it('lists items on the web channel, escaped, and says so when the fleet is offline', async () => {
    const offline = await (await get('/app')).text();
    expect(offline).toContain('The fleet is offline');
    const { ws, frames } = await fleetd(() => ({ ok: true, data: { items: [
      { id: 3, kind: 'ask', title: '<img src=x onerror=alert(1)>', state: 'open', updated_at: 0, unseen: true, pending: 2, last: 'ask 9' },
    ] } }));
    const page = await (await get('/app')).text();
    expect(frames[0]).toMatchObject({ channel: 'web', google_sub: 'web-sub', call: 'issues', body: {} });
    expect(page).toContain('href="/app/item/3"');
    expect(page).toContain('2 waiting on you');
    expect(page).not.toContain('<img');
    ws.close();
  });

  it('the fleet page shows status on the web channel, escaped, with a Cancel per pipeline', async () => {
    const { ws, frames } = await fleetd(() => ({ ok: true, data: {
      counts: { running: 1, queued: 2, done: 0 }, asks_pending: 1, unseen: 4, endpoint: { state: 'up' },
      anthropic: [{ account: 'owner', down: { kind: 'rate_limit', reason: '<b>x</b>' } }],
      pipelines: [{ root: 7, template: 'software', project: 'local/a/b', active: [{ task: 9, node: '<script>', state: 'running' },
        { task: 10, node: 'implement', state: 'ready', fn: 'produce', state_reason: 'account owner is at its usage cap <i>' },
        { task: 11, node: 'cards-done', state: 'running', fn: 'join' }] }],
    } }));
    const page = await (await get('/app/fleet')).text();
    expect(frames[0]).toMatchObject({ channel: 'web', call: 'status', body: {} });
    expect(page).toContain('Pipeline 7');
    expect(page).toContain('running 1 · queued 2');
    expect(page).toContain('4 unseen notices');   // G101
    expect(page).toContain(esc(JSON.stringify({ call: 'cancel', task: 7 })));
    expect(page).toContain('&#60;script&#62; <span class="mute">task 9');
    expect(page).not.toContain('<b>x');
    expect(page).toContain('Waiting: account owner is at its usage cap &#60;i&#62;');
    expect(page).toContain('<span class="badge">join step</span> <span class="mute">waiting for its child pipelines</span>');
    ws.close();
  });

  it('G81: an escalation at the user rung offers the dismissal of the kept QA defects', async () => {
    const { ws } = await fleetd((call) => {
      if (call === 'issue_open') {
        return { ok: true, data: { issue: { id: 6, kind: 'escalation', title: 'Escalation: spec', state: 'open', root: 40 }, events: [],
          pending: [{ kind: 'check', task: 44, node: '@escalation' }] } };
      }
      if (call === 'result') return { ok: true, data: { task: { id: 44 }, data: { artifact: { name: 'report', text: JSON.stringify('Escalation from decompose') } } } };
      if (call === 'issue_link') return { ok: true, data: { nonce: 'N0nce-abc' } };
      return { ok: false, error: { code: 'bad_request', message: call } };
    });
    const page = await (await get('/app/item/6')).text();
    expect(page).toContain('Dismiss the kept QA defects');
    expect(page).toContain('&#34;dismiss_defects&#34;:true');
    ws.close();
  });

  it("an item opens with issue_open, shows its buttons and chat link, and a check's report", async () => {
    const { ws, frames } = await fleetd((call) => {
      if (call === 'issue_open') {
        return { ok: true, data: {
          issue: { id: 5, kind: 'merge-approval', title: 'Merge "x"', state: 'open', root: 40 },
          events: [{ at: 0, kind: 'merge-approval', text: '<script>bad()</script>' }],
          pending: [{ kind: 'ask', id: 9, task: 41, node: 'impl', tool: 'Bash', scope_key: 'Bash:npm publish', reason: null },
            { kind: 'check', task: 42, node: 'approve' }, { kind: 'question', id: 3, task: 43, node: 'facts', question: 'which db?' }],
        } };
      }
      if (call === 'result') return { ok: true, data: { task: { id: 42 }, data: { artifact: { name: 'report', text: JSON.stringify('== Cards (1) ==\n1. dates <b>: integrated') } } } };
      if (call === 'issue_link') return { ok: true, data: { nonce: 'N0nce-abc' } };
      return { ok: false, error: { code: 'bad_request', message: call } };
    });
    const r = await get('/app/item/5');
    const page = await r.text();
    expect(r.status).toBe(200);
    expect(frames.map((f) => [f.call, f.body])).toEqual([['issue_open', { id: 5 }], ['result', { task: 42, artifact: 'report' }], ['issue_link', { id: 5 }]]);
    expect(page).not.toContain('<script>bad');
    expect(page).toContain('== Cards (1) ==\n1. dates &#60;b&#62;: integrated');
    expect(page).not.toContain('&#34;artifact&#34;');
    expect(page).toContain('Approve once');
    expect(page).toContain('Send answer');
    expect(page).not.toContain('Dismiss the kept QA defects');   // G81: a template check (approve) has no dismissal
    expect(page).toContain(chatUrl(5, 'N0nce-abc').replace(/&/g, '&#38;').replace(/"/g, '&#34;'));
    expect((await get('/app/item/abc')).status).toBe(404);
    ws.close();
  });

  it('POST /app/act sends only the checked shapes, with JSON from this origin and a session', async () => {
    const { ws, frames } = await fleetd((call, body) => (body.ask === 404 ? { ok: false, error: { code: 'not_found', message: 'ask 404' } } : { ok: true, data: {} }));
    const post = async (body: unknown, h: Record<string, string> = {}) => worker.fetch('https://fleet.test/app/act', {
      method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json', Cookie: await session(), ...h } });
    expect((await post({ call: 'approve', ask: 7 })).status).toBe(204);
    expect(frames.at(-1)).toMatchObject({ channel: 'web', call: 'approve', body: { ask: 7, scope: 'once' } });
    expect((await post({ call: 'approve', ask: 7 }, { Origin: 'https://evil.example' })).status).toBe(403);
    expect((await post({ call: 'cancel', id: 7 })).status).toBe(400);
    expect((await post({ call: 'approve', ask: 404 })).status).toBe(404);
    const noSession = await worker.fetch('https://fleet.test/app/act', { method: 'POST', body: '{}', headers: { 'Content-Type': 'application/json' } });
    expect(noSession.status).toBe(401);
    const form = await worker.fetch('https://fleet.test/app/act', { method: 'POST', body: 'call=approve', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: await session() } });
    expect(form.status).toBe(415);
    ws.close();
  });
});

describe('helpers', () => {
  it('itemBody offers Dismiss only on an open item with nothing pending', () => {
    const issue = { id: 7, title: 't', kind: 'completion', state: 'open' };
    expect(itemBody({ issue, events: [], pending: [] }, undefined, null)).toContain('&#34;dismiss&#34;');
    expect(itemBody({ issue: { ...issue, state: 'resolved' }, events: [], pending: [] }, undefined, null)).not.toContain('Dismiss');
    expect(itemBody({ issue, events: [], pending: [{ kind: 'question', id: 1, task: 2, question: 'q' }] }, undefined, null)).not.toContain('Dismiss');
  });

  it("a check renders only the actions fleetd lists (owner, 2026-11-15), the kept defects escaped, with checkboxes", () => {
    const issue = { id: 9, title: 't', kind: 'escalation', state: 'open', root: 40 };
    const rung = { kind: 'check', task: 44, node: '@escalation', actions: [
      { decision: 'accept', label: 'Retry task 43 (node check-cards)' },
      { decision: 'dismiss-defects', label: 'Dismiss kept QA defects', defects: [
        { label: 'D1', description: 'dates <b>off</b>' },
        { label: 'D2', description: 'flaky', dismissed: { by: 'fable', reason: 'already <i>fixed' } }] }] };
    const page = itemBody({ issue, events: [], pending: [rung] }, undefined, null);
    expect(page).toContain('Retry task 43 (node check-cards)');
    expect(page).not.toContain('Send back');
    expect(page).toContain('<input type="checkbox" class="defect" value="D1"> D1: dates &#60;b&#62;off&#60;/b&#62;');
    expect(page).not.toContain('value="D2"');   // already dismissed: shown, not offered
    expect(page).toContain('D2: flaky (dismissed by fable: already &#60;i&#62;fixed)');
    expect(page).toContain('&#34;dismiss_defects&#34;:&#34;ticked&#34;');
    // A template check without send_back (a merge approval): Accept only.
    const merge = itemBody({ issue, events: [], pending: [{ kind: 'check', task: 50, node: 'merge-approval', actions: [{ decision: 'accept', label: 'Accept' }] }] }, undefined, null);
    expect(merge).toContain('&#34;approve&#34;');
    expect(merge).not.toContain('&#34;deny&#34;');
    expect(merge).not.toContain('<textarea');
    // A round fleetd did not label: dismiss all, as before.
    const old = itemBody({ issue, events: [], pending: [{ ...rung, actions: [{ decision: 'dismiss-defects', label: 'x', defects: [] }] }] }, undefined, null);
    expect(old).toContain('&#34;dismiss_defects&#34;:true');
    // No actions (a question's rung): nothing to press.
    expect(itemBody({ issue, events: [], pending: [{ kind: 'check', task: 45, node: '@question', actions: [] }] }, undefined, null)).not.toContain('data-act="{&#34;call&#34;:&#34;approve');
  });

  it('D-P7: a drafted-spec notice offers Cancel pipeline while the pipeline is open, whatever came after it', () => {
    const issue = { id: 8, title: 'Spec drafted', kind: 'spec-drafted', state: 'open', root: 12 };
    const notice = { at: 1, kind: 'spec-drafted', text: 'The spec goes on to cards' };
    const later = { at: 2, kind: 'wait', text: 'waiting for the GPU' };
    const cancel = '{&#34;call&#34;:&#34;cancel&#34;,&#34;task&#34;:12}';
    expect(itemBody({ issue, events: [notice, later], pending: [], pipeline_open: true }, undefined, null)).toContain(cancel);
    expect(itemBody({ issue: { ...issue, state: 'resolved' }, events: [notice], pending: [], pipeline_open: true }, undefined, null)).toContain(cancel);
    expect(itemBody({ issue, events: [notice], pending: [], pipeline_open: false }, undefined, null)).not.toContain(cancel);
    expect(itemBody({ issue, events: [later], pending: [], pipeline_open: true }, undefined, null)).not.toContain(cancel);
  });

  it('parseAct', () => {
    expect(parseAct({ call: 'approve', ask: 1, scope: 'type' })).toEqual({ call: 'approve', body: { ask: 1, scope: 'type' } });
    expect(parseAct({ call: 'approve', ask: 1, scope: 'forever' })).toBeNull();
    expect(parseAct({ call: 'approve', check: 2 })).toEqual({ call: 'approve', body: { check: 2 } });
    expect(parseAct({ call: 'approve', check: 2, scope: 'once' })).toBeNull();
    expect(parseAct({ call: 'approve', ask: 1, check: 2 })).toBeNull();
    expect(parseAct({ call: 'deny', check: 2, notes: 'redo' })).toEqual({ call: 'deny', body: { check: 2, notes: 'redo' } });
    expect(parseAct({ call: 'deny' })).toBeNull();
    // G81 (owner, 2026-11-15): a dismissal of a QA round's kept defects needs a check and its reason.
    expect(parseAct({ call: 'deny', check: 2, notes: 'already fixed', dismiss_defects: true }))
      .toEqual({ call: 'deny', body: { check: 2, notes: 'already fixed', dismiss_defects: true } });
    expect(parseAct({ call: 'deny', check: 2, dismiss_defects: true })).toBeNull();
    expect(parseAct({ call: 'deny', check: 2, notes: '  ', dismiss_defects: true })).toBeNull();
    expect(parseAct({ call: 'deny', ask: 1, notes: 'x', dismiss_defects: true })).toBeNull();
    expect(parseAct({ call: 'deny', check: 2, notes: 'x', dismiss_defects: 'yes' })).toBeNull();
    // Owner, 2026-11-15: or some of them, by fleetd's labels.
    expect(parseAct({ call: 'deny', check: 2, notes: 'x', dismiss_defects: ['D2'] })).toEqual({ call: 'deny', body: { check: 2, notes: 'x', dismiss_defects: ['D2'] } });
    expect(parseAct({ call: 'deny', check: 2, notes: 'x', dismiss_defects: [] })).toBeNull();
    expect(parseAct({ call: 'deny', check: 2, notes: 'x', dismiss_defects: ['D0'] })).toBeNull();
    expect(parseAct({ call: 'deny', check: 2, notes: 'x', dismiss_defects: ['<b>'] })).toBeNull();
    expect(parseAct({ call: 'deny', check: 2, notes: 'x', dismiss_defects: 'ticked' })).toBeNull();
    expect(parseAct({ call: 'answer', question: 3, text: 'postgres' })).toEqual({ call: 'answer', body: { question: 3, text: 'postgres' } });
    expect(parseAct({ call: 'answer', question: 3, text: '  ' })).toBeNull();
    expect(parseAct({ call: 'approve', ask: -1 })).toBeNull();
    expect(parseAct('approve')).toBeNull();
    expect(parseAct({ call: 'dismiss', id: 4 })).toEqual({ call: 'issue_dismiss', body: { id: 4 } });
    expect(parseAct({ call: 'dismiss', id: '4' })).toBeNull();
    expect(parseAct({ call: 'issue_dismiss', id: 4 })).toBeNull();
    expect(parseAct({ call: 'cancel', task: 7 })).toEqual({ call: 'cancel', body: { task: 7 } });
    expect(parseAct({ call: 'cancel', task: '7' })).toBeNull();
    expect(parseAct({ call: 'retry', task: 7 })).toBeNull();
  });

  it('chatUrl carries the nonce in both tags and stays short', () => {
    const u = chatUrl(12, 'abc');
    expect(u.startsWith('https://claude.ai/new?q=')).toBe(true);
    const msg = decodeURIComponent(u.slice('https://claude.ai/new?q='.length));
    expect(msg.startsWith('<fleetMessage id="abc">')).toBe(true);
    expect(msg.endsWith('</fleetMessage id="abc">')).toBe(true);
    expect(msg).toContain('nonce abc');
    expect(msg).not.toContain('Merge');
    expect(u.length).toBeLessThan(600);
  });

  it('the service worker shows ask buttons and posts them', async () => {
    const sw = await (await worker.fetch('https://fleet.test/sw.js')).text();
    expect(sw).toContain("action: 'approve'");
    expect(sw).toContain('/app/act');
  });
});
