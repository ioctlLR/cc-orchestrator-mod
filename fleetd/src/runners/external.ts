// external: checks by `external:ci`, FleetPorts' `external` sub-port (STEP-2-PLAN §3 6d; DESIGN §4
// Templates "A check by external is a wait: fleetd polls, and the node accrues no active time", Land and QA,
// §2b "GitHub", §12 merge.json ci_checks; G22, G83, G130, G242, G243, G251). The rules are pinned in the
// header of test/runners/external.test.ts; in short:
//
// - The check reads its qa pipeline's `qa-run` from the pipeline's root (land wrote it into qa-runs[]).
//   kind 'build' (G83) is answered success at once, with no gh and no timer.
// - kind 'pr': every intervalMs on deps.clock, `gh pr view <number|branch> --repo <org>/<repo> --json
//   statusCheckRollup,...` with GH_TOKEN the project's account's token; never `gh pr checks`, whose text
//   lines carry spoofable names (G242). A CheckRun counts by `name`, a StatusContext by `context`, matched
//   whole against merge.json ci_checks when it names any (a named check not yet reported is pending), else
//   every reported check counts. A counted failure, cancel, timeout or error → failure; every counted check
//   completed with success, skipped or neutral → success; anything else (action required, stale, in
//   progress) waits. No check at all waits. With no final answer within the window (noChecksMs, from when
//   polling starts) one engineer issue is raised, once, saying why: no checks, the ci_checks never
//   reported, the non-final conclusions, the two heads, or gh failing; it is never a success.
// - A set: one timer per task. One poll at a time per task (an interval during a poll is skipped). A gh
//   that fails answers nothing. A task no longer running is dropped with no answer. No token file → one
//   engineer issue per task, no gh, and polling goes on (a token set later is picked up).
// - The PR's head, when the forge reports one, must be the qa-run's head: checks of another head (a newer
//   land) answer nothing (G301). An answer drops the task's timer only once it is delivered.
// - No attempts row is written: an external check accrues no active time. resume() polls every running
//   external task again after a restart (a poll-external effect settles when issued, G243).

import type { FleetConfig } from '../config/types.ts';
import type { Paths } from '../daemon/paths.ts';
import type { TaskId } from '../domain.ts';
import type { ExternalPort } from '../ports/fleet-ports.ts';
import type { Store } from '../store/store.ts';
import type { TaskRow } from '../store/tasks.ts';
import type { EngineEvent } from '../templates/engine.ts';
import type { Ports } from '../templates/ports.ts';
import type { Clock, TimerHandle } from '../util/clock.ts';
import { log } from '../util/log.ts';
import { engineerOf, errText, gh, githubTokenFile, readGithubToken, repoOf } from './forge.ts';

/** The most of the window issue's reason (forge-supplied text) an issue carries. */
export const WHY_MAX = 400;
/** The no-final-answer window's default (G251: to move to policy.json). */
export const NO_CHECKS_MS = 30 * 60_000;

export interface ExternalDeps {
  paths: Paths; store: Store; config: () => FleetConfig;
  artifacts: Pick<Ports, 'readArtifact'>;
  issues: Pick<Ports, 'raiseIssue'>;
  events: { handle(ev: EngineEvent): Promise<void> };
  clock: Clock; intervalMs: number;
  noChecksMs?: number;
}

type Status = 'success' | 'failure';
type Bucket = 'pass' | 'fail' | 'pending';

interface PrRun { number?: number; branch?: string; head?: string }
interface Poll {
  task: TaskId; run: PrRun; timer: TimerHandle; busy: boolean;
  /** When polling started: the no-final-answer window runs from here. */
  since: number; windowRaised: boolean; tokenRaised: boolean;
}

const FAIL_CONCLUSIONS = new Set(['FAILURE', 'CANCELLED', 'TIMED_OUT', 'STARTUP_FAILURE', 'ERROR']);
/** NEUTRAL passes, as GitHub counts it for a required check (ruling, 6d impl review 1). */
const PASS_CONCLUSIONS = new Set(['SUCCESS', 'SKIPPED', 'NEUTRAL']);

/** One rollup item as a name (undefined when it has none), a bucket and what it says, for an issue. */
function classify(c: unknown): { name: string | undefined; bucket: Bucket; says: string } {
  if (typeof c !== 'object' || c === null) return { name: undefined, bucket: 'pending', says: 'an unreadable check' };
  const o = c as Record<string, unknown>;
  if (o.__typename === 'StatusContext' || (o.__typename === undefined && 'context' in o && !('name' in o))) {
    const name = typeof o.context === 'string' ? o.context : undefined;
    const bucket: Bucket = o.state === 'SUCCESS' ? 'pass' : o.state === 'FAILURE' || o.state === 'ERROR' ? 'fail' : 'pending';
    return { name, bucket, says: `${JSON.stringify(name ?? null)} (status ${String(o.state)})` };
  }
  const name = typeof o.name === 'string' ? o.name : undefined;
  const conclusion = typeof o.conclusion === 'string' ? o.conclusion : '';
  const says = `${JSON.stringify(name ?? null)} (${String(o.status)}${conclusion !== '' ? ` ${conclusion}` : ''})`;
  if (o.status !== 'COMPLETED') return { name, bucket: 'pending', says };
  return { name, bucket: PASS_CONCLUSIONS.has(conclusion) ? 'pass' : FAIL_CONCLUSIONS.has(conclusion) ? 'fail' : 'pending', says };
}

