// 2a rework: git through fleetd (G133 ruling; DESIGN §2b "Git through fleetd"; REMOTE-HELPER-2026-10-20;
// SPIKE.md §13). Real git and the real helper (`fleetd/bin/git-remote-fleet` on PATH, FLEET_SOCKET
// set) against an in-process SocketServer with a fake peerCred, a temp state and config dir.
//
// Seams (2a-rework-seams.md "git_stream", "Helper", "project_add"):
//   - the server routes `POST /v1/git_stream` with `Upgrade: fleet-git` on http's `upgrade` event and
//     answers a plain POST there 400. The seams name no ServerDeps field for it; this file passes
//     `gitStream: { paths, hooksDir, idleMs?, maxBytes? }` (hooksDir is fleetd's `assets/git-hooks`,
//     idleMs and maxBytes the stream's own limits, defaults 120 s and 2 GiB) beside the existing
//     `limits: { idleTimeoutMs }`, through a non-literal deps object so this file type-checks
//     whatever the final field is. The project is made with the real `project_add` call
//     (`projectAddCall({ paths, configDir, config })`, test/git/project-create.test.ts).
//   - the helper prints a refusal as `fatal: fleet: <error.message>` and exits 128 (how it finds
//     the socket: test/cli/git-remote-fleet.test.ts).
//   - the per-stream log line (one JSON line on stderr, src/util/log.ts) carries the project, the
//     service, an outcome string (`ok`, `killed: idle`, `killed: cap`, `killed: shutdown`; `killed:
//     client gone` is racy against git's own exit on EOF, so not checked) and, for receive-pack,
//     the accepted `<old> <new> <ref>` lines. Its field names are not pinned: these tests look for
//     those strings among its values.
//
// Rules pinned here that the docs leave implicit:
//   - a planted `core.hooksPath` in the clone's config is refused by the G98 check (409) before any
//     git runs, so "fleetd's hooksPath beats the repo's" is only observable for planted `hooks/`
//     files: they never run on a push through the stream, while fleetd's pre-receive does (its ref
//     line reaches the log, and it refuses `refs/heads/fleet/x` in the same clone).
//   - `protocol` other than `version=0|1|2` is accepted and ignored (upload-pack speaks v0).
//   - every refusal is a JSON HTTP response and the connection then closes; an unreadable peer gets
//     no answer at all.
//   - the FLEET_REF_LOG temp file leaves nothing under `<state>/tmp` once the stream has logged.
//   - a killed stream leaves no upload-pack/receive-pack (nor anything in its process group) within
//     7 s (SIGTERM, then SIGKILL after 5 s, which a TERM-ignoring hook shows); a killed push moves no
//     ref. A client killed while pre-receive talks gets its receive-pack killed within 2 s. The
//     quarantine dir a kill may leave (G148) is not checked.
//   - receive-pack fscks what it receives: a commit with no committer is refused.
//
// Left open: bytes in/out in the log; the exact refusal messages beyond the keyword each row matches;
// GIT_PROTOCOL in practice (git speaks v0 over `connect`, SPIKE §13.2); two uids (S5).
//
// Until src/socket/handlers/project-add.ts and the server's git_stream route exist this file fails.

