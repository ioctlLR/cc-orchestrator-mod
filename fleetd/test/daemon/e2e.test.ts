// Step 1's last piece (STEP-1-PLAN §4 G5): every component wired into src/main.ts through
// Lifecycle, and one daemon end-to-end test. The process is spawned as
//   node --import tsx src/main.ts --dev --state-dir <tmp>/state --config-dir <tmp>/config
//        --socket <tmp>/run/fleetd.sock
// under a temp HOME (and XDG_CONFIG_HOME inside it), never the default dirs.
//
// Seams this file relies on (main.ts is wired by the implementer):
//
//   Startup order (§1 "Startup order"), each a Lifecycle component in this order: config
//   (watchConfig(p.configDir, { users: getentResolver(), fleetUid: process.getuid(), dev,
//   validateTemplates, clock: realClock }); invalid files reported, never fatal, G3) → store
//   (Store.open(p.db), migrated) → ESA engine (makeEngine(cfg, p)) → monitors (RouterMonitor over
//   engine.router, keyFile p.routerKey; the gate's sweep) → socket (SocketServer with
//   buildCalls(HandlerDeps), peerCred from socket/peer.ts, fleetUid process.getuid(), dev) →
//   log "listening". Shutdown: Lifecycle.stop() in reverse, exit 0, socket unlinked.
//   HandlerDeps: engine = the TemplateEngine (§2.4; with onAttemptEnded → gate.attemptEnded once
//   4d lands), gate = the PolicyGate (§2.5; engine: the TemplateEngine, citations:
//   createCitationValidator()), monitor = the RouterMonitor (§2.7), keyStatus = () =>
//   readRouterKey(p.routerKey), store, config = () => source.current(), dev = args.dev.
//   The engine and gate wiring past what the socket shows (onAttemptEnded, the gate's tree dep)
//   cannot be observed over the socket in step 1; it is stated here, not tested.
//
//   src/templates/step1-ports.ts (new, the implementer's): the engine's Ports in step 1, where
//   git, issues chats and ESA jobs do not exist yet (step 2). main.ts passes this to the engine.
//     export class StepOnePorts implements Ports { constructor(deps: { store: Store }) }
//     - every effect is logged (util/log.ts), none throws synchronously;
//     - raiseIssue(i) writes through store.issues.raise (an open issue row for i.account);
//     - commitGate and snapshotAndReset reject with an Error whose message says "step 2";
//       pollExternal does not throw and polls nothing (logged as "not available until step 2");
//     - chooseType(candidates) resolves the first candidate;
//     - ownsRef → false (no refs exist before step 2);
//     - writeArtifact(task, name, v) keeps v in memory; readArtifact(task, name) returns it,
//       undefined when none was written;
//     - stopTask, deliverAnswer: logged only.
//
//   status gains one field (G3: "every error is listed in status"):
//     config_errors: ConfigError[]   // source.current().errors, { file, kind, message } each
//   shown only to an allowlisted peer (ctx.actingAccount set), like the router key status (G10):
//   a fleet-uid peer's status (an issue chat) has no config_errors key at all.
//
// Preflight (the whole file skips with the reason otherwise): os.userInfo() works and
// `getent passwd <name>` gives this process's uid; the socket path (<tmpdir>/fe2e-XXXXXX/run/
// fleetd.sock) is under 100 bytes (sun_path is 108).
//
// Pinned rules (the plan is silent; the simplest that fits):
// - uid resolution: the owner's unix_user is the test's own user name (os.userInfo()), resolved
//   by main.ts's real getentResolver; no fake getent. fleetd then runs as the owner, so --dev is
//   required: without it the owner is a 'rejected' config error and authorizePeer refuses the
//   fleet uid (G9). With --dev the owner's attach is allowlisted (actingAccount = owner).
// - After create_task with template linear, nothing promotes in step 1 (no scheduler until step 2):
//   the pipeline's '@root' is running and its first node 'a' is the only other task, queued or
//   ready (main.ts may run promote()); status counts it (queued + ready = 1, all else 0) and never
//   the root. The rows are read from <state>/fleetd.sqlite with a read-only connection (WAL).
// - endpoints reaches health up after the first poll (monitor polls at start), every request the
//   RouterFake saw carried `Authorization: Bearer <router.key>`, and key is { ok: true }.
// - An invalid agent file (an unknown key: strict schema) is one config_errors entry
//   { file: 'agents/broken.json', kind: 'schema' } and the daemon still starts and serves.
// - A second start on the same state dir exits 75 ("fleetd already running") and leaves the first
//   daemon's socket alone.
// - SIGTERM → exit 0, socket file gone.
// - The router key never appears on stdout, stderr or in any answer.
// - Without --dev (fleetd's uid is the test's, so the peer is the fleet uid): the owner is a
//   'rejected' config error and has no uid, attach as the fleet uid for 'owner' still works (issue
//   chats, G9), and that peer's status has no config_errors and its endpoints no key.

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { RouterFake } from '../helpers/router-fake.ts';
import { call, type Reply } from '../helpers/socket-client.ts';
import { basicJson, copyBasic } from '../helpers/config-tree.ts';
import { memoryStore, seedPipeline } from '../helpers/store.ts';
import { removeTree } from '../helpers/tmp.ts';
import { PROTOCOL } from '../../src/socket/protocol.ts';
import type { Ports } from '../../src/templates/ports.ts';
import type { Store } from '../../src/store/store.ts';
import type { TaskRow } from '../../src/store/tasks.ts';
import {
  startDaemon, waitForSocket, waitExit, killAll, canConnect, pollUntil, daemonDirs,
  EXIT_LOCK_HELD, type DaemonDirs, type Proc,
} from './fixtures/proc.ts';

