// Sub-item 0a, integration: a real pi job from the vendored ESA copy against ESA's FakeRouter
// (STEP-2-PLAN §0 "The vendored ESA copy cannot run a job", "ESA's tests run real pi against FakeRouter.script";
// §3 0a; DESIGN §2a X5, X6).
//
// Run by the orchestrator (real pi, real bwrap): `node --import tsx --test test/integration/esa-smoke.int.test.ts`
// from fleetd/. A local-model job cannot run it (its sandbox's HOME is an empty tmpfs, so there is no pi): each
// test skips with the reason when pi, or for the sandboxed one bwrap, is unavailable.
//
// Inputs (environment):
//   FLEET_PI_BIN   optional: a pi binary to use as pi.bin. Without it, ESA's own resolution of the owner's managed
//                  install (pi.install_dir, ~/.pi/agent/install/current-version) is used, as fleetd will.
//
// What it does: builds the engine config through fleetd's buildEsaConfig (step 1, 7a) with the router at a
// RouterFake front, then sets only what a smoke needs on the validated Config: sandbox.enabled (false for the
// plan's case, true for the second test), pi.settings.retry off (as ESA's own tests do: a scripted turn is never
// retried). 1a's overrides (`pi.context_files: false`, `yield.mode: never`) are not this item's. The engine is
// `new Engine({ config, project_config: false, requester: 'fleetd', cwd: <repo> })`, as makeEngine builds it plus
// the cwd ESA's tests pass. The router key goes through fleetd's real path: a 0600 key file at paths.routerKey,
// read by ESA's `cat '<file>'` api_key_cmd, and the FakeRouter requires it.
//
// Rules pinned here that the plan leaves implicit:
//   - The script: turn 0 calls pi's `write` (a new file in the worktree), turn 1 calls `fleet_handoff`; the job
//     is `done`, `ended_by: result`, `result_tool: fleet_handoff`, the arguments passed through unchanged.
//   - "Nothing committed": the worktree's HEAD, the repo's branches and refs are as before; the new file is
//     untracked. "Nothing written under .esa/": neither the worktree nor the repo has a `.esa`, and
//     `.git/info/exclude` gains no `.esa/` line. job_dir holds result.json.
//   - The pi session loaded the vendored extension: ESA's pi.js EXTENSION is the copy's `extensions/esa.ts`, and
//     the model was offered `fleet_handoff` (only the extension registers result tools).
//   - With the sandbox on, the job runs under bwrap through the copy's `assets/forwarder.mjs` and ends the same.
//     Skipped when bwrap cannot make a user namespace on this host (a probe, as ESA's sandbox tests do).

import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { Engine, type Config, type JobSnapshot, type PassThroughResult, type ResultTool } from 'external-subagents/core';
import { buildEsaConfig } from '../../src/router/esa-config.ts';
import { makeConfig, makePaths } from '../router/fixtures.ts';
import { RouterFake } from '../helpers/router-fake.ts';
import { tmpDir } from '../helpers/tmp.ts';

const REPO = path.resolve(import.meta.dirname, '..', '..', '..');
const VENDORED = path.join(REPO, 'node_modules', 'external-subagents');

function piSkip(): string | false {
  const bin = process.env.FLEET_PI_BIN;
  if (bin) {
    try {
      fs.accessSync(bin, fs.constants.X_OK);
      return false;
    } catch {
      return `FLEET_PI_BIN=${bin} is not an executable file`;
    }
  }
  const cur = path.join(os.homedir(), '.pi', 'agent', 'install', 'current-version');
  return fs.existsSync(cur) ? false : `pi is not installed (no ${cur}; set FLEET_PI_BIN to a pi binary)`;
}

function bwrapSkip(): string | false {
  const r = spawnSync('/usr/bin/bwrap', ['--ro-bind', '/', '/', '--unshare-all', '--dev', '/dev', '--proc', '/proc', 'true']);
  return r.status === 0 ? false : `bwrap cannot run here (/usr/bin/bwrap probe: ${r.error?.message ?? `exit ${r.status}`})`;
}

const PI_SKIP = piSkip();
const SANDBOX_SKIP = PI_SKIP || bwrapSkip();
if (PI_SKIP) process.stdout.write(`SKIP esa-smoke: ${PI_SKIP}\n`);
else if (SANDBOX_SKIP) process.stdout.write(`SKIP esa-smoke (sandboxed): ${SANDBOX_SKIP}\n`);

