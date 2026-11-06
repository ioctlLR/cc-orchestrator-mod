// github-token: the GitHub token's expiry and rejection probe (STEP-7-PLAN §2.3, §3 7f; G541, G561, G562; DESIGN
// §2b "a renewal coming due raising an issue, as for the Anthropic tokens"). The rules are pinned in
// test/runners/github-token.test.ts's header.
//
// Once at start and daily, per account with an accounts/<a>.github file, and per accounts/<a>@<owner>.github file
// (a token for one GitHub user or org, owner's ruling 2026-11-05; its issues are keyed `<a>@<owner>`): `gh api --include rate_limit` (no rate
// cost) through forge.ts's gh(), so the token reaches gh only as GH_TOKEN in an env built from nothing. Its
// `github-authentication-token-expiration` header gives the expiry; a 401 is a rejected token; anything that is not
// an answer from GitHub (gh missing or killed, a network failure, a 5xx) is logged only. A refused file is never
// sent to gh (G561).

import fs from 'node:fs';
import path from 'node:path';

import { TOKEN_EXPIRY_CHECK_MS, type TokenExpiryDeps } from '../anthropic/down.ts';
import { GITHUB_OWNER, TokenFileError } from '../anthropic/token.ts';
import { engineerOf } from '../config/engineer.ts';
import type { Paths } from '../daemon/paths.ts';
import type { AccountName } from '../domain.ts';
import type { Clock } from '../util/clock.ts';
import { log } from '../util/log.ts';
import { errText, gh, githubTokenFile, readGithubToken } from './forge.ts';

export interface GithubProbe {
  account: AccountName; owner?: string; status: 'ok' | 'rejected' | 'unreachable' | 'no-token'; expiresAt?: number;
  /** rejected: the HTTP status GitHub answered (401, 403, 404). */
  http?: number;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const EXPIRY = /^github-authentication-token-expiration:[ \t]*(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2}) (UTC|[+-]\d{4})[ \t]*$/i;
const RATE_EXHAUSTED = /^x-ratelimit-remaining:[ \t]*0[ \t]*$/i;

/** expiresAt from gh's `--include` header block, or undefined (no header, or not `YYYY-MM-DD HH:MM:SS UTC|±HHMM`;
 * go-github #2649 shows an offset). */
function expiryOf(headers: string[]): number | undefined {
  for (const h of headers) {
    const m = EXPIRY.exec(h);
    if (m === null) continue;
    const z = m[7]!.toUpperCase();
    const offsetMin = z === 'UTC' ? 0 : (z[0] === '-' ? -1 : 1) * (Number(z.slice(1, 3)) * 60 + Number(z.slice(3, 5)));
    const t = Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!, +m[6]!) - offsetMin * 60_000;
    return Number.isFinite(t) ? t : undefined;
  }
  return undefined;
}

/** Probes the account's GitHub token. Throws TokenFileError for a refused file (no gh run). */
export async function probeGithubToken(p: Paths, account: AccountName, o: { gh?: typeof gh; uid?: number; owner?: string } = {}): Promise<GithubProbe> {
  const token = readGithubToken(p, account, { ...(o.uid !== undefined ? { uid: o.uid } : {}), ...(o.owner !== undefined ? { owner: o.owner } : {}) });
  if (token === undefined) return { account, ...(o.owner !== undefined ? { owner: o.owner } : {}), status: 'no-token' };
  const r = await (o.gh ?? gh)(p, ['api', '--include', 'rate_limit'], token);
  // The status line and headers end at the first blank line; the body after it is not read.
  const lines = r.stdout.split(/\r?\n/);
  const end = lines.indexOf('');
  const status = /^HTTP\/\S+ (\d{3})\b/.exec(lines[0] ?? '');
  const code = status === null ? undefined : Number(status[1]);
  if (r.code === null || code === undefined) return { account, status: 'unreachable' };
  const headers = lines.slice(1, end < 0 ? lines.length : end);
  // 403/404 on rate_limit: the token lacks access (org SSO, an IP allow-list), unless it is a rate limit (ruling).
  const limited = headers.some((h) => RATE_EXHAUSTED.test(h)) || /secondary rate limit/i.test(r.stdout + r.stderr);
  if (code === 401 || ((code === 403 || code === 404) && !limited)) return { account, status: 'rejected', http: code };
  if (code < 200 || code > 299) return { account, status: 'unreachable' };
  const expiresAt = expiryOf(headers);
  return expiresAt === undefined ? { account, status: 'ok' } : { account, status: 'ok', expiresAt };
}