const READY_MS = 20_000; // ESA's import under tsx is slow
const KEY = `e2e-router-key-${randomBytes(12).toString('hex')}`;
const PROJECT = 'local/afward/scratch';

const ROOT_PREFIX = path.join(os.tmpdir(), 'fe2e-');
const SOCKET_TAIL = path.join('run', 'fleetd.sock');

/** Why this file cannot run here, or undefined. Runs before any RouterFake or tmp dir exists. */
function preflight(): string | undefined {
  let name: string;
  try {
    name = os.userInfo().username;
  } catch (e) {
    return `os.userInfo() failed: ${(e as Error).message}`;
  }
  const r = spawnSync('getent', ['passwd', name], { encoding: 'utf8', timeout: 5000 });
  if (r.status !== 0) return `getent passwd ${name} exited ${String(r.status)}${r.error ? ` (${r.error.message})` : ''}`;
  const uid = Number((r.stdout.split('\n')[0] ?? '').split(':')[2]);
  if (uid !== process.getuid!()) return `getent passwd ${name} gives uid ${uid}, not this process's ${process.getuid!()}`;
  const socketLen = Buffer.byteLength(path.join(`${ROOT_PREFIX}XXXXXX`, SOCKET_TAIL));
  if (socketLen >= 100) return `the socket path under ${os.tmpdir()} would be ${socketLen} bytes (needs < 100)`;
  return undefined;
}

const SKIP = preflight();

interface World { root: string; dirs: DaemonDirs; home: string; checkout: string; fake: RouterFake }

/** A config tree, router key and RouterFake; on any setup failure the fake is stopped and the root removed. */
async function world(): Promise<World> {
  const root = fs.mkdtempSync(ROOT_PREFIX);
  const fake = new RouterFake();
  try {
    fake.router.apiKey = KEY;
    fake.router.models = [
      { id: 'Qwen3.8-Flash-Next', context_length: 131_072 },
      { id: 'Qwen3.6-35B-A3B', context_length: 65_536 },
      { id: 'Qwen3.8-27B', context_length: 65_536 },
    ];
    fake.router.resident = 'Qwen3.8-Flash-Next';
    await fake.start();

    const dirs = daemonDirs(root);
    assert.equal(dirs.socket, path.join(root, SOCKET_TAIL));
    assert.ok(Buffer.byteLength(dirs.socket) < 100, `socket path ${dirs.socket} is too long`);
    const home = path.join(root, 'home');
    fs.mkdirSync(home, { recursive: true });
    const checkout = path.join(root, 'work', 'scratch'); // lexical only, never created (DESIGN §2b)

    const endpoints = basicJson('endpoints.json');
    endpoints['llama-router'].base_url = fake.url;
    endpoints['llama-router'].monitor = { router_poll_ms: 300, status_poll_ms: 300, down_after: 2 };
    copyBasic(dirs.config, {
      accounts: { owner: { ...basicJson('accounts/owner.json'), unix_user: os.userInfo().username } },
      endpoints,
      projects: { [PROJECT]: { account: 'owner', checkout } },
      agents: { broken: { ...basicJson('agents/implementer.json'), name: 'broken', not_a_field: true } },
    });
    fs.writeFileSync(path.join(dirs.config, 'router.key'), `${KEY}\n`, { mode: 0o600 });
    fs.chmodSync(path.join(dirs.config, 'router.key'), 0o600);
    return { root, dirs, home, checkout, fake };
  } catch (e) {
    await fake.stop().catch(() => undefined);
    removeTree(root);
    throw e;
  }
}

