// policy: judging a driver's raw findings (STEP-2-PLAN §3 6b, §6 G50; DESIGN §4 Bootstrap "Policy comes from
// fleetd, never from the repo", §3 Accounts). The rules are pinned in test/runners/bootstrap/policy.test.ts:
// a source the policy cannot allow (git, url, path, index, option) is refused outright; a build the policy
// does not list (build-script, sdist-only) and a repo config file are asks before the fetch; the ask goes to
// the engineer account, never to the second person.

import type { FleetConfig, MergeConfig } from '../../config/types.ts';
import type { AccountName } from '../../domain.ts';
import type { FindingKind, PolicyFinding } from './eco.ts';

/** The ask's tool name (G50). */
export const BOOTSTRAP_TOOL = 'bootstrap:fetch';
/** G50: no type grant for packages. */
export const ASK_SCOPES = ['once', 'task'] as const;

const REFUSED: ReadonlySet<FindingKind> = new Set(['git', 'url', 'path', 'index', 'option']);
const BUILDS: ReadonlySet<FindingKind> = new Set(['build-script', 'sdist-only']);

export function judge(findings: PolicyFinding[], merge: MergeConfig): { refused: PolicyFinding[]; asks: PolicyFinding[] } {
  const listed = new Set([...merge.build_scripts, ...merge.network_exceptions.map((e) => e.package)]);
  const seen = new Set<string>();
  const refused: PolicyFinding[] = [];
  const asks: PolicyFinding[] = [];
  for (const f of findings) {
    const key = `${f.kind}\0${f.package}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (REFUSED.has(f.kind)) refused.push(f);
    else if (BUILDS.has(f.kind)) { if (!listed.has(f.package)) asks.push(f); }
    else asks.push(f);
  }
  return { refused, asks };
}

/** Who answers a bootstrap ask: the project's account when it is the engineer, else the engineer (§3). */
export function answerer(cfg: FleetConfig, account: AccountName): AccountName {
  if (cfg.accounts.get(account)?.engineer === true) return account;
  for (const [name, a] of cfg.accounts) if (a.engineer === true) return name;
  throw new Error(`bootstrap: no engineer account is configured to answer for ${account}`);
}
