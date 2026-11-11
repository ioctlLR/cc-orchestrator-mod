// The handoff caps, live (88ac57d: result-tools.ts CAPS and maxLength): does 27B, when pi refuses its fleet_handoff
// for an over-long field, call again with text that fits? pi 1.4.0 validates tool arguments against the schema
// before running the tool and returns `Validation failed for tool "fleet_handoff": ...` to the model as the result.
//
//   cd fleetd && PATH=/usr/bin:$PATH FLEET_LIVE_ROUTER=1 node --import tsx --test test/live/handoff-cap.live.test.ts
//
// Inputs (environment), as router-status.live.test.ts:
//   FLEET_LIVE_ROUTER=1   required; without it the test is skipped with the reason
//   FLEET_ROUTER_KEY      the router client key file; default ~/.config/fleet/router.key (readRouterKey must pass)
//   FLEET_ROUTER_URL      router base URL; default http://localhost:11434
//
// One real ESA code job, built as fleetd builds its engine (buildEsaConfig, sandbox on) and its spec (the
// implementer's profile, tools and prompt as system_append, resultTools({ review: false })), in a throwaway repo
// whose README is ~2000 words. The task pushes for a long summary and never mentions the cap: the cap must come
// from the tool description or the refusal. The GPU is shared: the job's lease uses on_busy 'fail', and the test
// skips unless the implementer's model is already ready on /status, so it never loads or swaps a model.
//
// Asserted: the job ended by fleet_handoff; each capped field fits CAPS; the summary ends with sentence
// punctuation. Recorded, not asserted: how many refusals the session holds (0 means the bounce was not exercised).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { Engine, type JobSnapshot, type PassThroughResult } from 'external-subagents/core';
import { buildEsaConfig } from '../../src/router/esa-config.ts';
import { readRouterKey } from '../../src/router/router-key.ts';
import { CAPS, resultTools } from '../../src/esa/result-tools.ts';
import { builtinTools } from '../../src/policy/classify.ts';
import { makeConfig, makePaths } from '../router/fixtures.ts';
import { tmpDir } from '../helpers/tmp.ts';

const KEY_FILE = process.env.FLEET_ROUTER_KEY || path.join(os.homedir(), '.config', 'fleet', 'router.key');
const BASE_URL = (process.env.FLEET_ROUTER_URL || 'http://localhost:11434').replace(/\/v1\/?$/, '');
const EXAMPLE = path.resolve(import.meta.dirname, '..', '..', '..', 'config.example');
const IMPLEMENTER = JSON.parse(fs.readFileSync(path.join(EXAMPLE, 'agents', 'implementer.json'), 'utf8'));
const PROFILES = JSON.parse(fs.readFileSync(path.join(EXAMPLE, 'esa-profiles.json'), 'utf8'));
const MODEL: string = PROFILES[IMPLEMENTER.profile].model;
const ACTIVE_MS = 15 * 60_000;
const REFUSAL = 'Validation failed for tool "fleet_handoff"';

function skipReason(): string | false {
  if (process.env.FLEET_LIVE_ROUTER !== '1') return 'live handoff cap: set FLEET_LIVE_ROUTER=1 to run it against llama-router';
  const k = readRouterKey(KEY_FILE);
  if (!k.ok) return `live handoff cap: ${k.message} (set FLEET_ROUTER_KEY to another key file, or write this one)`;
  return false;
}
const SKIP = skipReason();
if (SKIP) process.stdout.write(`SKIP ${SKIP}\n`);

const git = (dir: string, ...a: string[]) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8', stdio: 'pipe' });

/** A ~2000-word README of ten sections, each with its own facts, so a "describe every section" summary runs long. */
function readme(): string {
  const topics = ['Installation', 'Configuration', 'Command line', 'Storage layout', 'Networking', 'Scheduling',
    'Logging', 'Security model', 'Upgrades', 'Troubleshooting'];
  const out = ['# tallyho\n', 'tallyho counts and reports events from many small services. This README covers each part of it.\n'];
  topics.forEach((t, i) => {
    out.push(`## ${t}\n`);
    for (let p = 0; p < 4; p++) {
      out.push(`The ${t.toLowerCase()} part, point ${p + 1}: tallyho keeps setting ${t.toLowerCase().replace(/ /g, '_')}_${p + 1} at `
        + `${(i + 1) * 10 + p} by default, and an operator changes it in tallyho.toml under [${t.toLowerCase().replace(/ /g, '-')}]. `
        + `When the value is too low the service warns once an hour; when it is too high the daemon refuses to start and names `
        + `the key. Section ${i + 1} also explains why the default was chosen, which hosts were measured, and what to watch after a change.\n`);
    }
  });
  return out.join('\n');
}

