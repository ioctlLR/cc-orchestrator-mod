// check-report: what a person reads before they accept or send back a user check (DESIGN §4 Merge "report", §9 "a
// merge approval opens its report first"). The engine's `write-report` effect at a user check's entry calls write();
// the text goes into the check task's `report` artifact (a JSON string), which the web app reads through `result`.
//
// - Every check: each declared input, as its holder's summary, the text of the files it cites in its own artifact
//   dir (spec.md), and the worktree files it cites by name.
// - A merge approval adds: clarifications, each card (title, state, review rounds, every judge verdict with its notes),
//   each QA run (CI, the triage summary, the kept defects), the diff stat against the target, and the bootstrap inputs
//   and executable config the spec branch changes.
// - Plain text, no markup: the page escapes it. Agent-written text is in it, so it sits under `result`'s `data`.
// - A section that cannot be read says so; write() never throws (a failure is logged and the check waits as before).

import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from 'node:fs';
import path from 'node:path';

import type { FleetConfig, TemplateDef } from '../config/types.ts';
import type { Paths } from '../daemon/paths.ts';
import type { TaskId } from '../domain.ts';
import { git } from '../git/run.ts';
import { matchExecutableConfig } from '../policy/paths.ts';
import { artifactDir } from '../ports/artifacts.ts';
import type { ArtifactsPort } from '../ports/fleet-ports.ts';
import type { Store } from '../store/store.ts';
import type { TaskRow } from '../store/tasks.ts';
import { DEFECTS, latestDoneDeclaring } from '../templates/artifacts.ts';
import { isRungNode } from '../templates/ladder.ts';
import { log } from '../util/log.ts';
import { cloneOf, errText } from './forge.ts';

/** The artifact name on the check task. */
export const CHECK_REPORT = 'report';
/** Most bytes of one cited file quoted. */
export const REPORT_FILE_BYTES = 32 * 1024;
/** Most file lines of the diff stat shown. */
export const REPORT_DIFF_FILES = 60;

export interface CheckReportDeps {
  paths: Paths; store: Store; config: () => FleetConfig;
  artifacts: Pick<ArtifactsPort, 'readArtifact' | 'writeArtifact'>;
}