/** What a rollup answers, and when it answers nothing yet, why (for the no-final-answer issue). */
export interface RollupAnswer { status: Status | 'pending'; why?: string }

export function rollupStatus(rollup: unknown, named?: readonly string[]): RollupAnswer {
  const items = Array.isArray(rollup) ? rollup.map(classify) : [];
  if (items.length === 0) return { status: 'pending', why: 'the PR reports no CI check at all' };
  const names = named !== undefined && named.length > 0 ? new Set(named) : undefined;
  const counted = names === undefined ? items : items.filter((i) => i.name !== undefined && names.has(i.name));
  if (counted.some((i) => i.bucket === 'fail')) return { status: 'failure' };
  const why: string[] = [];
  const missing = names === undefined ? [] : [...names].filter((n) => !counted.some((i) => i.name === n));
  if (missing.length > 0) why.push(`merge.json ci_checks never reported: ${missing.map((n) => JSON.stringify(n)).join(', ')}`);
  const waiting = counted.filter((i) => i.bucket !== 'pass');
  if (waiting.length > 0) why.push(`checks with no final answer: ${waiting.map((i) => i.says).join(', ')}`);
  if (why.length === 0 && counted.length > 0) return { status: 'success' };
  return { status: 'pending', why: why.join('; ') };
}

export class ExternalChecks implements ExternalPort {
  readonly #d: ExternalDeps;
  readonly #polls = new Map<TaskId, Poll>();
  /** Tasks answered at once (build runs) whose answer is still being delivered. */
  readonly #answering = new Set<TaskId>();

  constructor(d: ExternalDeps) {
    this.#d = d;
  }