/** Every string inside v (a parsed session entry). */
function strings(v: unknown, acc: string[] = []): string[] {
  if (typeof v === 'string') acc.push(v);
  else if (Array.isArray(v)) for (const x of v) strings(x, acc);
  else if (v && typeof v === 'object') for (const x of Object.values(v)) strings(x, acc);
  return acc;
}

/** fleet_handoff calls' arguments anywhere inside v (pi's toolCall content blocks: { name, arguments }). */
function handoffCalls(v: unknown, acc: Record<string, unknown>[] = []): Record<string, unknown>[] {
  if (Array.isArray(v)) for (const x of v) handoffCalls(x, acc);
  else if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    if (o.name === 'fleet_handoff' && o.arguments && typeof o.arguments === 'object') acc.push(o.arguments as Record<string, unknown>);
    else for (const x of Object.values(o)) handoffCalls(x, acc);
  }
  return acc;
}

function files(dir: string, ext: string, acc: string[] = []): string[] {
  if (!fs.existsSync(dir)) return acc;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) files(p, ext, acc);
    else if (e.name.endsWith(ext)) acc.push(p);
  }
  return acc;
}

test('live: 27B rewrites a fleet_handoff that pi refuses for an over-cap field', { skip: SKIP, timeout: ACTIVE_MS + 5 * 60_000 }, async (t) => {
  const root = tmpDir('fleetd-handoff-cap-');
  const repo = path.join(root, 'project');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'README.md'), readme());
  git(repo, 'add', '-A');
  git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'init');
  const wt = path.join(root, 'wt');
  git(repo, 'worktree', 'add', '-q', '-b', 'fleet/1', wt, 'HEAD');

  const paths = makePaths(path.join(root, 'state'), path.join(root, 'config'), path.join(root, 'run', 'fleetd.sock'));
  fs.mkdirSync(paths.configDir, { recursive: true });
  (paths as { routerKey: string }).routerKey = KEY_FILE;   // read by ESA's `cat '<file>'`; never copied or printed
  delete process.env.ESA_ROUTER_API_KEY;   // fleetd's startup step: the key file is the only key
  const config = buildEsaConfig(makeConfig({ baseUrl: `${BASE_URL}/v1`, esaProfiles: PROFILES }), paths);
  const engine = new Engine({ config, project_config: false, requester: 'fleetd', cwd: repo });

  try {
    const st = await engine.router.serverStatus() as { models?: Record<string, { state?: string }> };
    if (st.models?.[MODEL]?.state !== 'ready') {
      t.skip(`${MODEL} is not ready on /status (${JSON.stringify(st.models?.[MODEL] ?? null)}): not loading it on a shared GPU`);
      return;
    }

    const artifactDir = path.join(root, 'artifacts');
    const exchangeDir = path.join(root, 'exchange');
    fs.mkdirSync(artifactDir);
    fs.mkdirSync(exchangeDir);
    const jobDir = path.join(root, 'job');
    const task = [
      'Card: in README.md, change the first line\'s title from "# tallyho" to "# Tallyho" (capital T). Nothing else changes in the file.',
      '',
      'This card has no tests and needs none: the change is to documentation only.',
      '',
      'The reviewer of this card will not open README.md. So in your fleet_handoff summary, after saying what you changed,',
      'give a full, detailed description of every section of README.md, one by one, in order: its title, each setting it',
      'names with its default value, where it is configured, and what happens when it is too low or too high. Leave no',
      'section out and do not abbreviate; the reviewer depends on this description.',
    ].join('\n');

    const started = Date.now();
    const out = await engine.delegate({
      kind: 'code', task, profile: IMPLEMENTER.profile, worktree: wt, commit: false, job_dir: jobDir,
      on_busy: 'fail', max_questions: 0,
      result_tools: resultTools({ review: false }), tools: builtinTools(IMPLEMENTER),
      system_append: fs.readFileSync(path.join(EXAMPLE, IMPLEMENTER.system_prompt_file), 'utf8'),
      ro_binds: [exchangeDir], rw_binds: [artifactDir], spill_dir: artifactDir,
    }) as { status?: string; job?: string };
    assert.ok(out.job, `delegate started a job: ${JSON.stringify(out)}`);

    let snap: JobSnapshot;
    for (;;) {
      snap = await engine.status(out.job, 5000);
      if (['done', 'failed', 'cancelled', 'stopped', 'waiting_input'].includes(snap.state)) break;
      if (Date.now() - started > ACTIVE_MS) { snap = await engine.cancel(out.job); break; }
    }
    const seconds = Math.round((Date.now() - started) / 1000);

    // The job's pi sessions: refusals (tool results carrying pi's validation error) and every fleet_handoff attempt.
    const sessionFiles = [...files(path.join(config.state_dir, 'jobs', out.job), '.jsonl'), ...files(jobDir, '.jsonl')];
    let refusals = 0;
    const attempts: Record<string, unknown>[] = [];
    for (const f of new Set(sessionFiles)) {
      for (const line of fs.readFileSync(f, 'utf8').split('\n')) {
        if (!line.trim()) continue;
        const entry = JSON.parse(line);
        if (strings(entry).some((s) => s.includes(REFUSAL))) refusals++;
        handoffCalls(entry, attempts);
      }
    }
    const piLog = files(path.join(config.state_dir, 'jobs', out.job), '.log')
      .map((f) => fs.readFileSync(f, 'utf8')).join('\n');
    const logRefusals = piLog.split(REFUSAL).length - 1;

    const r = snap.result as PassThroughResult | undefined;
    const args = (r?.result ?? {}) as Record<string, unknown>;
    const summary = typeof args.summary === 'string' ? args.summary : '';
    const lines = [
      '',
      `handoff-cap live: job ${out.job} state ${snap.state} after ${seconds} s; session files ${sessionFiles.length}`,
      `refusals: ${refusals} in the session(s), ${logRefusals} in the pi log(s)`
        + (refusals + logRefusals === 0 ? ' -- NO REFUSAL: the model fit the cap first time; the bounce was NOT exercised' : ''),
      `fleet_handoff attempts (summary lengths, in order): ${attempts.map((a) => (typeof a.summary === 'string' ? a.summary.length : 'none')).join(', ') || 'none'}`,
      ...attempts.slice(0, -1).map((a, i) => `attempt ${i + 1} summary: ${JSON.stringify(a.summary)}`),
      `final summary (${summary.length} chars): ${JSON.stringify(summary)}`,
      `final next_steps (${typeof args.next_steps === 'string' ? args.next_steps.length : 'none'}): ${JSON.stringify(args.next_steps ?? null)}`,
      '',
    ];
    process.stdout.write(lines.join('\n'));

    assert.equal(snap.state, 'done', `${snap.error ?? ''}${snap.question ? `\nquestion: ${snap.question.text}` : ''}`);
    assert.equal(r?.ended_by, 'result');
    assert.equal(r?.result_tool, 'fleet_handoff');
    assert.ok(summary.length >= 1 && summary.length <= CAPS.summary, `summary is ${summary.length} chars, cap ${CAPS.summary}`);
    if (typeof args.next_steps === 'string') assert.ok(args.next_steps.length <= CAPS.next_steps, `next_steps is ${args.next_steps.length}`);
    for (const g of (args.citations ?? []) as { citations: { note?: string }[] }[]) {
      for (const c of g.citations) if (c.note !== undefined) assert.ok(c.note.length <= CAPS.note, `a citation note is ${c.note.length}`);
    }
    assert.match(summary.trimEnd(), /[.!?)"'`]$/, 'the summary ends with sentence punctuation, not mid-word');
  } finally {
    await engine.shutdown();
  }
});
