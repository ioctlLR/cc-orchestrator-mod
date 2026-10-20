// StoreIssues: FleetPorts' default `issues` sub-port (STEP-2-PLAN.md §1 "FleetPorts", §3 0e):
// raiseIssue writes through store.issues.raise, as StepOnePorts did. It never throws: a store
// failure is logged (the engine calls it as an effect after its transaction has committed).

import type { Store } from '../store/store.ts';
import { log } from '../util/log.ts';
import type { IssueSpec } from '../templates/ports.ts';
import type { IssuesPort } from './fleet-ports.ts';

export class StoreIssues implements IssuesPort {
  readonly #store: Store;

  constructor(d: { store: Store }) {
    this.#store = d.store;
  }

  raiseIssue(i: IssueSpec): void {
    try {
      const id = this.#store.issues.raise(i);
      log('info', 'ports: issue raised', { issue: id, account: i.account, kind: i.kind, root: i.root });
    } catch (error) {
      log('error', 'ports: raiseIssue failed', { account: i.account, kind: i.kind, root: i.root, error });
    }
  }
}
