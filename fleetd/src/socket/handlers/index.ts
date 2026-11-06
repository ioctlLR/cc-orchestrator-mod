// The call table (STEP-1-PLAN §2.6, §3 6c): the ten step-1 calls that are not built-ins and not
// LATER_CALLS. SocketServer's `calls`. The rules the handlers share are in common.ts; each
// handler's rules are pinned in its describe block of test/socket/handlers.test.ts.

import type { DownState } from '../../anthropic/down.ts';
import type { AccountName } from '../../domain.ts';
import type { FleetConfig } from '../../config/types.ts';
import type { PolicyGate } from '../../policy/gate.ts';
import type { RouterMonitor } from '../../router/monitor.ts';
import type { RouterKeyResult } from '../../router/router-key.ts';
import type { Store } from '../../store/store.ts';
import type { TemplateEngine } from '../../templates/engine.ts';
import type { CallSpec } from '../protocol.ts';
import { answerCall } from './answer.ts';
import { approveCall } from './approve.ts';
import { cancelCall } from './cancel.ts';
import { createTaskCall } from './create-task.ts';
import { denyCall } from './deny.ts';
import { endpointsCall } from './endpoints.ts';
import { grantsCall } from './grants.ts';
import { retryCall } from './retry.ts';
import { revokeCall } from './revoke.ts';
import { statusCall } from './status.ts';
import { unseenCall } from './unseen.ts';
import { markSeenCall } from './issue.ts';

export interface HandlerDeps {
  engine: Pick<TemplateEngine, 'assign' | 'handle' | 'approveAhead'>;
  gate: Pick<PolicyGate, 'approve' | 'deny'>;
  monitor: Pick<RouterMonitor, 'view'>;
  /** Production: () => readRouterKey(keyFile). */
  keyStatus: () => RouterKeyResult;
  store: Store;
  /** Read per call (the daemon passes () => source.current()). */
  config: () => FleetConfig;
  /** --dev (G9: status shows it). */
  dev: boolean;
  /** G500: an Anthropic account's down state; without it status has no `anthropic` key. */
  anthropicState?: (account: AccountName) => DownState | undefined;
}

export function buildCalls(deps: HandlerDeps): CallSpec<any, any>[] {
  return [
    statusCall(deps), endpointsCall(deps), createTaskCall(deps), cancelCall(deps), retryCall(deps),
    answerCall(deps), approveCall(deps), denyCall(deps), grantsCall(deps), revokeCall(deps),
    unseenCall(deps), markSeenCall(deps),
  ];
}