const git = (dir: string, ...a: string[]) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8', stdio: 'pipe' });

const FLEET_TOOLS: ResultTool[] = [
  {
    name: 'fleet_handoff',
    schema: {
      type: 'object',
      properties: {
        outcome: { type: 'string', enum: ['done', 'blocked', 'gave-up'] },
        summary: { type: 'string' },
      },
      required: ['outcome', 'summary'],
    },
  },
  { name: 'fleet_escalate', schema: { type: 'object', properties: { reason: { type: 'string' } }, required: ['reason'] } },
];

/** A repo and a worktree of it on its own branch, as fleetd's card worktrees are (2b). */
function pipelineWorktree(): { repo: string; wt: string } {
  const repo = path.join(tmpDir('fleetd-smoke-repo-'), 'project');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'README.md'), '# smoke\n');
  git(repo, 'add', '-A');
  git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'init');
  const wt = path.join(tmpDir('fleetd-smoke-wt-'), 'wt');
  git(repo, 'worktree', 'add', '-q', '-b', 'fleet/1', wt, 'HEAD');
  return { repo, wt };
}

const fronts = new Set<RouterFake>();
after(async () => {
  for (const f of fronts) await f.stop();
});

async function engineFor(repo: string, sandbox: boolean): Promise<{ engine: Engine; front: RouterFake; stateDir: string }> {
  const front = new RouterFake();
  fronts.add(front);
  const key = crypto.randomBytes(16).toString('hex');
  front.router.apiKey = key;
  await front.start();
  const root = tmpDir('fleetd-smoke-');
  const paths = makePaths(path.join(root, 'state'), path.join(root, 'config'), path.join(root, 'run', 'fleetd.sock'));
  fs.mkdirSync(paths.configDir, { recursive: true });
  fs.writeFileSync(paths.routerKey, key, { mode: 0o600 });
  const cfg = makeConfig({
    baseUrl: `${front.url}/v1`,
    esaProfiles: { smoke: { model: 'local-a', kinds: ['code'], thinking: 'off', description: 'smoke' } },
  });
  delete process.env.ESA_ROUTER_API_KEY; // the daemon's startup step (1b): the key file is the only key
  const config: Config = buildEsaConfig(cfg, paths);
  config.sandbox.enabled = sandbox;
  config.pi.settings = { ...(config.pi.settings ?? {}), retry: { enabled: false } };
  if (process.env.FLEET_PI_BIN) config.pi.bin = process.env.FLEET_PI_BIN;
  // Never reach the real router (llama-router on 11434, a shared GPU): the engine is built only on the front.
  assert.equal(config.router.url, front.url, 'the engine\'s router is the RouterFake front');
  const engine = new Engine({ config, project_config: false, requester: 'fleetd', cwd: repo });
  return { engine, front, stateDir: config.state_dir };
}

async function waitDone(engine: Engine, id: string, timeoutMs: number): Promise<JobSnapshot> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const s = await engine.status(id, 2000);
    // waiting_input ends the wait too: the script asks nothing, so a question (a harness one: pi would not start)
    // is a failure to report now, not after the timeout.
    if (s.state === 'done' || s.state === 'failed' || s.state === 'cancelled' || s.state === 'waiting_input') return s;
    if (Date.now() > end) throw new Error(`job ${id} not done after ${timeoutMs} ms: ${JSON.stringify(s)}`);
  }
}

function logs(stateDir: string, id: string): string {
  const read = (f: string) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '(none)');
  const dir = path.join(stateDir, 'jobs', id);
  return `\n--- engine.log\n${read(path.join(dir, 'engine.log'))}\n--- pi-1.log\n${read(path.join(dir, 'pi-1.log'))}`;
}

const toolNames = (body: any): string[] => (body?.tools ?? []).map((t: any) => t.function?.name ?? t.name);

