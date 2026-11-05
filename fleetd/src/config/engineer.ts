import type { AccountName } from '../domain.ts';
import type { FleetConfig } from './types.ts';

/** The engineer account (§3 Accounts: `engineer: true`; who gets the owner's issues), if one is configured. */
export function engineerOf(cfg: FleetConfig): AccountName | undefined {
  for (const [name, a] of cfg.accounts) if (a.engineer === true) return name;
  return undefined;
}
