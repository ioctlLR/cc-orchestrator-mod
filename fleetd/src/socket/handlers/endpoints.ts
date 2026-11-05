// endpoints (STEP-1-PLAN §2.6, §3 6c; G10). Not acting, but the PEER decides what it sees: an
// allowlisted peer (ctx.actingAccount set) gets the monitor's view verbatim plus the key status
// without the key itself; any other peer (the fleet uid, under --dev only) gets the view with no key
// field and a config_error health reduced to { state: 'config_error' } (its reason and message
// are the key's status). The key's bytes never appear in any answer.
// Rules: describe('endpoints (endpoints.ts)') in test/socket/handlers.test.ts.

import { z } from 'zod';

import type { EndpointView } from '../../router/monitor.ts';
import type { RouterKeyResult } from '../../router/router-key.ts';
import type { CallSpec } from '../protocol.ts';
import { strict, visibleHealth, type VisibleHealth } from './common.ts';
import type { HandlerDeps } from './index.ts';

const schema = strict({});

type Req = z.infer<typeof schema>;

/** The key status without the key itself (G10). */
export type KeyStatusView = { ok: true } | { ok: false; reason: 'key_missing' | 'key_mode'; message: string };

export function keyStatusView(r: RouterKeyResult): KeyStatusView {
  return r.ok ? { ok: true } : { ok: false, reason: r.reason, message: r.message };
}

export type EndpointsRes = Omit<EndpointView, 'health'> & { health: VisibleHealth; key?: KeyStatusView };

export function endpointsCall(deps: HandlerDeps): CallSpec<Req, EndpointsRes> {
  return {
    name: 'endpoints',
    acting: false,
    schema,
    handler: (_req, ctx) => {
      const view = deps.monitor.view();
      const allowlisted = ctx.actingAccount !== undefined;
      if (allowlisted) return { ...view, key: keyStatusView(deps.keyStatus()) };
      return { ...view, health: visibleHealth(view.health, false) };
    },
  };
}
