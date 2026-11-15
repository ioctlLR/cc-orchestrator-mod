// gc (STEP-2-PLAN §3 8c; DESIGN §4 Cleanup "/fleet gc runs both passes on demand", §9 the owner's tools).
// Rules: describe('gc (gc.ts)') in test/socket/handlers-step2.test.ts. Acting, no envelope (2026-11-15,
// so `fleet gc` works from a terminal): the PEER's account must be the engineer (any other account, fleetd's uid or a
// non-account uid is 403 and no pass runs; G343). It runs 6d's retention() and stale() once each, then pruneIncoming() (G148), and
// answers counts. startup() (leftover worktrees and refs of ended pipelines) and the clones' git gc() are not
// run here (G344, G351). A pass's codeless Error is 500 with its text not answered (common.ts rule 5).

import type { z } from 'zod';

import type { FleetConfig } from '../../config/types.ts';
import type { Cleanup } from '../../runners/cleanup.ts';
import type { Store } from '../../store/store.ts';
import type { CallSpec } from '../protocol.ts';
import { forbidden, peerAccount, guard, strict } from './common.ts';

const schema = strict({});

type Req = z.infer<typeof schema>;

export interface GcRes {
  retention: number;
  stale: { marked: number; cancelled: number };
  /** pruneIncoming's quarantine dirs removed. */
  incoming: number;
}

export interface GcDeps {
  store: Store;
  config: () => FleetConfig;
  cleanup: Pick<Cleanup, 'retention' | 'stale' | 'startup' | 'pruneIncoming'>;
}

export function gcCall(deps: GcDeps): CallSpec<Req, GcRes> {
  return {
    name: 'gc',
    acting: true,
    envelope: false,
    schema,
    handler: async (_req, ctx) => {
      const account = peerAccount(ctx);
      if (deps.config().accounts.get(account)?.engineer !== true) throw forbidden('gc is the engineer\'s');
      return guard(async () => {
        const retention = await deps.cleanup.retention();
        const stale = await deps.cleanup.stale();
        const incoming = await deps.cleanup.pruneIncoming();
        return {
          retention: retention.length,
          stale: { marked: stale.marked.length, cancelled: stale.cancelled.length },
          incoming: incoming.length,
        };
      });
    },
  };
}
