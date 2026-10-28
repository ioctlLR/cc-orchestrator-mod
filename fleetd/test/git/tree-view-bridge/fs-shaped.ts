// fs-shaped: test/helpers/tree-view.ts's exports, answered by the git-backed TreeView (7a). hook.mjs puts
// this module in place of the fs helper when test/git/tree-view.test.ts runs step 1's
// test/policy/citations.test.ts unchanged, so step 1's case table is reused, not copied.
//
// fsTreeView(dir, rev, history) writes `dir` as a tree into a bare repo the history owns (a temporary
// index, `add -A`, `write-tree`: no ref, as fleetd writes the gate's tree at a result-tool call) and opens
// gitTreeView(env, <tree>, { revs: every tree this history has written }) in a worker thread. Each
// lineCount, blob and blobAt is one synchronous round trip to that view. The only translation is the
// label: step 1's cases name revs 'rev-1', 'rev-2', so `rev` is the label and blobAt maps a label to its
// tree id (an unknown label passes through unchanged). Every answer is the git view's own.
//
// FLEETD_TV_BRIDGE_LOG, when set, gets one line per view opened, so the caller can tell the redirect
// took effect.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { MessageChannel, receiveMessageOnPort, Worker } from 'node:worker_threads';
import { paths } from '../../../src/daemon/paths.ts';
import { ensureGitconfig, gitEnv } from '../../../src/git/env.ts';
import type { GitEnv } from '../../../src/git/run.ts';
import { testGitEnv } from '../../helpers/git-repo.ts';
import { tmpDir } from '../../helpers/tmp.ts';

export { blobId, countLines } from '../../helpers/tree-view.ts';

export class TreeHistory {
  /** label → tree id */
  readonly labels = new Map<string, string>();
  repo: { e: GitEnv; base: string; n: number } | undefined;
}

export interface FsTreeView {
  readonly rev: string;
  lineCount(path: string): number | null;
  blob(path: string): string | null;
  blobAt(rev: string, path: string): string | null;
  readonly history: TreeHistory;
  readonly root: string;
}

// Started at import and awaited (top-level await) until its imports have loaded: a worker loads modules
// through the main thread, so no blocking call may be made before 'ready'.
const worker = new Worker(new URL('./worker-entry.mjs', import.meta.url));
await new Promise<void>((resolve, reject) => {
  worker.once('message', () => resolve());
  worker.once('error', reject);
  worker.once('exit', (code) => reject(new Error(`git tree view bridge: the worker exited (${code}) before it was ready`)));
});
worker.unref();
let handles = 0;

function call(msg: Record<string, unknown>): unknown {
  const flag = new Int32Array(new SharedArrayBuffer(4));
  const { port1, port2 } = new MessageChannel();
  worker.postMessage({ ...msg, port: port2, flag }, [port2]);
  const waited = Atomics.wait(flag, 0, 0, 60_000);
  const got = receiveMessageOnPort(port1);
  port1.close();
  if (waited === 'timed-out' || got === undefined) throw new Error(`git tree view bridge: no answer to ${String(msg.op)}`);
  const m = got.message as { ok: boolean; value?: unknown; error?: string };
  if (!m.ok) throw new Error(`git tree view bridge: ${m.error}`);
  return m.value;
}

function git(args: string[], cwd: string, env: NodeJS.ProcessEnv): string {
  const r = spawnSync('git', args, { cwd, env: { ...testGitEnv(), ...env }, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} exited ${r.status}: ${r.stderr}`);
  return r.stdout.trim();
}

function newRepo(): { e: GitEnv; base: string; n: number } {
  const base = tmpDir('fleetd-tv-bridge-');
  const p = paths({ stateDir: path.join(base, 'state'), configDir: path.join(base, 'config'), socket: path.join(base, 'run', 's.sock') });
  ensureGitconfig(p);
  const gitDir = path.join(base, 'repo.git');
  git(['init', '-q', '--bare', '--template=', gitDir], base, {});
  return { e: gitEnv(p, { gitDir }), base, n: 0 };
}

export function fsTreeView(dir: string, rev: string, history: TreeHistory = new TreeHistory()): FsTreeView {
  history.repo ??= newRepo();
  const repo = history.repo;
  const env = { GIT_DIR: repo.e.gitDir, GIT_WORK_TREE: dir, GIT_INDEX_FILE: path.join(repo.base, `index-${++repo.n}`) };
  git(['add', '-A'], dir, env);
  const tree = git(['write-tree'], dir, env);
  history.labels.set(rev, tree);
  const handle = ++handles;
  call({ op: 'open', handle, env: repo.e, rev: tree, o: { revs: [...new Set(history.labels.values())] } });
  const log = process.env.FLEETD_TV_BRIDGE_LOG;
  if (log !== undefined) fs.appendFileSync(log, `${rev} ${tree}\n`);
  const real = (r: string): string => history.labels.get(r) ?? r;
  return {
    rev,
    root: dir,
    history,
    lineCount: (p) => call({ op: 'lineCount', handle, args: [p] }) as number | null,
    blob: (p) => call({ op: 'blob', handle, args: [p] }) as string | null,
    blobAt: (r, p) => call({ op: 'blobAt', handle, args: [real(r), p] }) as string | null,
  };
}
