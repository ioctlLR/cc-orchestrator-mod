// Sub-item 4l, evidence: the Anthropic half's sources in the real Claude layout (STEP-2-PLAN §3 Item 4 → 4l; G431,
// G441; DESIGN §4 Cleanup "Evidence"). test/runners/cleanup.test.ts pins evidence.ts's rules (10b) with small
// hand-made trees; this file feeds captureEvidence a session config dir laid out as `claude -p` 2.1.318 leaves it
// (copied in shape from the A-S spike's config dirs, ~/.cache/fleet/spike/a-s-2026-11-04/<run>/config/, 2026-11-04)
// beside the files 4h's buildLine writes (G441's `<workers>/<task>/<n>/<seq>.prompt.md`).
//
// The layout, per session (CLAUDE_CONFIG_DIR = <workers>/<task>/<n>/<seq>/):
//   .claude.json, backups/.claude.json.backup.<ms>, policy-limits.json{,.signature.json,.stamp.json},
//   remote-settings.json{,.synced-at}, plugins/store/<plugin>.json, sessions/ (empty),
//   projects/<slug>/<session-uuid>.jsonl, where <slug> is the cwd with every non-alphanumeric byte a '-'
//   (so /home/u/.cache/x becomes -home-u--cache-x).
//
// Pinned here:
//   V1 every session's projects/<slug>/<uuid>.jsonl, and only those, lands at
//      tasks/<task>/evidence/claude/<n>/<seq>/<slug>/<uuid>.jsonl.gz, byte-identical once gunzipped; two attempts and
//      a second session of the first are kept apart by <n>/<seq>; one manifest item per transcript, `bytes` its size.
//   V2 nothing else of a config dir or of <workers>/<task>/<n>/ reaches evidence: a canary in .claude.json, the
//      backup, policy limits, remote settings, the plugin store, a stray file at the <n> level and a link named like
//      a prompt file appears in no evidence byte and in no captured item's path.
//   V3 a Haiku call's dir (<workers>/haiku/<id>/, G441) is no task's: nothing of it is captured.
//   V4 3a, G470 Gap B (STEP-3-PLAN §3 3a bullet 2; §6 G502; DESIGN §4 Cleanup "Evidence"): each session's prompt
//      file, a regular file <workers>/<task>/<n>/<seq>.prompt.md (G441), is captured beside its session as
//      tasks/<task>/evidence/claude/<n>/<seq>.prompt.md.gz, gzip as the transcripts, byte-identical once gunzipped,
//      one manifest item { source, path, bytes } each, and never a skipped item. Only that name: another regular
//      file at that level is not captured (its item, if any, is a skip), and a symlink named <seq>.prompt.md is not
//      followed (evidence.ts's link rule). This flips 4l's pin of "not a directory" skips.
//
// No git: captureEvidence with `clone` undefined records the root's diff as a skipped item (pinned in cleanup.test.ts).

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

import { paths } from '../../src/daemon/paths.ts';
import { captureEvidence } from '../../src/runners/evidence.ts';
import type { FleetConfig } from '../../src/config/types.ts';
import type { TaskId } from '../../src/domain.ts';
import { memoryStore, seedPipeline, seedTask } from '../helpers/store.ts';
import { tmpDir } from '../helpers/tmp.ts';

const CANARY = 'CANARY-config-dir-must-not-reach-evidence';
const PROMPT = 'PROMPT-the-agent-was-told-this';
const slugOf = (cwd: string): string => cwd.replace(/[^A-Za-z0-9]/g, '-');

interface Item { source: string; path?: string; bytes: number; truncated?: boolean; skipped?: boolean; reason?: string }

function put(file: string, body: string): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body, { mode: 0o600 });
  return file;
}