  pollExternal(task: TaskRow, _key?: number): void {
    if (this.#polls.has(task.id) || this.#answering.has(task.id)) return;
    const root = this.#d.store.tasks.get(task.root);
    const run = root === undefined ? undefined : this.#d.artifacts.readArtifact(root, 'qa-run');
    const kind = typeof run === 'object' && run !== null ? (run as { kind?: unknown }).kind : undefined;
    if (kind === 'build') {
      this.#answerNow(task.id, 'success');
      return;
    }
    if (kind === 'pr') {
      const r = run as { number?: unknown; branch?: unknown; head?: unknown };
      const pr: PrRun = {
        ...(Number.isSafeInteger(r.number) && (r.number as number) > 0 ? { number: r.number as number } : {}),
        ...(typeof r.branch === 'string' && r.branch !== '' ? { branch: r.branch } : {}),
        ...(typeof r.head === 'string' && r.head !== '' ? { head: r.head } : {}),
      };
      if (pr.number !== undefined || pr.branch !== undefined) {
        const timer = this.#d.clock.setInterval(() => this.#tick(task.id), this.#d.intervalMs);
        this.#polls.set(task.id, { task: task.id, run: pr, timer, busy: false, since: this.#d.clock.now(), windowRaised: false, tokenRaised: false });
        return;
      }
    }
    // Missing, or of a kind this check cannot read: never a success.
    log('warn', 'external: the qa-run cannot be checked; answered failure', { task: task.id, root: task.root, kind: String(kind) });
    this.#answerNow(task.id, 'failure');
  }

  resume(): void {
    for (const t of this.#d.store.tasks.inState('running')) {
      if (t.performer?.kind === 'external') this.pollExternal(t);
    }
  }

  stop(): void {
    for (const p of this.#polls.values()) this.#d.clock.clearInterval(p.timer);
    this.#polls.clear();
  }

  polling(): TaskId[] {
    return [...this.#polls.keys()].sort((a, b) => a - b);
  }

  #answerNow(id: TaskId, status: Status): void {
    this.#answering.add(id);
    void this.#deliver(id, status).finally(() => this.#answering.delete(id));
  }

  async #deliver(id: TaskId, status: Status): Promise<'delivered' | 'not-running' | 'failed'> {
    if (this.#d.store.tasks.get(id)?.state !== 'running') return 'not-running';
    try {
      await this.#d.events.handle({ kind: 'external', task: id, status });
      return 'delivered';
    } catch (e) {
      log('warn', 'external: delivering the answer failed', { task: id, status, error: errText(e) });
      return 'failed';
    }
  }

  #drop(p: Poll): void {
    this.#d.clock.clearInterval(p.timer);
    if (this.#polls.get(p.task) === p) this.#polls.delete(p.task);
  }

  #tick(id: TaskId): void {
    const p = this.#polls.get(id);
    if (p === undefined) return;
    // A task no longer running is dropped at its tick, even while a poll of it is still out.
    if (this.#d.store.tasks.get(id)?.state !== 'running') {
      this.#drop(p);
      return;
    }
    if (p.busy) return;
    p.busy = true;
    void this.#poll(p)
      .catch((e: unknown) => log('warn', 'external: poll failed', { task: id, error: errText(e) }))
      .finally(() => { p.busy = false; });
  }

  async #poll(p: Poll): Promise<void> {
    const t = this.#d.store.tasks.get(p.task);
    if (t === undefined || t.state !== 'running') {
      this.#drop(p);
      return;
    }
    const cfg = this.#d.config();
    const key = this.#d.store.tasks.get(t.root)?.project ?? t.project;
    const project = key === null ? undefined : cfg.projects.get(key);
    if (key === null || project === undefined) {
      log('warn', 'external: the qa pipeline has no configured project', { task: t.id, project: key });
      return;
    }
    const token = readGithubToken(this.#d.paths, project.account);
    if (token === undefined) {
      if (!p.tokenRaised) {
        p.tokenRaised = true;
        this.#d.issues.raiseIssue({
          account: engineerOf(cfg), kind: 'github-token', root: t.root, title: `CI of ${key} cannot be read`,
          text: `the CI check of task ${t.id} (${key}) reads the PR with the ${project.account} account's GitHub token, but accounts/${project.account}.github (${githubTokenFile(this.#d.paths, project.account)}) is missing or empty`,
        });
      }
      return;
    }
    const sel = p.run.number !== undefined ? String(p.run.number) : p.run.branch!;
    const r = await gh(this.#d.paths, ['pr', 'view', sel, '--repo', repoOf(key), '--json', 'statusCheckRollup,headRefOid,state'], token);
    if (this.#polls.get(p.task) !== p) return;   // stopped or dropped while gh ran
    if (this.#d.store.tasks.get(p.task)?.state !== 'running') {
      this.#drop(p);
      return;
    }
    if (r.code !== 0) {
      log('info', 'external: gh pr view failed; polling goes on', { task: t.id, code: r.code, stderr: r.stderr.slice(0, 500) });
      this.#window(p, t, key, sel, `gh pr view ${sel} fails (exit ${r.code}): ${r.stderr.trim().slice(0, 300)}`);
      return;
    }
    let view: { statusCheckRollup?: unknown; headRefOid?: unknown };
    try {
      view = JSON.parse(r.stdout) as typeof view;
    } catch {
      log('warn', 'external: gh pr view printed no JSON', { task: t.id });
      this.#window(p, t, key, sel, 'gh pr view prints no JSON');
      return;
    }
    if (typeof view.headRefOid === 'string' && p.run.head !== undefined && view.headRefOid !== p.run.head) {
      log('info', 'external: the PR is at another head than the qa-run; no answer', { task: t.id, pr: view.headRefOid, run: p.run.head });
      this.#window(p, t, key, sel, `the PR is at ${view.headRefOid}, not at the qa-run's head ${p.run.head}, so its checks are not this run's`);
      return;
    }
    const a = rollupStatus(view.statusCheckRollup, project.merge?.ci_checks);
    if (a.status === 'pending') {
      this.#window(p, t, key, sel, a.why ?? 'no final answer');
      return;
    }
    if (this.#polls.get(p.task) !== p) return;   // stopped while gh ran
    // Dropped only once the answer is in: a failed delivery is tried again at the next poll.
    if (await this.#deliver(p.task, a.status) !== 'failed') this.#drop(p);
  }

  /** Past the window with no final answer: one engineer issue saying why; still never a success. */
  #window(p: Poll, t: TaskRow, key: string, sel: string, why: string): void {
    const now = this.#d.clock.now();
    if (p.windowRaised || now - p.since < (this.#d.noChecksMs ?? NO_CHECKS_MS)) return;
    p.windowRaised = true;
    // The reason carries forge-supplied text (check names, gh's stderr): capped.
    const said = why.length > WHY_MAX ? `${why.slice(0, WHY_MAX)}... (${why.length - WHY_MAX} more characters cut)` : why;
    this.#d.issues.raiseIssue({
      account: engineerOf(this.#d.config()), kind: 'ci-no-answer', root: t.root, title: `no CI answer on the PR of ${key}`,
      text: `the CI check of task ${t.id} has had no final answer from PR ${sel} of ${key} for ${Math.round((now - p.since) / 60_000)} min: ${said}. QA keeps waiting; it is never counted a success.`,
    });
  }
}
