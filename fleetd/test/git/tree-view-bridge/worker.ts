// The worker half of fs-shaped.ts's bridge (7a): it holds the real git-backed views (src/git/tree-view.ts,
// whose factory is async) and answers the main thread's synchronous calls. Each request carries a
// MessagePort for the reply and an Int32Array over a SharedArrayBuffer that is set and notified once the
// reply is posted, so the main thread can Atomics.wait for it. The worker posts 'ready' once its imports
// have loaded (the main thread awaits that before any blocking call: module loading in a worker needs the
// main thread's loop); a module that fails to load is the worker's 'error' instead.

import { parentPort, type MessagePort } from 'node:worker_threads';
import { gitTreeView } from '../../../src/git/tree-view.ts';
import type { GitEnv } from '../../../src/git/run.ts';
import type { TreeView } from '../../../src/policy/citations.ts';

type Req =
  | { op: 'open'; handle: number; env: GitEnv; rev: string; o: { revs: string[] }; port: MessagePort; flag: Int32Array }
  | { op: 'lineCount' | 'blob' | 'blobAt'; handle: number; args: string[]; port: MessagePort; flag: Int32Array };

const views = new Map<number, TreeView>();

async function answer(m: Req): Promise<unknown> {
  if (m.op === 'open') {
    views.set(m.handle, await gitTreeView(m.env, m.rev, m.o));
    return null;
  }
  const v = views.get(m.handle);
  if (v === undefined) throw new Error(`no view ${m.handle}`);
  if (m.op === 'blobAt') return v.blobAt(m.args[0]!, m.args[1]!);
  return m.op === 'blob' ? v.blob(m.args[0]!) : v.lineCount(m.args[0]!);
}

parentPort!.on('message', (m: Req) => {
  answer(m).then(
    (value) => m.port.postMessage({ ok: true, value }),
    (err: unknown) => m.port.postMessage({ ok: false, error: err instanceof Error ? (err.stack ?? err.message) : String(err) }),
  ).finally(() => {
    Atomics.store(m.flag, 0, 1);
    Atomics.notify(m.flag, 0);
  });
});

parentPort!.postMessage('ready');
