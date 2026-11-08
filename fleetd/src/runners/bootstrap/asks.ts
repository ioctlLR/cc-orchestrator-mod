// The bootstrap's asks (G423; DESIGN §4 Bootstrap "Policy comes from fleetd", §6 grey zone, §9; G50): index.ts's
// BootstrapAsks over the policy gate's asks. Rules pinned in test/runners/bootstrap/asks.test.ts:
// - Never blocks: the scheduler's tick awaits every launch, so a bootstrap waiting on a person would stop the fleet.
//   A pending ask is 'pending' at once (`wait` is ignored); the launch is deferred (BootstrapPending) and the
//   scheduler skips the root until the ask is answered (AskRepo.pendingFor).
// - Keyed on the root, not the report's task: a resync reports under each integrate task, and a person's answer
//   must reach the next integrate of the same spec. One ask per root and finding set (input_key: the ecosystem and each finding's kind and package, not its
//   wording). A pending one is reused, never raised twice. An answer is taken once by the next bootstrap: approved
//   (once) or denied is that bootstrap's answer; after that, approved for the task still passes, anything else asks
//   again. shortcut: "taken" is in memory, so a restart lets an answered ask count once more; persist it if that matters.

import crypto from 'node:crypto';
import type { PolicyGate } from '../../policy/gate.ts';
import type { Store } from '../../store/store.ts';
import type { BootstrapAsk, BootstrapAsks } from './index.ts';

export function bootstrapAsks(d: { store: Store; gate: Pick<PolicyGate, 'raiseAsk'> }): BootstrapAsks {
  const taken = new Set<number>();
  return {
    async decide(a: BootstrapAsk) {
      const keyed = a.input.findings.map((f) => `${f.kind}\0${f.package}`).sort();
      const inputKey = crypto.createHash('sha256').update(JSON.stringify([a.input.ecosystem, keyed])).digest('hex');
      const prior = d.store.asks.latest(a.root, a.tool, inputKey);
      if (prior?.state === 'pending') return { state: 'pending', ask: prior.id };
      if (prior?.state === 'approved' && (prior.scope === 'task' || !taken.has(prior.id))) {
        taken.add(prior.id);
        return { state: 'approved', ask: prior.id };
      }
      if (prior?.state === 'denied' && !taken.has(prior.id)) {
        taken.add(prior.id);
        return { state: 'denied', ask: prior.id, ...(prior.deny_reason !== null ? { reason: prior.deny_reason } : {}) };
      }
      const id = d.gate.raiseAsk({
        task: a.root, tool: a.tool, input: a.input, input_key: inputKey,
        scope_key: `${a.input.ecosystem}: ${a.input.packages.join(', ')}`.slice(0, 500),
        reason: a.input.findings.map((f) => f.detail).join('; ').slice(0, 2000), routed_to: a.routedTo,
      });
      return { state: 'pending', ask: id };
    },
  };
}
