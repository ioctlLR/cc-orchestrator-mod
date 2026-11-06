// An issue's Web Push (STEP-5-PLAN item 6, ruling S1): the Worker sends it; fleetd asks with one uplink frame
// { type: 'push', google_sub, title, body, tag, url, ask? } whenever an issue is raised or gets an event. Dropped (debug
// log) when the account has no google_sub or the uplink is down. tag = issue-<id>, so updates replace one notice.

import type { FleetConfig } from '../config/types.ts';
import type { Store } from '../store/store.ts';
import { log } from '../util/log.ts';
import { pendingOf } from '../socket/handlers/issue.ts';

export const PUSH_BODY_CHARS = 200;

const plain = (s: string, n: number): string => {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

export function issuePusher(d: {
  store: Store; config: () => FleetConfig; workerUrl: string;
  uplink: { send(frame: { type: string } & Record<string, unknown>): boolean };
}): (id: number) => void {
  const base = d.workerUrl.replace(/\/+$/, '');
  return (id) => {
    try {
      const issue = d.store.issues.get(id);
      if (issue === undefined) return;
      const sub = d.config().accounts.get(issue.account)?.google_sub;
      if (sub === undefined) { log('debug', 'uplink: no google_sub; issue push dropped', { issue: id }); return; }
      const last = d.store.issues.events(id).at(-1);
      // An ask raised the push: its notification gets Approve/Deny buttons (DESIGN §9; a button grants once), but only
      // while exactly one ask is pending in the tree, so a button can never act on an ask the notice does not describe
      // (asks are raised oldest first, after an age; the newest pending one may not be the raised one).
      const asks = last?.kind === 'ask' ? pendingOf(d.store, d.config(), issue).filter((p) => p.kind === 'ask') : [];
      const ask = asks.length === 1 ? asks[0] : undefined;
      const sent = d.uplink.send({
        type: 'push', google_sub: sub, title: plain(issue.title, 120), body: plain(last?.text ?? '', PUSH_BODY_CHARS),
        tag: `issue-${id}`, url: `${base}/app/item/${id}`, ...(ask !== undefined ? { ask: ask.id } : {}),
      });
      if (!sent) log('debug', 'uplink: not connected; issue push dropped', { issue: id });
    } catch (error) {
      log('warn', 'uplink: issue push failed', { issue: id, error: String(error) });
    }
  };
}
