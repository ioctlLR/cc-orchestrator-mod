// Sub-item 4l, integration: ClaudeBackend on the REAL line (STEP-2-PLAN §3 Item 4 → 4l "integration"; DESIGN §11a;
// SPIKE §14 item 4; G431, G453). The unit tests (test/anthropic/backend*.test.ts) run 4c's fake `claude` through the
// `spawn` seam with no bwrap and a FakeEgress; here nothing of the line is faked: launch.ts's buildLine and 4a's
// netLineSecret build it, 4a's spawnSandboxed runs /usr/bin/bwrap with the token on the fd-3 payload, and a live
// EgressProxy (3a) serves the sandbox's forwarder. Only `claude` itself is the fake (fake-claude.mjs), run inside the
// sandbox.
//
// Run by the orchestrator: `PATH=/usr/bin:$PATH node --import tsx --test test/integration/claude-backend.int.test.ts`
// from fleetd/. Skipped with the reason when bwrap cannot run here.
//
// How the fake gets into the sandbox: buildLine binds exactly the worktree, the git dirs, the exchange dir, the prompt
// file, `claudeBin` (the file), the mod dir (read-only), the artifact dir and the session's config dir (writable);
// HOME and /tmp are empty tmpfs inside. So a copy of fake-claude.mjs and its scenario sit in the (fake) mod dir,
// `claudeBin` is a /bin/sh shim that execs `process.execPath fake-claude.mjs <scenario> "$@"` (netLine binds
// process.execPath itself when it lives under HOME), and the fake's report goes to the artifact dir (writable). The
// fake's transcript goes where the engine's does: <CLAUDE_CONFIG_DIR>/projects/<slug>/<session>.jsonl.
//
// The egress proxy's upstream is fake: `resolve` answers one public address for api.anthropic.com only (anything
// else throws), and `dial` connects to a local TCP listener whatever address it is given. Nothing leaves the host.
// The token is built at run time (in no source text, argv or env of this process); scenarios carry its sha256.
//
// Pinned here (one judge attempt, judge-tests of a basic-tree card, the fleet_verdict held by the gate mid-run):
//   C1 end to end: the fake accepted §11a's line (no argv or env errors), initialize first, the first turn at `next`,
//      the fleet_verdict reached gate.check and the engine got `verdict accept`; one sessions row, ended.
//   C2 the token: the fake saw it in CLAUDE_CODE_OAUTH_TOKEN (sha256 match) and not on its argv or its own
//      /proc/self/cmdline; while the fake is alive (its verdict held), no readable host /proc/*/cmdline holds it, nor
//      /proc/<bwrap>/environ; and afterwards no log line, WorkerEvent, engine event, store row or file under the state
//      dir holds it (any of its secretForms).
//   C3 egress: from inside the sandbox, a CONNECT to a host off the allowlist (example.com:443) is answered 403 and
//      recorded as a refusal for the box `claude-<attempt>-1`; a CONNECT to api.anthropic.com:443 is answered 200 and
//      reaches the fake upstream; resolve was asked for api.anthropic.com only.
//   C4 cleanup: the egress box is closed (its socket unlinked), the child is gone, the handle has left live(); the
//      session's config dir stays (it is the evidence source, removed by cleanup at the pipeline's close, 10b, pinned
//      in test/runners/cleanup.test.ts) and holds the transcript.
//   C5 evidence (G431): captureEvidence for the card writes tasks/<task>/evidence/claude/<n>/1/<slug>/<session>.jsonl.gz,
//      byte-identical to the transcript once gunzipped, a manifest item naming it, and nothing else of the config dir.
//
// Not covered here (the fake has no file-system probe step, and 4c's file is not this item's): the worktree is
// read-only inside, ~/.config/fleet is empty inside, no /run/user. test/integration/sandbox.int.test.ts pins the
// mounts for netLine; the live run (test/live/anthropic.live.test.ts) exercises them with the real engine.

import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import zlib from 'node:zlib';

import { secretForms } from '../../src/anthropic/redact.ts';
import { captureEvidence } from '../../src/runners/evidence.ts';
import type { EngineEvent } from '../../src/templates/engine.ts';
import { lineExpect, waitFor } from '../anthropic/claude-rig.ts';
import { FAKE_CLAUDE, readReport, sha256, type Scenario } from '../helpers/fake-claude.ts';
import { bwrapsNaming, claudeWorld, filesUnder, judgeSpec, procFiles, storeDump } from './claude-world.ts';