function start(w: World, opts: { dev?: boolean } = {}): Proc {
  return startDaemon(w.dirs, {
    extra: opts.dev === false ? [] : ['--dev'],
    env: { HOME: w.home, XDG_CONFIG_HOME: path.join(w.home, '.config') },
  });
}

function ok(r: Reply, what: string): any {
  assert.equal(r.status, 200, `${what}: ${r.status} ${r.text}`);
  assert.equal(r.json?.ok, true, `${what}: ${r.text}`);
  return r.json.data;
}

function assertNoKey(text: string, where: string): void {
  assert.equal(text.includes(KEY), false, `the router key appears in ${where}`);
}

describe('fleetd end to end (G5): a dev daemon on a temp state and config dir with a RouterFake', { skip: SKIP }, () => {
  let w: World;
  let proc: Proc;
  let attachment: string;
  let rootId: number;
  const answers: string[] = [];

  before(async () => {
    w = await world();
    proc = start(w);
    await waitForSocket(proc, w.dirs.socket, READY_MS);
  });

  after(async () => {
    await killAll();
    await w?.fake.stop();
    if (w) removeTree(w.root);
  });

  it('attach from inside the project checkout gives that project', async () => {
    const r = await call(w.dirs.socket, 'attach', {
      session_id: 'e2e-session-1', cwd: path.join(w.checkout, 'sub', 'dir'), account: 'owner', kind: 'chat', protocol: PROTOCOL,
    });
    answers.push(r.text);
    const d = ok(r, 'attach');
    assert.equal(typeof d.attachment, 'string');
    assert.equal(d.project, PROJECT);
    assert.equal(d.protocol, PROTOCOL);
    attachment = d.attachment;
  });

  it('create_task with template linear makes the root and its first node', async () => {
    assert.ok(attachment, 'attach ran first');
    const r = await call(w.dirs.socket, 'create_task', { attachment, template: 'linear', input: { brief: 'e2e brief' } });
    answers.push(r.text);
    const d = ok(r, 'create_task');
    assert.equal(typeof d.root, 'number');
    rootId = d.root;

    const db = new DatabaseSync(w.dirs.state + '/fleetd.sqlite', { readOnly: true });
    try {
      const rows = db.prepare('SELECT id, node, state, root FROM tasks WHERE root = ? OR id = ? ORDER BY id')
        .all(rootId, rootId) as { id: number; node: string; state: string; root: number | null }[];
      const root = rows.find((t) => t.id === rootId);
      assert.ok(root, `root ${rootId} is a task row: ${JSON.stringify(rows)}`);
      assert.equal(root.node, '@root');
      assert.equal(root.state, 'running');
      const nodes = rows.filter((t) => t.id !== rootId);
      assert.equal(nodes.length, 1, `only the first node exists (lazy traversal, G4): ${JSON.stringify(rows)}`);
      assert.equal(nodes[0]!.node, 'a');
      assert.ok(['queued', 'ready'].includes(nodes[0]!.state), `first node is ${nodes[0]!.state}`);
    } finally {
      db.close();
    }
  });

  it('status counts the first node (never the root), shows dev and lists the config error', async () => {
    assert.ok(rootId, 'create_task ran first');
    const r = await call(w.dirs.socket, 'status', { attachment });
    answers.push(r.text);
    const d = ok(r, 'status');
    assert.equal(d.account, 'owner');
    assert.equal(d.dev, true);
    const counts = d.counts as Record<string, number>;
    assert.equal((counts.queued ?? 0) + (counts.ready ?? 0), 1, JSON.stringify(counts));
    const others = Object.entries(counts).filter(([s]) => s !== 'queued' && s !== 'ready');
    for (const [s, n] of others) assert.equal(n, 0, `counts.${s}`);
    assert.equal(d.running, 0);
    assert.ok(Array.isArray(d.config_errors), `status.config_errors: ${r.text}`);
    const broken = (d.config_errors as { file: string; kind: string; message: string }[])
      .filter((e) => e.file === 'agents/broken.json');
    assert.equal(broken.length, 1, JSON.stringify(d.config_errors));
    assert.equal(broken[0]!.kind, 'schema');
    assert.equal(typeof broken[0]!.message, 'string');
    // The bad agent file stopped nothing: the owner's other config loaded (attach found the project).
    for (const e of d.config_errors as { file: string }[]) {
      assert.notEqual(e.file, 'accounts/owner.json', `the owner resolved under --dev: ${JSON.stringify(e)}`);
    }
  });

  it('endpoints is up after the first poll, and every router request carried the key file\'s Bearer', async () => {
    assert.ok(attachment, 'attach ran first');
    const d = await pollUntil(proc, 'endpoints health up', async () => {
      const r = await call(w.dirs.socket, 'endpoints', { attachment });
      answers.push(r.text);
      const data = ok(r, 'endpoints');
      return data.health?.state === 'up' ? data : undefined;
    }, 10_000);
    assert.equal(d.endpoint, 'llama-router');
    assert.deepEqual(d.key, { ok: true });
    assert.ok(d.models['Qwen3.8-Flash-Next'], `models: ${JSON.stringify(Object.keys(d.models))}`);
    assert.ok(w.fake.credentials.length > 0, 'the RouterFake saw requests');
    const seen = new Set(w.fake.credentials.map((c) => c.path));
    for (const p of ['/router', '/status', '/v1/models']) assert.ok(seen.has(p), `GET ${p} was made`);
    for (const c of w.fake.credentials) assert.equal(c.authorization, `Bearer ${KEY}`, `${c.path} carried the key`);
  });

  it('the parcel calls (F3) and project_add (2a) are wired: answered by their handlers, not 404', async () => {
    assert.ok(attachment, 'attach ran first');
    const list = await call(w.dirs.socket, 'parcel_list', { attachment, box: 'in' });
    answers.push(list.text);
    const d = ok(list, 'parcel_list');
    assert.ok(Array.isArray(d.parcels), `parcel_list: ${list.text}`);
    for (const name of ['parcel_send', 'parcel_read', 'parcel_import']) {
      const r = await call(w.dirs.socket, name, { attachment });
      answers.push(r.text);
      assert.equal(r.status, 400, `${name} with no fields is its handler's bad_request: ${r.text}`);
    }
    const add = await call(w.dirs.socket, 'project_add', {});
    answers.push(add.text);
    assert.equal(add.status, 400, `project_add with no fields is its handler's bad_request: ${add.text}`);
  });

  it('a second start on the same state dir exits 75 and leaves the first daemon serving', async () => {
    const second = start(w);
    const exit = await waitExit(second, READY_MS);
    assert.equal(exit.code, EXIT_LOCK_HELD, second.stderr());
    assert.match(second.stderr(), /fleetd already running \(lock /);
    assert.ok(await canConnect(w.dirs.socket), 'the first daemon\'s socket still accepts');
    const r = await call(w.dirs.socket, 'status', { attachment });
    assert.equal(r.status, 200, r.text);
    assertNoKey(second.stdout() + second.stderr(), 'the second start\'s output');
  });

  it('SIGTERM exits 0 and removes the socket; the key never appeared anywhere', async () => {
    assert.ok(proc.child.kill('SIGTERM'));
    const exit = await waitExit(proc, 10_000);
    assert.deepEqual(exit, { code: 0, signal: null }, proc.stderr());
    assert.equal(fs.existsSync(w.dirs.socket), false, 'socket unlinked');
    assertNoKey(proc.stdout(), 'stdout');
    assertNoKey(proc.stderr(), 'stderr');
    for (const a of answers) assertNoKey(a, 'an answer');
  });
});

describe('fleetd without --dev: the peer is the fleet uid (an issue chat\'s view)', { skip: SKIP }, () => {
  let w: World;
  let proc: Proc;

  before(async () => {
    w = await world();
    proc = start(w, { dev: false });
    await waitForSocket(proc, w.dirs.socket, READY_MS);
  });

  after(async () => {
    await killAll();
    await w?.fake.stop();
    if (w) removeTree(w.root);
  });

  it('attach for owner works; status shows no config_errors and endpoints no key to this peer', async () => {
    const a = ok(await call(w.dirs.socket, 'attach', {
      session_id: 'e2e-issue-chat', cwd: w.checkout, account: 'owner', kind: 'issue:1', protocol: PROTOCOL,
    }), 'attach as the fleet uid');
    const st = await call(w.dirs.socket, 'status', { attachment: a.attachment });
    const d = ok(st, 'status');
    assert.equal(d.account, 'owner');
    assert.equal(d.dev, false);
    assert.equal('config_errors' in d, false, `a fleet-uid peer sees no config_errors: ${st.text}`);
    const ep = await call(w.dirs.socket, 'endpoints', { attachment: a.attachment });
    assert.equal('key' in ok(ep, 'endpoints'), false, ep.text);
    assertNoKey(st.text + ep.text, 'an answer');
    assert.ok(proc.child.kill('SIGTERM'));
    assert.equal((await waitExit(proc, 10_000)).code, 0, proc.stderr());
    assertNoKey(proc.stdout() + proc.stderr(), 'the output');
  });
});

describe('StepOnePorts (src/templates/step1-ports.ts): the engine\'s ports before step 2', () => {
  // Imported dynamically so a missing module fails this block only, not the daemon tests above.
  async function ports(store: Store): Promise<Ports> {
    const mod = await import('../../src/templates/step1-ports.ts') as { StepOnePorts: new (d: { store: Store }) => Ports };
    return new mod.StepOnePorts({ store });
  }
  const row = (id: number, root: number): TaskRow => ({ id, root, node: 'a', state: 'running' }) as unknown as TaskRow;

  it('raiseIssue writes an open issue through IssueRepo', async () => {
    const store = memoryStore();
    try {
      const p = await ports(store);
      const root = seedPipeline(store, { account: 'owner' });
      p.raiseIssue({ account: 'owner', kind: 'escalation', root, title: 'needs you', text: 'details' });
      const open = store.issues.open('owner');
      assert.equal(open.length, 1);
      assert.equal(open[0]!.root, root);
      assert.equal(open[0]!.title, 'needs you');
      assert.equal(open[0]!.kind, 'escalation');
    } finally {
      store.close();
    }
  });

  it('commitGate and snapshotAndReset fail with "step 2"; pollExternal does not throw', async () => {
    const store = memoryStore();
    try {
      const p = await ports(store);
      await assert.rejects(p.commitGate(row(2, 1)), /step 2/);
      await assert.rejects(p.snapshotAndReset(1, 'last_gate'), /step 2/);
      assert.doesNotThrow(() => p.pollExternal(row(2, 1)));
      assert.equal(p.ownsRef(1, 'refs/heads/x'), false);
    } finally {
      store.close();
    }
  });

  it('chooseType resolves the first candidate; artifacts read back; the rest are logged only', async () => {
    const store = memoryStore();
    try {
      const p = await ports(store);
      assert.equal(await p.chooseType(['implementer', 'fixer'], row(2, 1)), 'implementer');
      assert.equal(p.readArtifact(row(2, 1), 'brief'), undefined);
      p.writeArtifact(row(2, 1), 'brief', { text: 'x' });
      assert.deepEqual(p.readArtifact(row(2, 1), 'brief'), { text: 'x' });
      assert.equal(p.readArtifact(row(3, 1), 'brief'), undefined);
      assert.doesNotThrow(() => p.stopTask(row(2, 1), 'cancel'));
      assert.doesNotThrow(() => p.deliverAnswer(row(2, 1), 'yes'));
    } finally {
      store.close();
    }
  });
});
