// The bootstrap's asks (G423; DESIGN §4 Bootstrap "Policy comes from fleetd", §6 grey zone, §9; G50): index.ts's
// BootstrapAsks over the policy gate's asks. Rules pinned in test/runners/bootstrap/asks.test.ts:
// - One ask per task and finding set (input_key: the ecosystem and each finding's kind and package, not its
//   wording). A pending one is reused, never raised twice (a relaunch after a restart waits on the same ask); one
//   approved for the task is approved again at once; anything else raises a new ask with its issue and push.
// - wait: polls the ask until answered (approved, denied; withdrawn reads as denied). No wait: 'pending' at once.

import crypto from 'node:crypto';
import type { PolicyGate } from '../../policy/gate.ts';
import type { Store } from '../../store/store.ts';
import type { BootstrapAsk, BootstrapAsks } from './index.ts';

export const ASK_POLL_MS = 2000;

export function bootstrapAsks(d: { store: Store; gate: Pick<PolicyGate, 'raiseAsk'>; pollMs?: number; sleep?: (ms: number) => Promise<void> }): BootstrapAsks {
  const sleep = d.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  return {
    async decide(a: BootstrapAsk, o: { wait: boolean }) {
      const keyed = a.input.findings.map((f) => `${f.kind}\0${f.package}`).sort();
      const inputKey = crypto.createHash('sha256').update(JSON.stringify([a.input.ecosystem, keyed])).digest('hex');
      const prior = d.store.asks.latest(a.task, a.tool, inputKey);
      if (prior?.state === 'approved' && prior.scope === 'task') return { state: 'approved', ask: prior.id };
      // shortcut: an ask approved once and not seen by the bootstrap that raised it (fleetd stopped between) asks again.
      const id = prior?.state === 'pending' ? prior.id : d.gate.raiseAsk({
        task: a.task, tool: a.tool, input: a.input, input_key: inputKey,
        scope_key: `${a.input.ecosystem}: ${a.input.packages.join(', ')}`.slice(0, 500),
        reason: a.input.findings.map((f) => f.detail).join('; ').slice(0, 2000), routed_to: a.routedTo,
      });
      if (!o.wait) return { state: 'pending', ask: id };
      for (;;) {
        const row = d.store.asks.get(id);
        if (row === undefined) return { state: 'denied', ask: id, reason: 'the ask is gone' };
        if (row.state === 'approved') return { state: 'approved', ask: id };
        if (row.state === 'denied') return { state: 'denied', ask: id, ...(row.deny_reason !== null ? { reason: row.deny_reason } : {}) };
        if (row.state === 'withdrawn') return { state: 'denied', ask: id, reason: 'the ask was withdrawn' };
        await sleep(d.pollMs ?? ASK_POLL_MS);
      }
    },
  };
}