export type GithubTokenDeps = Omit<TokenExpiryDeps, 'paths'> & { paths: Paths; probe?: typeof probeGithubToken };

/** The GitHub owners with their own token file for `account`: accounts/<account>@<owner>.github, sorted. */
function ownersOf(p: Paths, account: AccountName): string[] {
  let names: string[];
  try { names = fs.readdirSync(path.join(p.configDir, 'accounts')); } catch { return []; }
  const pre = `${account}@`;
  return names.filter((n) => n.startsWith(pre) && n.endsWith('.github'))
    .map((n) => n.slice(pre.length, -'.github'.length)).filter((o) => GITHUB_OWNER.test(o)).sort();
}

/** One check of every account's .github file and per-owner files; raises the engineer's issues. Never rejects (G562). */
export async function checkGithubTokens(d: GithubTokenDeps): Promise<void> {
  const cfg = d.config();
  const engineer = engineerOf(cfg);
  const probe = d.probe ?? probeGithubToken;
  for (const [account, owner] of [...cfg.accounts.keys()].flatMap((a) => [[a, undefined] as const, ...ownersOf(d.paths, a).map((o) => [a, o] as const)])) {
    const stem = owner !== undefined ? `${account}@${owner}` : account;
    const set = `fleet github-token set ${account}${owner !== undefined ? ` --owner ${owner}` : ''}`;
    const whose = owner !== undefined ? `account ${account}'s GitHub token for ${owner}` : `account ${account}'s GitHub token`;
    try {
      try {
        fs.lstatSync(githubTokenFile(d.paths, account, owner));
      } catch {
        continue;   // no .github file (or none fleetd can see): nothing to probe
      }
      let issue: { kind: string; key: string; title: string; text: string } | undefined;
      try {
        const r = await probe(d.paths, account, { ...(d.uid !== undefined ? { uid: d.uid } : {}), ...(owner !== undefined ? { owner } : {}) });
        const now = d.clock.now();
        if (r.status === 'unreachable') {
          log('info', 'github: the token probe could not reach GitHub', { account, ...(owner !== undefined ? { owner } : {}) });
        } else if (r.status === 'rejected') {
          issue = {
            kind: 'token-expiry', key: `github-token:${stem}`, title: `GitHub rejects the ${whose}`,
            text: `GitHub answered ${r.http !== undefined ? `HTTP ${r.http}` : 'with a refusal'} to ${whose} `
              + `(401: expired or revoked; 403 or 404: no access, e.g. org SSO, an org that has not approved it, or an IP allow-list). `
              + `Fix its access, or make a new one and run \`${set}\`.`,
          };
        } else if (r.status === 'ok' && r.expiresAt !== undefined && now >= r.expiresAt - cfg.policy.token_expiry_warn_days * DAY_MS) {
          const past = now >= r.expiresAt;
          issue = {
            kind: 'token-expiry', key: `github-token-expiry:${stem}`,
            title: `the ${whose} ${past ? 'has expired' : 'expires soon'}`,
            text: `GitHub says ${whose} ${past ? 'expired' : 'expires'} ${new Date(r.expiresAt).toISOString()}. `
              + `Make a new one and run \`${set}\`.`,
          };
        }
      } catch (e) {
        if (!(e instanceof TokenFileError)) throw e;
        issue = {
          kind: 'github-token', key: `github-file:${stem}`, title: `the GitHub token file for ${stem} is refused`,
          text: `accounts/${stem}.github (${githubTokenFile(d.paths, account, owner)}): ${e.message}`,
        };
      }
      if (issue === undefined) continue;
      if (engineer === undefined) {
        log('warn', 'github: a token issue and no engineer account is configured', { account: stem, issue: issue.key });
        continue;
      }
      d.issues.raiseIssue({ account: engineer, kind: issue.kind, standalone_key: issue.key, title: issue.title, text: issue.text });
    } catch (e) {
      log('warn', 'github: the token check failed for an account', { account: stem, err: errText(e) });
    }
  }
}

/** checkGithubTokens now, then every TOKEN_EXPIRY_CHECK_MS on the clock, until stop(). */
export function startGithubTokenChecks(d: GithubTokenDeps): { stop(): void } {
  const run = (): void => { void checkGithubTokens(d); };
  run();
  let timer: ReturnType<Clock['setInterval']> | undefined = d.clock.setInterval(run, TOKEN_EXPIRY_CHECK_MS);
  return {
    stop(): void {
      if (timer !== undefined) d.clock.clearInterval(timer);
      timer = undefined;
    },
  };
}