async function smoke(sandbox: boolean, timeoutMs: number): Promise<void> {
  const { repo, wt } = pipelineWorktree();
  const { engine, front, stateDir } = await engineFor(repo, sandbox);
  const jobDir = path.join(tmpDir('fleetd-smoke-task-'), 'attempt-1');
  let offered: string[] = [];
  front.router.script = (req: any, n: number) => {
    if (n === 0) {
      offered = toolNames(req.body);
      return { tools: [{ name: 'write', arguments: { path: 'smoke.txt', content: 'smoke\n' } }] };
    }
    return { tools: [{ name: 'fleet_handoff', arguments: { outcome: 'done', summary: 'Wrote smoke.txt.' } }] };
  };
  const headBefore = git(wt, 'rev-parse', 'HEAD').trim();
  const refsBefore = git(repo, 'for-each-ref', '--format=%(refname) %(objectname)');
  try {
    const out = (await engine.delegate({
      kind: 'code', profile: 'smoke', task: 'Write smoke.txt, then hand off.', worktree: wt, commit: false,
      job_dir: jobDir, result_tools: FLEET_TOOLS,
    })) as { status?: string; job: string };
    assert.ok(out.job, `delegate started a job: ${JSON.stringify(out)}`);
    const done = await waitDone(engine, out.job, timeoutMs);
    assert.equal(done.state, 'done', (done.error ?? '') + (done.question ? `\nquestion: ${done.question.text}` : '') + logs(stateDir, out.job));
    const r = done.result as PassThroughResult;
    assert.equal(r.ended_by, 'result', logs(stateDir, out.job));
    assert.equal(r.result_tool, 'fleet_handoff');
    assert.deepEqual(r.result, { outcome: 'done', summary: 'Wrote smoke.txt.' });

    // the extension that offered fleet_handoff is the vendored copy's
    assert.ok(offered.includes('fleet_handoff') && offered.includes('fleet_escalate'), `tools offered: ${offered.join(', ')}`);

    // the work is in the worktree, uncommitted
    assert.equal(fs.readFileSync(path.join(wt, 'smoke.txt'), 'utf8'), 'smoke\n');
    assert.equal(git(wt, 'rev-parse', 'HEAD').trim(), headBefore);
    assert.match(git(wt, 'status', '--porcelain'), /^\?\? smoke\.txt$/m);
    assert.equal(git(repo, 'for-each-ref', '--format=%(refname) %(objectname)'), refsBefore, 'no commit, no new branch');

    // nothing under .esa/, in the worktree or the repo; job_dir has the result
    assert.ok(!fs.existsSync(path.join(wt, '.esa')), 'no .esa/ in the worktree');
    assert.ok(!fs.existsSync(path.join(repo, '.esa')), 'no .esa/ in the repo');
    const exclude = path.join(repo, '.git', 'info', 'exclude');
    assert.ok(!fs.existsSync(exclude) || !fs.readFileSync(exclude, 'utf8').includes('.esa/'), 'no .esa/ exclude entry');
    assert.equal(JSON.parse(fs.readFileSync(path.join(jobDir, 'result.json'), 'utf8')).result_tool, 'fleet_handoff');
  } finally {
    await engine.shutdown();
  }
}

describe('ESA smoke from the vendored copy (real pi, FakeRouter)', () => {
  it('the vendored dist/pi.js runs the copy\'s extensions/esa.ts', { skip: PI_SKIP }, async () => {
    const pi = await import(pathToFileURL(path.join(VENDORED, 'dist', 'pi.js')).href);
    assert.equal(pi.EXTENSION, path.join(VENDORED, 'extensions', 'esa.ts'));
    assert.ok(fs.existsSync(pi.EXTENSION), `${pi.EXTENSION} exists`);
  });

  it('a code job in a caller\'s worktree, sandbox off: writes a file, calls fleet_handoff, ends by result, commits nothing', { skip: PI_SKIP, timeout: 150_000 }, async () => {
    await smoke(false, 120_000);
  });

  it('the same job sandboxed (bwrap and the copy\'s assets/forwarder.mjs) ends the same', { skip: SANDBOX_SKIP, timeout: 210_000 }, async () => {
    const sandbox = await import(pathToFileURL(path.join(VENDORED, 'dist', 'sandbox.js')).href);
    assert.equal(sandbox.FORWARDER, path.join(VENDORED, 'assets', 'forwarder.mjs'));
    assert.ok(fs.existsSync(sandbox.FORWARDER), `${sandbox.FORWARDER} exists`);
    await smoke(true, 180_000);
  });
});