const rec = (v: unknown): Record<string, unknown> => (typeof v === 'object' && v !== null && !Array.isArray(v) ? v as Record<string, unknown> : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
/** Owner, 2026-11-15: the extra rounds rungs granted on a pipeline (ladder.ts grantRound's `round_grants`). */
const grants = (notes: unknown): string[] =>
  arr(rec(notes).round_grants).map(rec).map((g) => `${str(g.round)} (granted by ${str(g.by) || '?'}, escalation ${String(g.escalation ?? '?')})`);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
/** One `spec_approvals` entry (D-P7) as a line. */
function specDecisionText(a: Record<string, unknown>): string {
  if (a.decision === 'notice') return 'went on with a notice (not asked)';
  if (a.decision === 'not-asked') return `not asked: ${str(a.reason)}`;
  if (a.decision === 'judge-requirements-changed') return `a judge found the spec change does not keep your requirements, so it came to you: ${str(a.notes)}`;
  const how = a.decision === 'accept' ? 'accepted' : 'sent back';
  return `${how} by ${str(a.by) || '?'}${typeof a.notes === 'string' ? `: ${a.notes}` : ''}`;
}

export class CheckReports {
  readonly #d: CheckReportDeps;
  constructor(d: CheckReportDeps) { this.#d = d; }

  /** Fire and forget: builds the report and writes it on the check task. */
  writeReport(task: TaskRow): void {
    void this.build(task)
      .then((text) => this.#d.artifacts.writeArtifact(task, CHECK_REPORT, text))
      .catch((e: unknown) => log('error', 'check-report: not written', { task: task.id, err: errText(e) }));
  }

  async build(check: TaskRow): Promise<string> {
    const d = this.#d;
    if (isRungNode(check)) return this.#rung(check);
    const root = d.store.tasks.get(check.root);
    const pipeline = d.store.pipelines.get(check.root);
    const def = rec(pipeline?.template_def) as unknown as TemplateDef;
    const node = arr(def.nodes).map(rec).find((n) => n.id === check.node);
    const merge = node?.approval === 'merge';
    const project = root?.project ?? null;
    const target = project === null ? undefined : d.config().projects.get(project)?.merge?.target;
    const out: string[] = [merge
      ? `Merge approval for ${check.template} pipeline ${check.root}${project ? ` (${project}, into ${target ?? '?'})` : ''}.`
      : `Approval of ${check.node} in ${check.template} pipeline ${check.root}${project ? ` (${project})` : ''}.`];

    for (const name of check.in_artifacts) out.push('', ...this.#input(check.root, name, def.input === name));
    if (!merge) return out.join('\n');

    const clar = arr(rec(root?.notes).clarifications).map(rec);
    if (clar.length > 0) out.push('', '== Clarifications ==', ...clar.map((c) => `- ${str(c.text)}${c.spec_change === true ? (c.judge_confirmed !== undefined ? ' (the spec was revised; a judge confirmed your requirements are kept)' : ' (the spec was revised)') : ''}`));
    // D-P7's trial (owner, 2026-11-15): each decision at the spec approval, with the person's notes.
    const decided = arr(rec(root?.notes).spec_approvals).map(rec);
    if (decided.length > 0) {
      out.push('', '== Spec approval ==', ...decided.map((a) => `- ${a.reapproval === true ? 're-approval: ' : ''}${specDecisionText(a)}`));
    }
    const granted = grants(root?.notes);
    if (granted.length > 0) out.push('', '== Extra rounds granted on the spec pipeline ==', ...granted.map((g) => `- ${g}`));
    const children = d.store.tasks.byRoot(check.root).filter((t) => t.fn === 'spawn')
      .flatMap((s) => d.store.pipelines.byParentTask(s.id));
    const cards = children.filter((p) => p.template !== 'qa');
    const qa = children.filter((p) => p.template === 'qa');   // shortcut: QA runs known by the template name `qa`; key on spawn-qa's node if a project renames it
    out.push('', `== Cards (${cards.length}) ==`);
    cards.forEach((p, i) => out.push('', ...this.#card(p.root, i + 1)));
    const own = this.#verdicts(check.root);
    if (own.length > 0) out.push('', '== Judge verdicts on the spec pipeline ==', ...own);
    out.push('', `== QA (${qa.length} run${qa.length === 1 ? '' : 's'}) ==`);
    const dismissed = arr(rec(root?.notes).qa_dismissals).map(rec);
    // A dismissal by label belongs to the QA runs whose defects it names; one of all of them to every run of its round.
    const ofRun = (x: Record<string, unknown>, root: TaskId): boolean =>
      (x.defects === undefined ? arr(x.qa).includes(root) : arr(x.defects).some((d) => rec(d).qa === root));
    qa.forEach((p, i) => out.push('', ...this.#qa(p.root, i + 1, dismissed.filter((x) => ofRun(x, p.root)))));
    out.push('', ...await this.#changes(check.root, project, target));
    return out.join('\n');
  }

  /** A user rung: the escalation's task, why it escalated and its last handoff; or the question asked. */
  #rung(check: TaskRow): string {
    const d = this.#d;
    const t = rec(check.trigger);
    if (typeof t.question === 'number') {
      const q = d.store.questions.get(t.question);
      const asker = q === undefined ? undefined : d.store.tasks.get(q.task);
      return [`Question from ${asker?.node ?? '?'} (task ${q?.task ?? '?'}) in ${check.template} pipeline ${check.root}.`, '', q?.question ?? '(the question is gone)'].join('\n');
    }
    const e = typeof t.escalation === 'number' ? d.store.escalations.get(t.escalation) : undefined;
    const task = e === undefined ? undefined : d.store.tasks.get(e.task);
    const out = [`Escalation from ${task?.node ?? '?'} (task ${e?.task ?? '?'}) in ${check.template} pipeline ${check.root}.`];
    if (task?.state_reason) out.push('', `Why: ${task.state_reason}`);
    const trig = Object.entries(rec(e?.trigger)).map(([k, v]) => `- ${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`);
    if (trig.length > 0) out.push('', 'What fleetd recorded:', ...trig);
    const summary = str(rec(task?.handoff).summary);
    if (summary) out.push('', 'Its last handoff:', summary);
    // G81 (owner, 2026-11-15): from an open QA defect round, the kept defects the person may dismiss.
    const revision = rec(rec(task === undefined ? undefined : d.store.tasks.get(task.root)?.notes).revision);
    if (Array.isArray(revision.qa) && (revision.phase === 'cards' || revision.phase === 'delta')) {
      out.push('', 'This escalation comes from a QA defect round. You may accept it, or dismiss kept defects (with your reason): dismissing some retries the escalated task with them marked as needing no card; dismissing every one sends the spec to merge approval without new cards.');
      const dismissedNow = arr(revision.dismissed).map(rec);
      revision.qa.forEach((q, i) => {
        out.push('', ...this.#qa(q as TaskId, i + 1));
        const labelled = arr(revision.defects).map(rec).filter((d) => d.qa === q);
        if (labelled.length > 0) out.push('   By label:', ...labelled.map((d) => {
          const gone = dismissedNow.find((x) => x.label === d.label);
          return `   - ${str(d.label)}${gone ? ` (dismissed by ${str(gone.by) || '?'}: ${str(gone.reason)})` : ''}: ${str(d.description)}`;
        }));
      });
    }
    return out.join('\n');
  }

  /** One declared input: its holder's summary, its own artifact-dir files whole, its worktree files by name. */
  #input(root: TaskId, name: string, isInput: boolean): string[] {
    const d = this.#d;
    const holder = isInput ? d.store.tasks.get(root) : latestDoneDeclaring(d.store, root, name);
    const head = `== ${name} ==`;
    if (holder === undefined) return [head, '(nothing holds it)'];
    const value = d.artifacts.readArtifact(holder, name);
    const h = rec(holder.handoff);
    const groups = arr(value !== undefined && Array.isArray(value) ? value : h.citations).map(rec);
    const out = [head];
    if (str(h.summary)) out.push(str(h.summary));
    const named: string[] = [];
    for (const g of groups) {
      for (const c of arr(g.citations).map(rec)) {
        const p = str(c.path);
        if (path.isAbsolute(p)) {
          const text = readOwnFile(artifactDir(d.paths, holder.id), p);
          out.push('', `--- ${path.basename(p)} ---`, text ?? '(not readable)');
        } else if (p) named.push(`- ${p}${str(c.note) ? `: ${str(c.note)}` : ''}`);
      }
    }
    if (named.length > 0) out.push('', 'Cites in the code:', ...named);
    return out;
  }

  /** A card pipeline: its title (the card's first header), state, rounds and verdicts. */
  #card(root: TaskId, n: number): string[] {
    const d = this.#d;
    const r = d.store.tasks.get(root);
    const p = d.store.pipelines.get(root);
    const title = r === undefined ? '' : str(rec(arr(d.artifacts.readArtifact(r, 'card'))[0]).header);
    const tasks = d.store.tasks.byRoot(root);
    const integrated = tasks.some((t) => t.node === 'integrate' && t.state === 'done');
    const state = integrated ? 'integrated' : p?.state === 'cancelled' ? 'cancelled' : `not integrated (${p?.state ?? '?'})`;
    const rounds = Object.entries(rec(p?.rounds)).filter(([, v]) => typeof v === 'number' && v > 0).map(([k, v]) => `${k} ${String(v)}`);
    return [`${n}. ${title || `card pipeline ${root}`}: ${state}${rounds.length ? `; rounds: ${rounds.join(', ')}` : ''}`,
      ...grants(r?.notes).map((g) => `   Extra round: ${g}`),
      ...this.#verdicts(root).map((l) => `   ${l}`)];
  }

  /** Each judge's fleet_verdict calls the gate allowed, in order. */
  #verdicts(root: TaskId): string[] {
    const d = this.#d;
    const out: string[] = [];
    for (const t of d.store.tasks.byRoot(root)) {
      if (t.performer?.kind !== 'judge') continue;
      for (const a of d.store.attempts.byTask(t.id)) {
        for (const c of d.store.attempts.toolCalls(a.id)) {
          if (!c.tool.endsWith('fleet_verdict') || c.verdict !== 'allow') continue;
          const i = rec(c.input);
          const notes = typeof i.notes === 'string' ? i.notes : str(rec(i.notes).text);
          out.push(`${t.node}: ${str(i.decision) || '?'}${notes ? `: ${notes}` : ''}`);
        }
      }
    }
    return out;
  }

  /** A QA run: the CI check, the triage summary, the defects it kept, and who dismissed them and why (G81). */
  #qa(root: TaskId, n: number, dismissed: Record<string, unknown>[] = []): string[] {
    const tasks = this.#d.store.tasks.byRoot(root);
    const ci = tasks.filter((t) => t.node === 'ci').at(-1);
    const triage = tasks.filter((t) => t.node === 'triage' && t.state === 'done').at(-1);
    const h = rec(triage?.handoff);
    // G81 (owner, 2026-11-15): the kept defects are triage's defects.json, each { description, citations }.
    const kept = triage === undefined ? [] : arr(this.#d.artifacts.readArtifact(triage, DEFECTS)).map((x) => str(rec(x).description)).filter((x) => x);
    return [`${n}. QA pipeline ${root}`,
      `   CI: ${ci === undefined ? 'none' : `${ci.state}${ci.state_reason ? ` (${ci.state_reason})` : ''}`}`,
      `   Triage: ${triage === undefined ? 'not run' : str(h.summary) || '(no summary)'}`,
      ...(kept.length ? ['   Kept defects:', ...kept.map((k) => `   - ${k}`)] : []),
      ...dismissed.flatMap((x) => {
        const named = arr(x.defects).map(rec).filter((d) => d.qa === root);
        if (x.defects === undefined) return [`   Kept defects dismissed by ${str(x.by) || '?'}: ${str(x.reason) || '(no reason)'}`];
        return [`   Dismissed by ${str(x.by) || '?'}: ${str(x.reason) || '(no reason)'}`, ...named.map((d) => `   - ${str(d.label)}: ${str(d.description)}`)];
      })];
  }

  /** The diff stat of the spec branch against the target, and the dependency-relevant files it changes. */
  async #changes(root: TaskId, project: string | null, target: string | undefined): Promise<string[]> {
    const head = '== Changes ==';
    if (project === null || target === undefined) return [head, '(no project or merge target)'];
    const d = this.#d;
    const env = cloneOf(d.paths, project).env;
    const range = `refs/heads/${target}...refs/heads/fleet/spec/${root}`;
    try {
      const stat = (await git(env, ['diff', '--stat=100', range, '--'])).stdout.trimEnd().split('\n');
      const files = stat.slice(0, -1);
      const out = [head, ...files.slice(0, REPORT_DIFF_FILES), ...(files.length > REPORT_DIFF_FILES ? [` ... ${files.length - REPORT_DIFF_FILES} more files`] : []), stat.at(-1) ?? ''];
      const names = (await git(env, ['diff', '--name-only', '--no-renames', '-z', range, '--'])).stdout.split('\0').filter((x) => x !== '');
      const inputs = d.config().projects.get(project)?.merge?.inputs ?? [];
      const deps = names.filter((p) => inputs.some((i) => p === i || p.endsWith(`/${i}`)));
      const exec = names.filter((p) => matchExecutableConfig(p, d.config().policy.executable_config) !== null);
      out.push('', '== Dependencies and executable config ==',
        deps.length ? `Bootstrap inputs changed: ${deps.join(', ')}` : 'No bootstrap input (manifest or lockfile) changed.',
        exec.length ? `Executable config changed (runs in your tools once merged): ${exec.join(', ')}` : 'No executable config changed.');
      // shortcut: names the changed manifests only, not the packages, versions and publish dates §4 asks for; add
      // them when the bootstrap records a resolved-package list to diff.
      return out;
    } catch (e) {
      log('warn', 'check-report: the diff failed', { root, err: errText(e) });
      return [head, '(the diff is unavailable; fleetd logged why)'];
    }
  }
}

/** A file under `dir` (by realpath), not a link, regular, its first REPORT_FILE_BYTES as text; undefined otherwise. */
function readOwnFile(dir: string, p: string): string | undefined {
  let fd: number | undefined;
  try {
    const base = realpathSync(dir);
    const real = realpathSync(p);
    if (!real.startsWith(base + path.sep)) return undefined;
    fd = openSync(real, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const st = fstatSync(fd);
    if (!st.isFile()) return undefined;
    const buf = Buffer.alloc(Math.min(st.size, REPORT_FILE_BYTES));
    const n = readSync(fd, buf, 0, buf.length, 0);
    return buf.subarray(0, n).toString('utf8') + (st.size > REPORT_FILE_BYTES ? '\n(cut: the file is longer)' : '');
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