function walk(dir: string, rel = ''): string[] {
  const out: string[] = [];
  let entries: fs.Dirent[];
  try { entries = fs.readdirSync(path.join(dir, rel), { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const r = path.join(rel, e.name);
    if (e.isDirectory()) out.push(...walk(dir, r));
    else out.push(r);
  }
  return out.sort();
}

/** One session's config dir as 2.1.318 leaves it, plus G441's prompt file; returns the transcript path. */
function session(workers: string, task: TaskId, n: number, seq: number, o: { cwd: string; uuid: string; lines: string[] }): string {
  const base = path.join(workers, String(task), String(n));
  const cfg = path.join(base, String(seq));
  put(path.join(base, `${seq}.prompt.md`), `You are the judge. ${PROMPT} ${n}/${seq}\n`);
  put(path.join(cfg, '.claude.json'), JSON.stringify({ firstStartTime: '2026-11-04T13:19:00.000Z', userID: CANARY, projects: { [o.cwd]: {} } }));
  put(path.join(cfg, 'backups', '.claude.json.backup.1793798354470'), JSON.stringify({ userID: CANARY }));
  put(path.join(cfg, 'policy-limits.json'), JSON.stringify({ restrictions: {}, note: CANARY }));
  put(path.join(cfg, 'policy-limits.json.signature.json'), JSON.stringify({ sig: CANARY }));
  put(path.join(cfg, 'policy-limits.json.stamp.json'), JSON.stringify({ at: CANARY }));
  put(path.join(cfg, 'remote-settings.json'), '{}');
  put(path.join(cfg, 'remote-settings.json.synced-at'), CANARY);
  put(path.join(cfg, 'plugins', 'store', 'cc-plugin-agents-md_builtin-b049b47b3618.json'), JSON.stringify({ id: CANARY }));
  fs.mkdirSync(path.join(cfg, 'sessions'), { recursive: true });
  return put(path.join(cfg, 'projects', slugOf(o.cwd), `${o.uuid}.jsonl`), o.lines.map((l) => `${l}\n`).join(''));
}

const line = (type: string, sessionId: string, text: string): string =>
  JSON.stringify({ type, sessionId, message: { role: type, content: [{ type: 'text', text }] }, uuid: `${sessionId}-${type}`, timestamp: '2026-11-04T13:19:01.000Z' });

describe('captureEvidence over the real Claude config-dir layout (G431)', () => {
  it('V1–V4: transcripts and prompt files only, kept apart by attempt and session', async () => {
    const root = fs.realpathSync(tmpDir('fleetd-ev-claude-'));
    const p = paths({ stateDir: path.join(root, 'state'), configDir: path.join(root, 'config'), socket: path.join(root, 'run', 'fleetd.sock') });
    const store = memoryStore();
    const card = seedPipeline(store, { template: 'software', project: null });
    const judge = seedTask(store, card, { node: 'judge-tests', fn: 'check', state: 'done' });
    for (let i = 0; i < 2; i++) {
      const id = store.attempts.start({ task: judge, endpoint: 'anthropic', model: 'haiku', account: 'owner', agent_type_def: {}, template_def: {} });
      store.attempts.end(id, { state: 'failed', ended_by: 'test' });
    }
    const ns = store.attempts.byTask(judge).map((a) => a.n);
    assert.equal(ns.length, 2);
    const [n1, n2] = ns as [number, number];
    const wt = path.join(root, 'state', 'worktrees', 'local', 'o', 'r', String(card));
    const u1 = '56d5aede-c0ec-42d5-96fa-1e5caa78919d';
    const u2 = 'aa98070a-0118-4593-bc44-479c0ea9009d';
    const u3 = '0e1f2a3b-4c5d-4e6f-8a9b-0c1d2e3f4a5b';
    const t1 = session(p.workers, judge, n1, 1, { cwd: wt, uuid: u1, lines: [line('user', u1, 'Do the judge-tests work.'), line('assistant', u1, 'Looking.')] });
    const t2 = session(p.workers, judge, n1, 2, { cwd: wt, uuid: u2, lines: [line('user', u2, 'Replacement session.')] });
    const t3 = session(p.workers, judge, n2, 1, { cwd: wt, uuid: u3, lines: [line('user', u3, 'Second attempt.')] });
    // A Haiku call's dir (G441) sits under <workers> too, with the same engine layout.
    const haikuCfg = path.join(p.workers, 'haiku', 'call-1', 'config');
    put(path.join(haikuCfg, 'projects', slugOf('/x/cwd'), 'h.jsonl'), `${line('user', 'h', CANARY)}\n`);
    put(path.join(haikuCfg, '.claude.json'), CANARY);
    // V2 controls at the prompt files' level: a stray file, and a link named like a prompt file to a canary outside.
    const stray = put(path.join(p.workers, String(judge), String(n1), 'notes.md'), CANARY);
    const outside = put(path.join(root, 'outside.md'), CANARY);
    const link = path.join(p.workers, String(judge), String(n2), '2.prompt.md');
    fs.symlinkSync(outside, link);

    const cfg = { projects: new Map() } as unknown as FleetConfig;
    await captureEvidence({ paths: p, store, config: () => cfg }, card, undefined);

    const ev = path.join(p.tasks, String(judge), 'evidence');
    const slug = slugOf(wt);
    const want = [
      [t1, path.join('claude', String(n1), '1', slug, `${u1}.jsonl.gz`)],
      [t2, path.join('claude', String(n1), '2', slug, `${u2}.jsonl.gz`)],
      [t3, path.join('claude', String(n2), '1', slug, `${u3}.jsonl.gz`)],
      [path.join(p.workers, String(judge), String(n1), '1.prompt.md'), path.join('claude', String(n1), '1.prompt.md.gz')],
      [path.join(p.workers, String(judge), String(n1), '2.prompt.md'), path.join('claude', String(n1), '2.prompt.md.gz')],
      [path.join(p.workers, String(judge), String(n2), '1.prompt.md'), path.join('claude', String(n2), '1.prompt.md.gz')],
    ] as const;
    assert.deepEqual(walk(ev), [...want.map(([, rel]) => rel), 'manifest.json'].sort(), 'V1/V4: the transcripts, the prompt files and the manifest, nothing else');
    for (const [src, rel] of want) {
      assert.deepEqual(zlib.gunzipSync(fs.readFileSync(path.join(ev, rel))), fs.readFileSync(src), `V1/V4: ${rel} is its source`);
    }
    const items = (JSON.parse(fs.readFileSync(path.join(ev, 'manifest.json'), 'utf8')) as { items: Item[] }).items;
    for (const [src, rel] of want) {
      assert.deepEqual(items.find((i) => i.source === src), { source: src, path: rel, bytes: fs.statSync(src).size }, `V1/V4: ${rel}'s item`);
    }
    const captured = items.filter((i) => i.skipped !== true && i.path !== undefined);
    assert.deepEqual(captured.map((i) => i.source).sort(), want.map(([src]) => src).sort(), 'V1/V2/V4: exactly the transcripts and prompt files were captured');
    const skipped = items.filter((i) => i.skipped === true).map((i) => i.source).sort();
    assert.ok(skipped.every((src) => src === stray || src === link), `V4: no prompt file is a skip; only the controls may be: ${JSON.stringify(skipped)}`);
    assert.ok(skipped.includes(link), 'V2: the link is recorded, not followed');

    // V2: no canary in any evidence byte
    for (const f of walk(ev)) {
      const raw = fs.readFileSync(path.join(ev, f));
      const text = f.endsWith('.gz') ? zlib.gunzipSync(raw).toString('latin1') : raw.toString('latin1');
      assert.ok(!text.includes(CANARY), `V2: ${f} holds a byte of the config dir or prompt file`);
    }
    // V3
    assert.ok(!items.some((i) => i.source.includes(`${path.sep}haiku${path.sep}`)), 'V3: nothing of a Haiku call');
    assert.equal(fs.existsSync(path.join(p.tasks, 'haiku')), false);
    const rootEv = path.join(p.tasks, String(card), 'evidence');
    if (fs.existsSync(rootEv)) assert.ok(!walk(rootEv).some((f) => f.startsWith('claude')), 'the root container ran nothing');
    store.close();
  });
});