import { describe, it, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import type net from 'node:net';
import path from 'node:path';
import { SocketServer } from '../../src/socket/server.ts';
import { projectAddCall } from '../../src/socket/handlers/project-add.ts';
import { ensureGitconfig } from '../../src/git/env.ts';
import { paths, type Paths } from '../../src/daemon/paths.ts';
import type { PeerCred } from '../../src/socket/protocol.ts';
import { realClock } from '../../src/util/clock.ts';
import { tmpDir } from '../helpers/tmp.ts';
import { memoryStore } from '../helpers/store.ts';
import { FLEET_UID, PEERS, call, loadHarnessConfig, staticSource } from '../helpers/socket-client.ts';
import {
  scaf, sh, gitTry, gitAsync, testGitEnv, commit, plantHook, markerScript, markerLines, assertGitThroughFleetd, helperEnv, hooksDir,
  openStream, readAdvertisement, procs, servingGit, until, type StreamReply,
} from '../helpers/git-repo.ts';

// ---- the log, captured from stderr ----

const logged: string[] = [];
const origWrite = process.stderr.write;
before(() => {
  assertGitThroughFleetd();
  process.stderr.write = function (chunk: unknown, ...rest: unknown[]) {
    logged.push(String(chunk));
    return (origWrite as (...a: unknown[]) => boolean).call(process.stderr, chunk, ...rest);
  } as typeof process.stderr.write;
});
after(() => { process.stderr.write = origWrite; });

function strings(v: unknown, out: string[] = []): string[] {
  if (typeof v === 'string') out.push(v);
  else if (v && typeof v === 'object') for (const x of Object.values(v)) strings(x, out);
  return out;
}

/** Waits (≤ 5 s) for a log record naming the key and service, with `outcome` as a value and `has` in some value. */
function streamLogged(w: World, service: string, outcome: string, has?: string): Promise<boolean> {
  return until(() => logged.join('').split('\n').some((l) => {
    let rec: unknown;
    try { rec = JSON.parse(l); } catch { return false; }
    const vals = strings(rec);
    return vals.some((v) => v.includes(w.key)) && vals.some((v) => v.includes(service)) && vals.includes(outcome)
      && (has === undefined || vals.some((v) => v.includes(has)));
  }), 5000);
}

// ---- a world: server, project, a checkout whose `fleet` remote is fleet::<key> ----

interface World {
  root: string; p: Paths; socket: string; server: SocketServer;
  /** The peer the next connection reports; null makes peerCred throw. */
  peer: PeerCred | null;
  conns: number; key: string; clone: string; checkout: string; head: string; marker: string;
}

const worlds: { w: World; close: () => Promise<void> }[] = [];
afterEach(async () => { for (const x of worlds.splice(0)) await x.close(); });

let worldSeq = 0;

/** Each world's repo name is unique, so log lines never cross worlds. */
async function world(o: { idleTimeoutMs?: number; idleMs?: number; maxBytes?: number; hooks?: string } = {}): Promise<World> {
  const root = tmpDir('fleetd-stream-');
  const cfg = loadHarnessConfig(root);
  const configDir = path.join(root, 'config');
  const state = path.join(root, 'state');
  fs.mkdirSync(state);
  const socket = path.join(root, 'run', 'fleetd.sock');
  const p = paths({ stateDir: state, configDir, socket, projects: path.join(state, 'projects') });
  await ensureGitconfig(p);
  const store = memoryStore(realClock);
  const repo = `widget${++worldSeq}`;
  const w = { root, p, socket, peer: PEERS.owner, conns: 0, key: `local/o/${repo}`, clone: path.join(p.projects, 'local', 'o', repo), marker: path.join(root, 'MARKER') } as World;
  const deps = {
    store, config: staticSource(cfg), clock: realClock, fleetUid: FLEET_UID, dev: false,
    peerCred: (): PeerCred => { w.conns++; if (w.peer === null) throw new Error('no creds'); return w.peer; },
    calls: [projectAddCall({ paths: p, configDir, config: () => cfg })],
    ...(o.idleTimeoutMs !== undefined ? { limits: { idleTimeoutMs: o.idleTimeoutMs } } : {}),
    gitStream: { paths: p, hooksDir: o.hooks ?? hooksDir(), ...(o.idleMs !== undefined ? { idleMs: o.idleMs } : {}), ...(o.maxBytes !== undefined ? { maxBytes: o.maxBytes } : {}) },
  };
  w.server = new SocketServer(deps);
  await w.server.listen(socket);
  worlds.push({ w, close: async () => { await w.server.close().catch(() => undefined); store.close(); } });
  const co = scaf(path.join(root, 'src', 'widget'), { files: { 'a.txt': 'a\n' } });
  const r = await call(socket, 'project_add', { source: 'local', org: 'o', repo, account: 'owner', checkout: co.dir, object_format: 'sha1', branch: 'main' });
  assert.equal(r.status, 200, `project_add: ${r.text}`);
  // Seeded by plain git by path, off the server's path; every transfer under test goes through the helper.
  sh(co.dir, ['push', '-q', w.clone, 'main']);
  sh(co.dir, ['remote', 'add', 'fleet', `fleet::${w.key}`]);
  w.checkout = co.dir;
  w.head = co.head;
  w.peer = PEERS.owner;
  return w;
}

/** git through the helper (async: the server is in this process). */
const g = (w: World, cwd: string, args: string[], extra: NodeJS.ProcessEnv = {}) => gitAsync(cwd, args, helperEnv(w.socket, extra));
const refOf = (w: World, ref: string) => gitTry(w.clone, ['rev-parse', '--verify', '-q', ref]).stdout.trim() || null;
const ZERO = '0'.repeat(40);
const gitGone = (w: World) => until(() => servingGit(w.clone).length === 0, 7000);

describe('transfers through fleet::<key>', { timeout: 120_000 }, () => {
  it('ls-remote, clone, push a new branch and a fast-forward, fetch', async () => {
    const w = await world();
    const ls = await g(w, w.checkout, ['ls-remote', 'fleet']);
    assert.equal(ls.status, 0, ls.stderr);
    assert.match(ls.stdout, new RegExp(`^${w.head}\\trefs/heads/main$`, 'm'));

    const copy = path.join(w.root, 'copy');
    const cl = await g(w, w.root, ['clone', '-q', `fleet::${w.key}`, copy]);
    assert.equal(cl.status, 0, cl.stderr);
    assert.equal(sh(copy, ['rev-parse', 'HEAD']), w.head);

    sh(w.checkout, ['checkout', '-q', '-b', 'feature']);
    const tip = commit(w.checkout, { 'f.txt': 'f\n' }, 'feature');
    const pf = await g(w, w.checkout, ['push', '-q', 'fleet', 'feature']);
    assert.equal(pf.status, 0, pf.stderr);
    assert.equal(refOf(w, 'refs/heads/feature'), tip);
    assert.ok(await streamLogged(w, 'receive-pack', 'ok', `${ZERO} ${tip} refs/heads/feature`), "no ok log line with fleetd's pre-receive ref line");
    assert.deepEqual(fs.existsSync(path.join(w.p.stateDir, 'tmp')) ? fs.readdirSync(path.join(w.p.stateDir, 'tmp')) : [], [], 'the FLEET_REF_LOG file was left');

    sh(w.checkout, ['checkout', '-q', 'main']);
    const ff = commit(w.checkout, { 'b.txt': 'b\n' }, 'forward');
    assert.equal((await g(w, w.checkout, ['push', '-q', 'fleet', 'main'])).status, 0);
    assert.equal(refOf(w, 'refs/heads/main'), ff);

    sh(copy, ['checkout', '-q', '-b', 'from-copy']);
    const ct = commit(copy, { 'c.txt': 'c\n' }, 'from the copy');
    assert.equal((await g(w, copy, ['push', '-q', 'origin', 'from-copy'])).status, 0);
    const f = await g(w, w.checkout, ['fetch', '-q', 'fleet']);
    assert.equal(f.status, 0, f.stderr);
    assert.equal(sh(w.checkout, ['rev-parse', 'refs/remotes/fleet/from-copy']), ct);
  });
});

describe("push rules: fleetd's -c set and pre-receive", { timeout: 120_000 }, () => {
  it('a non-fast-forward and a force push are refused; deleting main or another branch is refused', async () => {
    const w = await world();
    sh(w.checkout, ['branch', 'other']);
    assert.equal((await g(w, w.checkout, ['push', '-q', 'fleet', 'other'])).status, 0);
    sh(w.checkout, ['commit', '-q', '--amend', '-m', 'rewritten']);
    assert.notEqual((await g(w, w.checkout, ['push', '-q', 'fleet', 'main'])).status, 0, 'a non-ff push was accepted');
    assert.notEqual((await g(w, w.checkout, ['push', '-q', '--force', 'fleet', 'main'])).status, 0, 'a force push was accepted');
    assert.equal(refOf(w, 'refs/heads/main'), w.head);
    for (const b of ['main', 'other']) {
      assert.notEqual((await g(w, w.checkout, ['push', '-q', 'fleet', `:${b}`])).status, 0, `deleting ${b} was accepted`);
      assert.equal(refOf(w, `refs/heads/${b}`), w.head, `${b} was deleted`);
    }
  });

  it('an object that fails fsck (a commit with no committer) is refused (receive.fsckObjects)', async () => {
    const w = await world();
    const tree = sh(w.checkout, ['rev-parse', 'HEAD^{tree}']);
    const body = `tree ${tree}\nparent ${w.head}\nauthor A <a@b.invalid> 0 +0000\n\nno committer\n`;
    const file = path.join(w.root, 'bad-commit');
    fs.writeFileSync(file, body);
    const oid = sh(w.checkout, ['hash-object', '-t', 'commit', '-w', '--literally', file]);
    assert.notEqual(gitTry(w.checkout, ['fsck', '--no-dangling', '--strict']).status, 0, 'harness: git fsck accepts the commit');
    sh(w.checkout, ['update-ref', 'refs/heads/bad', oid]);
    assert.notEqual((await g(w, w.checkout, ['push', '-q', 'fleet', 'bad'])).status, 0, 'a commit with no committer was accepted');
    assert.equal(refOf(w, 'refs/heads/bad'), null);
  });

  it('refs/heads/fleet/x, a tag and refs/notes/x are refused', async () => {
    const w = await world();
    sh(w.checkout, ['tag', 'v1']);
    for (const [spec, ref] of [['HEAD:refs/heads/fleet/x', 'refs/heads/fleet/x'], ['v1', 'refs/tags/v1'], ['HEAD:refs/notes/x', 'refs/notes/x']]) {
      assert.notEqual((await g(w, w.checkout, ['push', '-q', 'fleet', spec!])).status, 0, `${ref} was accepted`);
      assert.equal(refOf(w, ref!), null, `${ref} exists`);
    }
  });

  it("planted hooks/ files in the clone never run; fleetd's pre-receive does", async () => {
    const w = await world();
    for (const h of ['pre-receive', 'update', 'post-receive', 'post-update', 'reference-transaction', 'proc-receive']) plantHook(path.join(w.clone, 'hooks'), h, w.marker);
    sh(w.checkout, ['push', '-q', w.clone, 'HEAD:refs/heads/control']);
    for (const h of ['pre-receive', 'update', 'post-receive']) assert.ok(markerLines(w.marker).includes(h), `control: ${h} does not fire on a push by path`);
    fs.rmSync(w.marker);
    sh(w.checkout, ['branch', 'b2']);
    const r = await g(w, w.checkout, ['push', '-q', 'fleet', 'b2']);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(refOf(w, 'refs/heads/b2'), w.head);
    assert.ok(await streamLogged(w, 'receive-pack', 'ok', `${ZERO} ${w.head} refs/heads/b2`), "fleetd's pre-receive did not log the ref");
    assert.notEqual((await g(w, w.checkout, ['push', '-q', 'fleet', 'HEAD:refs/heads/fleet/y'])).status, 0);
    assert.deepEqual(markerLines(w.marker), [], `a planted hook ran: ${markerLines(w.marker).join(', ')}`);
  });

  for (const [what, plant, key] of [
    ['core.alternateRefsCommand (with an alternate)', (w: World) => {
      const alt = path.join(w.root, 'alt.git');
      sh(w.root, ['init', '-q', '--bare', alt]);
      fs.mkdirSync(path.join(w.clone, 'objects', 'info'), { recursive: true });
      fs.writeFileSync(path.join(w.clone, 'objects', 'info', 'alternates'), `${path.join(alt, 'objects')}\n`);
      sh(w.clone, ['config', 'core.alternateRefsCommand', markerScript(path.join(w.root, 'arc.sh'), w.marker, 'alternate-refs')]);
    }, /core\.alternaterefscommand/i],
    ['core.hooksPath', (w: World) => {
      plantHook(path.join(w.root, 'evil-hooks'), 'pre-receive', w.marker);
      sh(w.clone, ['config', 'core.hooksPath', path.join(w.root, 'evil-hooks')]);
    }, /core\.hookspath/i],
  ] as const) {
    it(`a planted ${what} in the clone's config: the stream is refused (409) and nothing runs`, async () => {
      const w = await world();
      plant(w);
      sh(w.checkout, ['push', '-q', w.clone, 'HEAD:refs/heads/control']);
      assert.ok(markerLines(w.marker).length > 0, 'control: the plant does not fire on a push by path');
      fs.rmSync(w.marker);
      sh(w.checkout, ['branch', 'b3']);
      const r = await g(w, w.checkout, ['push', '-q', 'fleet', 'b3']);
      assert.notEqual(r.status, 0);
      assert.match(r.stderr, /fatal: fleet: /);
      assert.match(r.stderr, key);
      const raw = await openStream(w.socket, { project: w.key, service: 'upload-pack', protocol: null });
      assert.equal(raw.status, 409);
      assert.equal(raw.json?.error?.code, 'conflict');
      assert.equal(refOf(w, 'refs/heads/b3'), null);
      assert.deepEqual(markerLines(w.marker), [], `the plant ran: ${markerLines(w.marker).join(', ')}`);
    });
  }
});

// Impl review 1 regressions: receive-pack has no --strict and enters `<clone>/.git` before
// `<clone>`, so a planted `.git` (a dir or a gitfile) would get a push the G98 check never saw; a
// symlinked level under <projects> would send a stream to another clone; `refs/heads/fleet` (no
// slash) is fleetd's too.
describe('impl review 1: the clone path and refs/heads/fleet', { timeout: 120_000 }, () => {
  /** A bare decoy with an alternate and a marker-writing core.alternateRefsCommand. */
  function decoyAt(w: World, at: string): string {
    sh(w.root, ['init', '-q', '--bare', at]);
    const alt = path.join(w.root, 'decoy-alt.git');
    sh(w.root, ['init', '-q', '--bare', alt]);
    fs.mkdirSync(path.join(at, 'objects', 'info'), { recursive: true });
    fs.writeFileSync(path.join(at, 'objects', 'info', 'alternates'), `${path.join(alt, 'objects')}\n`);
    sh(at, ['config', 'core.alternateRefsCommand', markerScript(path.join(w.root, 'decoy-arc.sh'), w.marker, 'decoy-alternate-refs')]);
    return at;
  }

  for (const [what, plant] of [
    ['a .git directory', (w: World) => decoyAt(w, path.join(w.clone, '.git'))],
    ['a .git gitfile', (w: World) => {
      const d = decoyAt(w, path.join(w.root, 'decoy.git'));
      fs.writeFileSync(path.join(w.clone, '.git'), `gitdir: ${d}\n`);
      return d;
    }],
  ] as const) {
    it(`${what} in the clone: refused (409) for both services, nothing runs, no ref moves anywhere`, async () => {
      const w = await world();
      const decoy = plant(w);
      // Control: a push by path enters the .git and runs the decoy's command.
      sh(w.checkout, ['push', '-q', w.clone, 'HEAD:refs/heads/control']);
      assert.ok(markerLines(w.marker).includes('decoy-alternate-refs'), 'control: the decoy does not run on a push by path');
      fs.rmSync(w.marker);
      sh(w.checkout, ['branch', 'b5']);
      const r = await g(w, w.checkout, ['push', '-q', 'fleet', 'b5']);
      assert.notEqual(r.status, 0, 'the push was accepted');
      assert.match(r.stderr, /fatal: fleet: .*\.git/);
      for (const service of ['receive-pack', 'upload-pack']) {
        const raw = await openStream(w.socket, { project: w.key, service, protocol: null });
        assert.equal(raw.status, 409, `${service}: ${raw.head}`);
        assert.equal(raw.json?.error?.code, 'conflict');
      }
      assert.equal(refOf(w, 'refs/heads/b5'), null);
      assert.equal(gitTry(decoy, ['rev-parse', '--verify', '-q', 'refs/heads/b5']).status, 1, 'the push reached the decoy');
      assert.deepEqual(servingGit(w.clone), []);
      assert.deepEqual(markerLines(w.marker), [], `the decoy ran: ${markerLines(w.marker).join(', ')}`);
    });
  }

  it('a symlinked org dir under <projects>: refused (409), no git spawned', async () => {
    const w = await world();
    fs.symlinkSync(path.dirname(w.clone), path.join(path.dirname(path.dirname(w.clone)), 'o2'));
    const key = w.key.replace('local/o/', 'local/o2/');
    const raw = await openStream(w.socket, { project: key, service: 'upload-pack', protocol: null });
    assert.equal(raw.status, 409, raw.head);
    assert.equal(raw.json?.error?.code, 'conflict');
    assert.deepEqual(servingGit(w.clone), []);
  });

  it('refs/heads/fleet (no slash) is refused', async () => {
    const w = await world();
    assert.notEqual((await g(w, w.checkout, ['push', '-q', 'fleet', 'HEAD:refs/heads/fleet'])).status, 0);
    assert.equal(refOf(w, 'refs/heads/fleet'), null);
  });
});

describe('refusals', { timeout: 120_000 }, () => {
  it('reach git as fatal: fleet: <message>, exit 128', async () => {
    const w = await world();
    for (const [what, peer, url, keyword] of [
      ["fleetd's own uid", PEERS.fleet, `fleet::${w.key}`, /uid/i],
      ['a uid that is no account', PEERS.other, `fleet::${w.key}`, /account/i],
      ['an account without git rights', PEERS.second, `fleet::${w.key}`, /git rights/i],
      ['an unknown project', PEERS.owner, 'fleet::local/o/nope', /no project local\/o\/nope/],
      ['a bad key', PEERS.owner, 'fleet::local/o/../widget', /./],
    ] as const) {
      w.peer = peer;
      const r = await g(w, w.checkout, ['ls-remote', url]);
      assert.equal(r.status, 128, `${what}: exit ${r.status}: ${r.stderr}`);
      assert.match(r.stderr, /^fatal: fleet: /m, `${what}: ${r.stderr}`);
      assert.match(r.stderr, keyword, what);
    }
  });

  it('are JSON HTTP answers with the seams\' status, code and reason, then the connection closes', async () => {
    const w = await world();
    const body = { project: w.key, service: 'upload-pack', protocol: null };
    const rows: [string, PeerCred, () => Promise<StreamReply>, number, string, string?][] = [
      ["fleetd's own uid", PEERS.fleet, () => openStream(w.socket, body), 403, 'forbidden_peer', 'fleet-uid'],
      ['a uid that is no account', PEERS.other, () => openStream(w.socket, body), 403, 'forbidden_peer', 'not-an-account'],
      ['an account without git rights', PEERS.second, () => openStream(w.socket, body), 403, 'forbidden_peer'],
      ['an unknown project', PEERS.owner, () => openStream(w.socket, { ...body, project: 'local/o/nope' }), 404, 'not_found'],
      ['a bad service', PEERS.owner, () => openStream(w.socket, { ...body, service: 'upload-archive' }), 400, 'bad_request'],
      ['an extra key', PEERS.owner, () => openStream(w.socket, { ...body, extra: 1 }), 400, 'bad_request'],
      ['a non-string protocol', PEERS.owner, () => openStream(w.socket, { ...body, protocol: 2 }), 400, 'bad_request'],
      ['a body that is not JSON', PEERS.owner, () => openStream(w.socket, null, { raw: '{ nope' }), 400, 'bad_request'],
      ['a body over 4096 bytes', PEERS.owner, () => openStream(w.socket, { ...body, protocol: 'x'.repeat(4100) }), 400, 'bad_request'],
      ['another Upgrade value', PEERS.owner, () => openStream(w.socket, body, { upgrade: 'websocket' }), 400, 'bad_request'],
      ['an upgrade on another path', PEERS.owner, () => openStream(w.socket, body, { path: '/v1/status' }), 400, 'bad_request'],
      ...['local/o', 'local/o/widget/x', '../o/widget', 'local/.o/widget', 'local/o/-widget', 'local/o/widget.merge', '/local/o/widget'].map(
        (k): [string, PeerCred, () => Promise<StreamReply>, number, string] => [`key ${k}`, PEERS.owner, () => openStream(w.socket, { ...body, project: k }), 400, 'bad_request']),
    ];
    for (const [what, peer, send, status, code, reason] of rows) {
      w.peer = peer;
      const r = await send();
      assert.equal(r.status, status, `${what}: ${r.head}`);
      assert.match(r.head, /\r\ncontent-type: application\/json/i, what);
      assert.equal(r.json?.ok, false, what);
      assert.equal(r.json?.error?.code, code, what);
      assert.equal(r.json?.error?.reason, reason, what);
    }
    assert.match((await openStream(w.socket, { ...body, project: 'local/o/nope' })).json?.error?.message ?? '', /no project local\/o\/nope/);
    assert.deepEqual(servingGit(w.clone), [], 'a refused stream spawned git');
  });

  it('a plain POST to git_stream is 400 "needs Upgrade: fleet-git"; an unreadable peer gets no answer', async () => {
    const w = await world();
    const r = await call(w.socket, 'git_stream', { project: w.key, service: 'upload-pack' });
    assert.equal(r.status, 400, r.text);
    assert.match(r.json?.error?.message ?? '', /Upgrade: fleet-git/i);
    w.peer = null;
    const n = await openStream(w.socket, { project: w.key, service: 'upload-pack', protocol: null });
    assert.equal(n.status, 0, `an unreadable peer was answered: ${n.head}`);
    assert.deepEqual(servingGit(w.clone), []);
  });

  it('protocol version=2 reaches upload-pack as GIT_PROTOCOL; another string is ignored', async () => {
    const w = await world();
    for (const [protocol, v2] of [['version=2', true], [null, false], ['version=2 x', false], ['version=9', false]] as const) {
      const r = await openStream(w.socket, { project: w.key, service: 'upload-pack', protocol });
      assert.equal(r.status, 101, `protocol ${protocol}: ${r.head} ${JSON.stringify(r.json)}`);
      const adv = (await readAdvertisement(r.socket!, r.rest)).toString('latin1');
      assert.equal(/^[0-9a-f]{4}version 2\n/.test(adv), v2, `protocol ${protocol}: ${adv.slice(0, 80)}`);
      r.socket!.end('0000');
      await new Promise((res) => r.socket!.once('close', res).resume());
    }
  });
});

const closed = (s: net.Socket) => new Promise<void>((res) => { if (s.destroyed) res(); else s.once('close', () => res()); s.resume(); });

describe('stream lifetime', { timeout: 120_000 }, () => {
  it("the server's idle timeout does not end a live stream; the stream ends when git does", async () => {
    const w = await world({ idleTimeoutMs: 300 });
    const r = await openStream(w.socket, { project: w.key, service: 'upload-pack', protocol: null });
    assert.equal(r.status, 101);
    await readAdvertisement(r.socket!, r.rest);
    let gone = false;
    r.socket!.once('close', () => { gone = true; });
    await new Promise((res) => setTimeout(res, 900));
    assert.equal(gone, false, "the server's 300 ms idle timeout ended the stream");
    r.socket!.write('0000');
    await closed(r.socket!);
    assert.ok(await streamLogged(w, 'upload-pack', 'ok'));
  });

  // The hook ignores SIGTERM (and its `sleep` inherits that), so only the SIGKILL 5 s later ends it (G148).
  it("the stream's own idle limit kills a stalled push, SIGKILL after SIGTERM: no ref moved, nothing left", async () => {
    const slow = path.join(tmpDir(), 'hooks');
    fs.mkdirSync(slow);
    const nap = `15.${process.pid}${worldSeq}`; // a sleep argument no other process on the host has
    const hook = path.join(slow, 'pre-receive');
    fs.writeFileSync(hook, `#!/bin/sh\ntrap '' TERM\ncat >/dev/null\nsleep ${nap}\n`, { mode: 0o755 });
    const w = await world({ idleMs: 500, hooks: slow });
    sh(w.checkout, ['branch', 'stalled']);
    const r = await g(w, w.checkout, ['push', '-q', 'fleet', 'stalled']);
    assert.notEqual(r.status, 0, 'the stalled push succeeded');
    assert.ok(await streamLogged(w, 'receive-pack', 'killed: idle'));
    assert.ok(await gitGone(w), 'receive-pack outlived the kill');
    assert.ok(await until(() => !procs().some((p) => p.cmd.includes(hook) || p.cmd.includes(`sleep ${nap}`)), 7000), 'the TERM-ignoring hook survived: no SIGKILL came');
    assert.equal(refOf(w, 'refs/heads/stalled'), null);
  });

  it('the byte cap kills a push past it: no ref moved, git gone', async () => {
    const w = await world({ maxBytes: 64 * 1024 });
    sh(w.checkout, ['checkout', '-q', '-b', 'big']);
    fs.writeFileSync(path.join(w.checkout, 'big.bin'), randomBytes(1024 * 1024));
    commit(w.checkout, {}, 'big');
    assert.notEqual((await g(w, w.checkout, ['push', '-q', 'fleet', 'big'])).status, 0, 'a push over the cap succeeded');
    assert.ok(await streamLogged(w, 'receive-pack', 'killed: cap'));
    assert.ok(await gitGone(w));
    assert.equal(refOf(w, 'refs/heads/big'), null);
  });

  // The client dies while pre-receive runs. The hook writes to stderr every 0.2 s, which receive-pack
  // relays over side-band, so the server's next write to the dead socket fails (a silent hook would
  // leave a half-open socket that hides the dead client). The log's outcome is not pinned.
  it('a client killed mid-push: git is killed within 2 s, no ref moved', async () => {
    const slow = path.join(tmpDir(), 'hooks');
    fs.mkdirSync(slow);
    const hook = path.join(slow, 'pre-receive');
    fs.writeFileSync(hook, '#!/bin/sh\ncat >/dev/null\ni=0; while [ $i -lt 30 ]; do echo tick >&2; sleep 0.2; i=$((i+1)); done\n', { mode: 0o755 });
    const w = await world({ hooks: slow });
    sh(w.checkout, ['branch', 'gone']);
    const client = spawn('git', ['push', '-q', 'fleet', 'gone'], { cwd: w.checkout, env: { ...testGitEnv(), ...helperEnv(w.socket) }, detached: true, stdio: 'ignore' });
    try {
      assert.ok(await until(() => procs().some((p) => p.cmd.includes(hook)), 10_000), 'harness: the hook never ran');
    } finally {
      process.kill(-client.pid!, 'SIGKILL');
    }
    assert.ok(await until(() => servingGit(w.clone).length === 0, 2000), 'receive-pack outlived its client by 2 s');
    await new Promise((res) => setTimeout(res, 7000)); // past the hook's 6 s, had it survived
    assert.equal(refOf(w, 'refs/heads/gone'), null, 'the ref moved after the client left');
  });

  it('a client that half-closes after the advertisement: upload-pack ends within 2 s and the socket closes', async () => {
    const w = await world();
    const r = await openStream(w.socket, { project: w.key, service: 'upload-pack', protocol: null });
    assert.equal(r.status, 101);
    await readAdvertisement(r.socket!, r.rest);
    assert.ok(servingGit(w.clone).length > 0, 'harness: no upload-pack seen');
    r.socket!.end(); // half-close: the server must end git's stdin
    assert.ok(await until(() => servingGit(w.clone).length === 0, 2000), 'upload-pack outlived the half-close by 2 s');
    const shut = await Promise.race([closed(r.socket!).then(() => true), new Promise<false>((res) => setTimeout(() => res(false), 5000))]);
    assert.ok(shut, 'the server never closed its side');
  });

  it("close() kills a live stream's git: nothing left in its process group", async () => {
    const w = await world();
    const r = await openStream(w.socket, { project: w.key, service: 'upload-pack', protocol: null });
    assert.equal(r.status, 101);
    await readAdvertisement(r.socket!, r.rest);
    const groups = new Set(servingGit(w.clone).map((p) => p.pgid));
    assert.ok(groups.size > 0, 'harness: no upload-pack seen');
    const own = procs().find((p) => p.pid === process.pid)?.pgid;
    assert.ok(own !== undefined && !groups.has(own), "git runs in the test's process group, not its own (detached: true)");
    const done = await Promise.race([w.server.close().then(() => true), new Promise<false>((res) => setTimeout(() => res(false), 10_000))]);
    assert.ok(done, 'close() did not resolve within 10 s with a live stream');
    assert.ok(await until(() => procs().every((p) => !groups.has(p.pgid)), 7000), 'a process of the stream\'s group outlived close()');
    await closed(r.socket!);
    assert.ok(await streamLogged(w, 'upload-pack', 'killed: shutdown'));
  });
});

describe("every git runs with fleetd's built env, never the process's", { timeout: 120_000 }, () => {
  it("a packObjectsHook in the process HOME's .gitconfig or GIT_CONFIG_COUNT does not reach upload-pack", async () => {
    const w = await world();
    const home = path.join(w.root, 'hostile-home');
    const hook = path.join(w.root, 'poh.sh');
    fs.writeFileSync(hook, `#!/bin/sh\necho pack-objects-hook >> '${w.marker}'\nexec "$@"\n`, { mode: 0o755 });
    fs.mkdirSync(path.join(home, '.config', 'git'), { recursive: true });
    const body = `[uploadpack]\n\tpackObjectsHook = ${hook}\n`;
    fs.writeFileSync(path.join(home, '.gitconfig'), body);
    fs.writeFileSync(path.join(home, '.config', 'git', 'config'), body);
    // Control: plain upload-pack under that HOME runs it.
    sh(w.root, ['clone', '-q', '--no-local', `file://${w.clone}`, path.join(w.root, 'control')], { HOME: home, GIT_CONFIG_GLOBAL: undefined as unknown as string });
    assert.ok(markerLines(w.marker).includes('pack-objects-hook'), 'control: the packObjectsHook does not run under plain git');
    fs.rmSync(w.marker);

    const injected: Record<string, string> = {
      HOME: home, XDG_CONFIG_HOME: path.join(home, '.config'),
      GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'uploadpack.packObjectsHook', GIT_CONFIG_VALUE_0: hook,
      GIT_CONFIG_PARAMETERS: `'uploadpack.packobjectshook'='${hook}'`,
    };
    const prev: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(injected)) { prev[k] = process.env[k]; process.env[k] = v; }
    try {
      const r = await g(w, w.root, ['clone', '-q', `fleet::${w.key}`, path.join(w.root, 'through')]);
      assert.equal(r.status, 0, r.stderr);
    } finally {
      for (const [k, v] of Object.entries(prev)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    }
    assert.equal(sh(path.join(w.root, 'through'), ['rev-parse', 'HEAD']), w.head);
    assert.deepEqual(markerLines(w.marker), [], "upload-pack read the process's HOME or GIT_CONFIG_*");
  });
});
