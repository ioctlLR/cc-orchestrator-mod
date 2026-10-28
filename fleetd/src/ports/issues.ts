// StoreIssues: FleetPorts' default `issues` sub-port (STEP-2-PLAN.md §1 "FleetPorts", §3 0e):
// raiseIssue writes through store.issues.raise, as step 1's ports did. It never throws: a store
// failure is logged (the engine calls it as an effect after its transaction has committed). The
// outbox's `key` (0b, §2.4) goes to raise, which dedupes on issue_events.effect: a re-issue with
// the same key appends no second event.

import type { Store } from '../store/store.ts';
import { log } from '../util/log.ts';
import type { IssueSpec } from '../templates/ports.ts';
import type { IssuesPort } from './fleet-ports.ts';

export class StoreIssues implements IssuesPort {
  readonly #store: Store;

  constructor(d: { store: Store }) {
    this.#store = d.store;
  }

  raiseIssue(i: IssueSpec, key?: number): void {
    try {
      const id = this.#store.issues.raise(i, key);
      log('info', 'ports: issue raised', { issue: id, account: i.account, kind: i.kind, root: i.root, effect: key });
    } catch (error) {
      log('error', 'ports: raiseIssue failed', { account: i.account, kind: i.kind, root: i.root, effect: key, error });
    }
  }
}