const BWRAP = '/usr/bin/bwrap';
const VERDICT_TOOL = 'mcp__fleet__fleet_verdict';
/** A public address (no blocked range) the fake resolver gives api.anthropic.com; the dial never goes there. */
const API_ADDR = '160.79.104.10';

function bwrapSkip(): string | false {
  const r = spawnSync(BWRAP, ['--ro-bind', '/', '/', '--unshare-all', '--dev', '/dev', '--proc', '/proc', 'true']);
  if (r.status !== 0) return `bwrap cannot run here (${BWRAP} probe: ${r.error?.message ?? `exit ${r.status}`})`;
  return false;
}
const SKIP = bwrapSkip();
if (SKIP) process.stdout.write(`SKIP claude-backend: ${SKIP}\n`);

/** Built from pieces so the whole value is in no source text, argv or env of this process. */
const TOKEN = ['sk-ant-oat01-FAKE', 'int', process.pid.toString(36), Date.now().toString(36)].join('-');
const FORMS = secretForms(TOKEN);
const hasToken = (s: string): boolean => FORMS.some((f) => s.includes(f));
const q = (v: string): string => `'${v.replaceAll("'", `'\\''`)}'`;

/** The claude-world with the fake inside the mod dir, a shim as claudeBin, and a fake upstream behind the proxy. */
async function world() {
  const upstreamHits: string[] = [];
  const upstream = net.createServer((s) => { upstreamHits.push('connected'); s.end(); });
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
  after(() => new Promise<void>((r) => upstream.close(() => r())));
  const upPort = (upstream.address() as net.AddressInfo).port;
  const resolves: string[] = [];
  const dials: string[] = [];
  let scenarioPath = '';
  const w = await claudeWorld({
    prefix: 'fleetd-cbi-',
    installToken: (configDir) => {
      const tf = path.join(configDir, 'accounts', 'owner.token');
      fs.writeFileSync(tf, `${TOKEN}\n`, { mode: 0o600 });
      fs.chmodSync(tf, 0o600);
    },
    line: (root) => {
      const modDir = path.join(root, 'mod');
      fs.mkdirSync(path.join(modDir, '.claude-plugin'), { recursive: true });
      const fake = path.join(modDir, 'fake-claude.mjs');
      fs.copyFileSync(FAKE_CLAUDE, fake);
      scenarioPath = path.join(modDir, 'scenario.json');
      const claudeBin = path.join(root, 'bin', 'claude');
      fs.mkdirSync(path.dirname(claudeBin), { recursive: true });
      fs.writeFileSync(claudeBin, `#!/bin/sh\nexec ${q(process.execPath)} ${q(fake)} ${q(scenarioPath)} "$@"\n`, { mode: 0o755 });
      return { claudeBin, modDir };
    },
    resolve: async (host) => {
      resolves.push(host);
      if (host !== 'api.anthropic.com') throw new Error(`the test resolver knows only api.anthropic.com, not ${host}`);
      return [API_ADDR];
    },
    dial: (address, port) => { dials.push(`${address}:${port}`); return net.connect({ host: '127.0.0.1', port: upPort }); },
  });
  return { ...w, upstreamHits, resolves, dials, scenarioPath, reportPath: path.join(w.dirs.artifacts, 'fake-claude.report.json') };
}

describe('ClaudeBackend on the real line: bwrap, the fd-3 token, a live EgressProxy, the fake claude inside', { skip: SKIP }, () => {
  it('C1–C5: one judge attempt end to end', { timeout: 60_000 }, async () => {
    const w = await world();
    const { cardRoot, spec } = await judgeSpec(w, 'Do the judge-tests work for the card.');
    const task = spec.task;
    const att = { id: spec.attemptId, n: spec.attemptN };

    const sc: Scenario = {
      name: 'claude-backend-int', report: w.reportPath, tokenSha256: sha256(TOKEN), expect: lineExpect(),
      sessionId: 'int-session-0001',
      turns: [{ steps: [
        { proxy: { url: 'https://example.com/' } },
        { proxy: { url: 'https://api.anthropic.com/' } },
        { text: 'checking the tests' },
        { tool: VERDICT_TOOL, id: 'toolu_int_verdict', input: { decision: 'accept', notes: 'fine', citations: [] }, output: 'Recorded. Stop now.' },
      ] }],
    };
    fs.writeFileSync(w.scenarioPath, JSON.stringify(sc, null, 1));
    w.gate.holdNext((c) => c.tool === VERDICT_TOOL || c.tool === 'fleet_verdict');
    w.handled.splice(0);

    const handle = await w.backend.launch(spec);
    const boxId = `claude-${att.id}-1`;
    const socket = path.join(w.p.egressRun, 'egress', `${boxId}.sock`);

    // ---- while the fake is alive: its verdict is held by the gate ----
    await waitFor(() => w.gate.held.length === 1, 'the fleet_verdict check to be held', 20_000);
    const rep0 = readReport(w.reportPath);
    assert.deepEqual(rep0.argvErrors, [], 'the fake accepted §11a\'s line');
    assert.deepEqual(rep0.envErrors, [], 'and its env');
    assert.equal(rep0.token.present, true, 'C2: CLAUDE_CODE_OAUTH_TOKEN is set inside');
    assert.equal(rep0.token.matches, true, 'C2: and is the account\'s token');
    assert.equal(rep0.argvHasToken, false, 'C2: not on claude\'s argv');
    assert.equal(rep0.cmdlineHasToken, false, 'C2: not in its /proc/self/cmdline');
    assert.ok(fs.existsSync(socket), 'the egress box is open while the fake runs');

    const needle = Buffer.from(TOKEN);
    const cmdlines = procFiles('cmdline');
    assert.ok(cmdlines.length > 20, `scanned only ${cmdlines.length} cmdlines`);
    assert.ok(cmdlines.some(([, b]) => b.includes(Buffer.from('fake-claude.mjs'))), 'the scan saw the fake\'s own cmdline (the sandbox shares the host\'s /proc view of its pids)');
    const hits = cmdlines.filter(([, b]) => b.includes(needle)).map(([pid]) => pid);
    assert.deepEqual(hits, [], `C2: the token is in /proc/{${hits.join(',')}}/cmdline`);
    const fakePid = rep0.pid;   // in the sandbox's pid namespace; the host scan above covers the host's view
    assert.ok(Number.isInteger(fakePid));
    const bwraps = bwrapsNaming(w.claudeBin);
    assert.ok(bwraps.length >= 1, 'C2: the bwrap running the line is visible on the host');
    for (const [pid] of bwraps) {
      let env: Buffer;
      try { env = fs.readFileSync(`/proc/${pid}/environ`); } catch { continue; }
      assert.ok(!env.includes(needle), `C2: /proc/${pid}/environ (bwrap) holds the token`);
    }

    // C3 (the probes ran before the held verdict)
    assert.equal(rep0.proxy.length, 2, `two CONNECT probes: ${JSON.stringify(rep0.proxy)}`);
    const [off, api] = rep0.proxy;
    assert.equal(off!.target, 'example.com:443');
    assert.equal(off!.status, 403, `C3: a host off the allowlist is refused: ${JSON.stringify(off)}`);
    assert.equal(api!.target, 'api.anthropic.com:443');
    assert.equal(api!.status, 200, `C3: the allowed host is tunnelled: ${JSON.stringify(api)}`);
    assert.deepEqual(w.resolves, ['api.anthropic.com'], 'C3: the refused host was never resolved');
    assert.deepEqual(w.dials, [`${API_ADDR}:443`], 'C3: one dial, to the vetted address');
    await waitFor(() => w.upstreamHits.length === 1, 'the tunnel to reach the fake upstream');
    assert.deepEqual(w.refusals.map((r) => ({ sandbox: r.sandbox, host: r.host, port: r.port })), [{ sandbox: boxId, host: 'example.com', port: 443 }]);

    // ---- release the verdict; the attempt ends ----
    w.gate.held[0]!.release();
    await waitFor(() => handle.state() === 'ended', 'the attempt to end', 20_000);

    // C1
    const rep = readReport(w.reportPath);
    assert.equal(rep.received[0]?.type, 'control_request');
    assert.equal(rep.received[0]?.subtype, 'initialize', 'C1: initialize is the first frame');
    assert.equal(rep.turns[0]?.priority, 'next', 'C1: the first turn at next (G450)');
    assert.match(rep.turns[0]!.text, /Do the judge-tests work for the card\./);
    assert.deepEqual(rep.hookCalls.map((c) => [c.tool, c.decision]), [[VERDICT_TOOL, 'allow']], 'C1: the verdict was allowed');
    assert.ok(w.gate.checks.some((c) => c.callId === 'toolu_int_verdict'), 'C1: the verdict reached gate.check by its tool_use id');
    const verdicts = w.handled.filter((e) => e.kind === 'verdict');
    assert.equal(verdicts.length, 1, `C1: one verdict reached the engine: ${JSON.stringify(w.handled.map((e) => e.kind))}`);
    assert.equal((verdicts[0] as Extract<EngineEvent, { kind: 'verdict' }>).decision, 'accept');
    assert.deepEqual(w.downs, [], 'no down state');

    // C4
    await waitFor(() => !w.backend.live().includes(handle), 'the handle to leave live()');
    const sessions = w.h.store.attempts.sessions(att.id);
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0]!.engine_session_id, 'int-session-0001');
    await waitFor(() => w.h.store.attempts.sessions(att.id)[0]!.ended_at !== null, 'the session row to end');
    await waitFor(() => !fs.existsSync(socket), 'C4: the egress box to close (its socket unlinked)');
    assert.ok(rep.exit !== null, 'C4: the fake exited');
    const leftBwrap = bwrapsNaming(w.claudeBin);
    assert.deepEqual(leftBwrap.map(([pid]) => pid), [], 'C4: no bwrap of this line is left');
    const configDir = path.join(w.p.workers, String(task.id), String(att.n), '1');
    assert.ok(fs.existsSync(configDir), 'C4: the session config dir stays for the evidence (cleanup removes it at close)');
    const slug = w.dirs.worktree.replace(/[^A-Za-z0-9]/g, '-');
    const transcript = path.join(configDir, 'projects', slug, 'int-session-0001.jsonl');
    assert.equal(rep.transcript, transcript, 'the fake wrote its transcript where the engine does');
    assert.ok(fs.existsSync(transcript), 'C4: the transcript is in the config dir');

    // C5: the evidence capture over the real layout this run left
    await captureEvidence({ paths: w.p, store: w.h.store, config: () => w.h.cfg }, cardRoot, undefined);
    const ev = path.join(w.p.tasks, String(task.id), 'evidence');
    const rel = path.join('claude', String(att.n), '1', slug, 'int-session-0001.jsonl.gz');
    const got = filesUnder(ev).map((f) => path.relative(ev, f)).sort();
    const prompt = path.join('claude', String(att.n), '1.prompt.md.gz');   // 3a, G502: the session's prompt file
    assert.deepEqual(got, [prompt, rel, 'manifest.json'].sort(), 'C5: only the prompt file and the transcript (and the manifest)');
    assert.deepEqual(zlib.gunzipSync(fs.readFileSync(path.join(ev, rel))), fs.readFileSync(transcript), 'C5: byte-identical');
    const items = (JSON.parse(fs.readFileSync(path.join(ev, 'manifest.json'), 'utf8')) as { items: { source: string; path?: string; skipped?: boolean }[] }).items;
    assert.deepEqual(items.filter((i) => i.path === rel).map((i) => i.source), [transcript]);

    // C2, after: the sweep
    for (const [i, l] of w.logs.entries()) assert.ok(!hasToken(`${l.msg} ${JSON.stringify(l.fields ?? {})}`), `log line ${i} (${l.level}) carries the token`);
    assert.ok(!w.stderr.some(hasToken), 'stderr carries the token');
    assert.ok(!w.worker.some((e) => hasToken(JSON.stringify(e))), 'a WorkerEvent carries the token');
    assert.ok(!hasToken(JSON.stringify(w.handled)), 'an engine event carries the token');
    assert.ok(!hasToken(storeDump(w.h)), 'a store row carries the token');
    for (const f of filesUnder(w.p.stateDir)) {
      assert.ok(!hasToken(fs.readFileSync(f, 'latin1')), `a file under the state dir carries the token: ${f}`);
    }
    for (const f of filesUnder(ev)) {
      if (f.endsWith('.gz')) assert.ok(!hasToken(zlib.gunzipSync(fs.readFileSync(f)).toString('latin1')), `evidence carries the token: ${f}`);
    }
    assert.deepEqual(procFiles('cmdline').filter(([, b]) => b.includes(needle)).map(([pid]) => pid), [], 'no cmdline holds it after the run');
  });
});
