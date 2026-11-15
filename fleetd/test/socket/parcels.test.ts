// Sub-item F3 (send, list, read): parcels on fleetd (STEP-4-PLAN §3 F3, §2.2, G69; DESIGN §3
// Parcels, §9 Issues, §12 policy.json parcel caps). Import is test/socket/parcel-import.test.ts.
// Harness: handler-fakes.ts startHandlerServer (owner = OWNER_UID, engineer, names Andrew/Andy;
// second = SECOND_UID, names Sam), a real in-memory Store, the FakeClock at T0.
//
// Seams (src/socket/handlers/parcels.ts; an `impl` job writes it from this header):
//   export interface ParcelGit {        // fleetd's git, as 2a's git(gitEnv(paths, { gitDir }), args, o)
//     run(gitDir: string, args: string[], o?: { input?: string; okCodes?: number[]; timeoutMs?: number }): Promise<{ stdout: string; code: number }>;
//   }
//   export interface ParcelDeps {
//     store: Store; config: () => FleetConfig;   // config read per call
//     parcelsDir: string;                        // Paths.parcels (<state>/parcels); may not exist yet
//     projectsDir: string;                       // Paths.projects (bare clones at <projectsDir>/<key>); import only
//     git: ParcelGit;                            // import only: send, list and read never run git
//   }
//   export function parcelCalls(deps: ParcelDeps): CallSpec<any, any>[]   // parcel_send, parcel_list, parcel_read
//   All are acting: false and act for the ATTACHMENT's account (an account's uid attaches
//   for its own account). Not in handlers/index.ts buildCalls (handlers.test.ts pins its ten); main.ts
//   adds them. The four parcel names leave LATER_CALLS in protocol.ts (the server refuses a call
//   table repeating one), and protocol.test.ts's `listed` loses them: an orchestrator edit.
//   Errors via common.ts (CallError; guard/mapError). No raw SQL in the handler: add ParcelRepo
//   methods (e.g. inbox(account), outbox(account)) as needed.
//
// Pinned (DESIGN is silent; the plain reading):
// - send { to?, note, items? } → { parcel: id }. note: string, min 1. items (absent = []) of
//   { kind:'text', text (min 1) } | { kind:'link', url: absolute http(s) URL, stored, never fetched }
//   | { kind:'file', name, base64 } | { kind:'git', name, bundle_base64 }; strict objects (an unknown
//   key → 400). base64 must be canonical standard base64, else 400. A name is a plain basename: not
//   empty, at most 255 UTF-8 bytes, no '/', no NUL, no newline (tabs, spaces and a leading '-' are fine), not '.', '..'
//   or '.git' (any case); names unique within the parcel across file AND git items; at most one git item per parcel (import makes ONE branch from it).
//   Each → 400.
// - Recipient (G69): `to` matches an account's key or one of its `names`, case-insensitively. With
//   two accounts the recipient is the other one whatever `to` says, unless `to` names the sender
//   (400). With more accounts `to` is required and must name another account, else 400.
// - Caps (policy.parcel_caps, read per call) → 413 too_large: more items than `items`; a file or
//   git item whose DECODED size exceeds `file_bytes`; decoded file + git bytes over `total_bytes`
//   (text and links are not counted). Exactly at a cap passes.
// - Storage: parcel_items rows in send order: text value=text; link value=url; file and git
//   value=name, bytes=decoded size, path relative to parcelsDir and starting '<id>/', the bytes
//   there exactly, not world-accessible (mode & 0o007 = 0). Atomic: any refusal or failure (e.g.
//   parcelsDir unwritable → 500) leaves no parcel row, no issue and nothing under parcelsDir. A
//   stale <parcelsDir>/<id>/ left by a crash (a rolled-back rowid is reused) holds, after a send
//   that gets that id, only that send's files.
// - Arrival (G69): in the same transaction, store.issues.raise({ account: recipient, kind:
//   'parcel', standalone_key: 'parcel:<id>', title, text }); title and text name the sender (its
//   account key or one of its names) and hold none of the note, text, URLs or item names.
// - list { box?: 'in' | 'out' } (default 'in', 2026-11-15: the connector's documented default) → { parcels: [{ id, from, to, note_preview, items, at,
//   imported }] }: in = recipient is me, out = sender is me; by id ascending; items = the item
//   count; at = created_at; imported = imported_at !== null; note_preview = the note's first line,
//   whole when ≤ 80 chars, else its first 80 chars + '…'.
// - read { parcel } → { id, from, to, at, note, items }: the sender or the recipient only, else 403
//   forbidden_peer; unknown → 404. items in send order: { kind:'text', text } | { kind:'link', url }
//   | { kind:'file', name, bytes } | { kind:'git', name, bytes }: no contents, no path (contents
//   reach a project through import).

import { describe, it, before, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync, existsSync, type Dirent } from 'node:fs';
import { join, relative } from 'node:path';

import type { CallSpec, PeerCred } from '../../src/socket/protocol.ts';
import { basicJson } from '../helpers/config-tree.ts';
import { OWNER_UID, PEERS, SECOND_UID, type Reply } from '../helpers/socket-client.ts';
import { T0 } from '../helpers/store.ts';
import { tmpDir } from '../helpers/tmp.ts';
import { closeAllHandlerServers, startHandlerServer, type HandlerHarness } from './handler-fakes.ts';

afterEach(closeAllHandlerServers);

type ParcelCalls = (deps: Record<string, unknown>) => CallSpec<any, any>[];
let parcelCalls: ParcelCalls;
before(async () => {
  const mod = (await import('../../src/socket/handlers/parcels.ts')) as Record<string, unknown>;
  assert.equal(typeof mod.parcelCalls, 'function', 'parcels.ts exports parcelCalls');
  parcelCalls = mod.parcelCalls as ParcelCalls;
});

const b64 = (s: string | Buffer): string => Buffer.from(s).toString('base64');
const KIT_UID = 1002;
const KIT: PeerCred = { pid: 5005, uid: KIT_UID, gid: KIT_UID };
const CAPS = { total_bytes: 250, file_bytes: 100, items: 3 };

interface Env {
  h: HandlerHarness; parcelsDir: string; gitCalls: unknown[]; owner: string; second: string;
  send(body: Record<string, unknown>, as?: 'owner' | 'second'): Promise<Reply>;
  as(who: 'owner' | 'second', name: string, body: Record<string, unknown>): Promise<Reply>;
}

async function setup(o: { caps?: typeof CAPS; kit?: boolean } = {}): Promise<Env> {
  const dir = tmpDir('fleetd-parcels-');
  const parcelsDir = join(dir, 'parcels');
  const gitCalls: unknown[] = [];
  const git = { run: async (...a: unknown[]) => { gitCalls.push(a); throw new Error('send/list/read run no git'); } };
  const overlay: Record<string, any> = {};
  if (o.caps) overlay.policy = { parcel_caps: o.caps };
  if (o.kit) overlay.accounts = { kit: { ...basicJson('accounts/second.json'), names: ['Kit'], unix_user: 'kit' } };
  const h = await startHandlerServer({
    calls: (d) => parcelCalls({ store: d.store, config: d.config, parcelsDir, projectsDir: join(dir, 'projects'), git }),
    overlay, users: { afward: OWNER_UID, sam: SECOND_UID, kit: KIT_UID },
  });
  const owner = await h.attach();
  const second = await h.attach({ account: 'second' }, PEERS.second);
  const as = (who: 'owner' | 'second', name: string, body: Record<string, unknown>) =>
    h.callAs(who === 'owner' ? owner : second, name, body, who === 'owner' ? PEERS.owner : PEERS.second);
  return { h, parcelsDir, gitCalls, owner, second, as, send: (body, who = 'owner') => as(who, 'parcel_send', body) };
}

function ok(r: Reply): any {
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json?.ok, true, r.text);
  return r.json.data;
}

function refused(r: Reply, status: number, code: string, what = ''): void {
  assert.equal(r.status, status, `${what}: ${r.text}`);
  assert.equal(r.json?.error?.code, code, `${what}: ${r.text}`);
}

function assertNothingStored(e: Env): void {
  assert.equal(Number((e.h.store.db.prepare('SELECT COUNT(*) AS n FROM parcels').get() as { n: number }).n), 0, 'no parcel row');
  assert.equal(Number((e.h.store.db.prepare('SELECT COUNT(*) AS n FROM parcel_items').get() as { n: number }).n), 0, 'no item row');
  assert.deepEqual(e.h.store.issues.open().filter((i) => i.kind === 'parcel'), [], 'no arrival issue');
  if (existsSync(e.parcelsDir) && statSync(e.parcelsDir).isDirectory()) assert.deepEqual(readdirSync(e.parcelsDir), [], 'nothing on disk');
}

const FULL = [
  { kind: 'text', text: 'SECRET-TEXT pick three' },
  { kind: 'link', url: 'https://claude.ai/share/SECRET-LINK' },
  { kind: 'file', name: 'secret-file.png', base64: b64(Buffer.from([0, 1, 2, 255, 254])) },
  { kind: 'git', name: 'secret-repo', bundle_base64: b64('# v2 git bundle\nnot really\n') },
];

describe('parcel_send', () => {
  it('registers parcel_send, parcel_list and parcel_read, none acting', async () => {
    const e = await setup();
    const specs = parcelCalls({ store: e.h.store, config: () => e.h.cfg, parcelsDir: e.parcelsDir, projectsDir: '/x', git: {} });
    assert.deepEqual(specs.map((s) => s.name).sort(), ['parcel_list', 'parcel_read', 'parcel_send']);
    for (const s of specs) assert.equal(s.acting, false, s.name);
  });

  it('stores text, link, file and git items for the other account, files on disk', async () => {
    const e = await setup();
    e.h.clock.advance(5000);
    const { parcel } = ok(await e.send({ note: 'SECRET-NOTE have a look', items: FULL }));
    assert.ok(Number.isInteger(parcel) && parcel > 0);
    const p = e.h.store.parcels.get(parcel)!;
    assert.deepEqual([p.sender, p.recipient, p.note, p.created_at, p.imported_at], ['owner', 'second', 'SECRET-NOTE have a look', T0 + 5000, null]);
    assert.deepEqual(p.items.map((i) => [i.kind, i.value, i.bytes]), [
      ['text', 'SECRET-TEXT pick three', null], ['link', 'https://claude.ai/share/SECRET-LINK', null],
      ['file', 'secret-file.png', 5], ['git', 'secret-repo', 27],
    ]);
    for (const [i, want] of [[p.items[2]!, Buffer.from([0, 1, 2, 255, 254])], [p.items[3]!, Buffer.from('# v2 git bundle\nnot really\n')]] as const) {
      assert.ok(i.path?.startsWith(`${parcel}/`), `path ${i.path} under <id>/`);
      const file = join(e.parcelsDir, i.path!);
      assert.deepEqual(readFileSync(file), want);
      assert.equal(statSync(file).mode & 0o007, 0, 'not world-accessible');
    }
    assert.equal(e.gitCalls.length, 0, 'send runs no git');
  });

  it('accepts names with a tab, a space or a leading dash', async () => {
    const e = await setup();
    const names = ['tab\there.txt', 'with space.md', '-rf'];
    const { parcel } = ok(await e.send({ note: 'n', items: names.map((name) => ({ kind: 'file', name, base64: b64(name) })) }));
    assert.deepEqual(e.h.store.parcels.get(parcel)!.items.map((i) => i.value), names);
  });

  it('a note-only parcel is allowed, with items [] or absent', async () => {
    const e = await setup();
    for (const body of [{ note: 'just a note', items: [] }, { note: 'just a note' }]) {
      const { parcel } = ok(await e.send(body));
      assert.deepEqual(e.h.store.parcels.get(parcel)!.items, []);
    }
  });

  it('two accounts: the recipient is the other one, unless `to` names the sender (G69)', async () => {
    const e = await setup();
    for (const to of [undefined, 'Sam', 'sam', 'second', 'SECOND', 'the other user']) {
      const { parcel } = ok(await e.send({ to, note: 'n' }));
      assert.equal(e.h.store.parcels.get(parcel)!.recipient, 'second', `to ${to}`);
    }
    for (const to of ['Andrew', 'andy', 'owner']) refused(await e.send({ to, note: 'n' }), 400, 'bad_request', `to ${to}`);
    const back = ok(await e.send({ note: 'n' }, 'second'));
    assert.deepEqual([e.h.store.parcels.get(back.parcel)!.sender, e.h.store.parcels.get(back.parcel)!.recipient], ['second', 'owner']);
    // Her own chat, attached for her, sends as her.
    const chat = await e.h.attach({ account: 'second' }, PEERS.second);
    const fromChat = ok(await e.h.callAs(chat, 'parcel_send', { note: 'from my phone' }, PEERS.second));
    assert.deepEqual([e.h.store.parcels.get(fromChat.parcel)!.sender, e.h.store.parcels.get(fromChat.parcel)!.recipient], ['second', 'owner']);
  });

  it('three accounts: `to` is required and must name another account', async () => {
    const e = await setup({ kit: true });
    refused(await e.send({ note: 'n' }), 400, 'bad_request', 'no to');
    refused(await e.send({ to: 'nobody', note: 'n' }), 400, 'bad_request', 'unknown to');
    refused(await e.send({ to: 'Andrew', note: 'n' }), 400, 'bad_request', 'self');
    const { parcel } = ok(await e.send({ to: 'kit', note: 'n' }));
    assert.equal(e.h.store.parcels.get(parcel)!.recipient, 'kit');
    assert.equal(e.h.store.parcels.get(ok(await e.send({ to: 'Sam', note: 'n' })).parcel)!.recipient, 'second');
  });

  it('refuses a bad body with 400 and stores nothing', async () => {
    const e = await setup();
    const file = (name: string, base64 = b64('x')) => ({ kind: 'file', name, base64 });
    const bad: [string, Record<string, unknown>][] = [
      ['no note', { items: [] }], ['empty note', { note: '' }], ['unknown key', { note: 'n', extra: 1 }],
      ['unknown kind', { note: 'n', items: [{ kind: 'video', url: 'https://x.test/' }] }],
      ['item key', { note: 'n', items: [{ kind: 'text', text: 't', base64: b64('x') }] }],
      ['empty text', { note: 'n', items: [{ kind: 'text', text: '' }] }],
      ['not a url', { note: 'n', items: [{ kind: 'link', url: 'see the doc' }] }],
      ['file url', { note: 'n', items: [{ kind: 'link', url: 'file:///etc/passwd' }] }],
      ...(['a/b', '..', '.', '.git', '.GIT', '', 'a\u0000b', 'a\nb'].map((n) => [`name ${JSON.stringify(n)}`, { note: 'n', items: [file(n)] }] as [string, Record<string, unknown>])),
      ['duplicate names', { note: 'n', items: [file('a.txt'), file('a.txt')] }],
      ['bad base64', { note: 'n', items: [file('a.txt', 'not base64!')] }],
      ['file and git share a name', { note: 'n', items: [file('poc'), { kind: 'git', name: 'poc', bundle_base64: b64('y') }] }],
      ['two git items', { note: 'n', items: [{ kind: 'git', name: 'a', bundle_base64: b64('x') }, { kind: 'git', name: 'b', bundle_base64: b64('y') }] }],
    ];
    for (const [what, body] of bad) refused(await e.send(body), 400, 'bad_request', what);
    assertNothingStored(e);
  });

  it('enforces policy.json parcel caps on decoded bytes (413), exactly-at-cap passes', async () => {
    const e = await setup({ caps: CAPS });
    const f = (name: string, n: number) => ({ kind: 'file', name, base64: b64(Buffer.alloc(n, 7)) });
    const t = (s: string) => ({ kind: 'text', text: s });
    refused(await e.send({ note: 'n', items: [t('1'), t('2'), t('3'), t('4')] }), 413, 'too_large', 'items');
    refused(await e.send({ note: 'n', items: [f('a', 101)] }), 413, 'too_large', 'file_bytes');
    refused(await e.send({ note: 'n', items: [{ kind: 'git', name: 'r', bundle_base64: b64(Buffer.alloc(101)) }] }), 413, 'too_large', 'git');
    refused(await e.send({ note: 'n', items: [f('a', 100), f('b', 100), f('c', 51)] }), 413, 'too_large', 'total_bytes');
    assertNothingStored(e);
    ok(await e.send({ note: 'n', items: [f('a', 100), f('b', 100), f('c', 50)] }));
    ok(await e.send({ note: 'n', items: [t('1'), t('2'), t('3')] }));
  });

  it("a stale <id>/ dir left by a crash does not leak into the parcel that reuses the id", async () => {
    const e = await setup();
    const next = Number((e.h.store.db.prepare('SELECT COALESCE(MAX(id), 0) + 1 AS n FROM parcels').get() as { n: number }).n);
    mkdirSync(join(e.parcelsDir, String(next), 'deep'), { recursive: true });
    writeFileSync(join(e.parcelsDir, String(next), 'stale.txt'), 'from a crashed send');
    writeFileSync(join(e.parcelsDir, String(next), 'deep', 'x'), 'x');
    const { parcel } = ok(await e.send({ note: 'n', items: [FULL[2]!, FULL[3]!] }));
    assert.equal(parcel, next);
    const own = e.h.store.parcels.get(parcel)!.items.map((i) => i.path!).sort();
    const onDisk = (readdirSync(join(e.parcelsDir, String(parcel)), { recursive: true, withFileTypes: true }) as Dirent[])
      .filter((d) => d.isFile()).map((d) => relative(e.parcelsDir, join(d.parentPath, d.name))).sort();
    assert.deepEqual(onDisk, own);
  });

  it('a storage failure is a 500 that leaves no row and no issue', async () => {
    const e = await setup();
    writeFileSync(e.parcelsDir, 'a file where the parcels dir should be');
    refused(await e.send({ note: 'n', items: [FULL[2]!] }), 500, 'internal');
    assert.equal(Number((e.h.store.db.prepare('SELECT COUNT(*) AS n FROM parcels').get() as { n: number }).n), 0);
    assert.deepEqual(e.h.store.issues.open(), []);
  });

  it('a name over 255 UTF-8 bytes is a 400 before any write; 255 bytes passes', async () => {
    const e = await setup();
    for (const name of ['n'.repeat(256), '\u00e9'.repeat(128)]) {
      refused(await e.send({ note: 'n', items: [FULL[2]!, { kind: 'file', name, base64: b64('x') }] }), 400, 'bad_request', `${name.length} chars`);
    }
    assertNothingStored(e);
    ok(await e.send({ note: 'n', items: [{ kind: 'file', name: `${'\u00e9'.repeat(127)}n`, base64: b64('x') }] }));
  });

  it('a failure after the files are written (the arrival issue) is a 500 that leaves no row and nothing on disk', async () => {
    const e = await setup();
    e.h.store.issues.raise = () => { throw new Error('raise failed'); };
    refused(await e.send({ note: 'n', items: [FULL[2]!, FULL[3]!] }), 500, 'internal');
    assertNothingStored(e);
  });

  it("raises one arrival issue per parcel for the recipient, naming only the sender", async () => {
    const e = await setup();
    const a = ok(await e.send({ note: 'SECRET-NOTE', items: FULL })).parcel;
    const b = ok(await e.send({ note: 'another' })).parcel;
    assert.deepEqual(e.h.store.issues.open('owner'), [], 'the sender gets no issue');
    const issues = e.h.store.issues.open('second');
    assert.deepEqual(issues.map((i) => [i.kind, i.standalone_key]), [['parcel', `parcel:${a}`], ['parcel', `parcel:${b}`]]);
    const said = [issues[0]!.title, ...e.h.store.issues.events(issues[0]!.id).map((ev) => ev.text)].join('\n');
    assert.match(said, /owner|Andrew|Andy/, 'names the sender');
    for (const secret of ['SECRET', 'pick three', 'claude.ai', 'secret-file', 'secret-repo']) assert.ok(!said.includes(secret), `issue holds ${secret}`);
  });
});

describe('parcel_list', () => {
  it('lists in and out boxes per account, by id, with previews and the imported flag', async () => {
    const e = await setup();
    const long = 'L'.repeat(100);
    const a = ok(await e.send({ note: 'first line\nsecond line', items: FULL })).parcel;
    e.h.clock.advance(1000);
    const b = ok(await e.send({ note: long })).parcel;
    const c = ok(await e.send({ note: 'back to you' }, 'second')).parcel;
    e.h.store.parcels.markImported(a);
    const inbox = ok(await e.as('second', 'parcel_list', { box: 'in' })).parcels;
    assert.deepEqual(inbox, [
      { id: a, from: 'owner', to: 'second', note_preview: 'first line', items: 4, at: T0, imported: true },
      { id: b, from: 'owner', to: 'second', note_preview: `${'L'.repeat(80)}…`, items: 0, at: T0 + 1000, imported: false },
    ]);
    assert.deepEqual(ok(await e.as('owner', 'parcel_list', { box: 'out' })).parcels.map((p: { id: number }) => p.id), [a, b]);
    assert.deepEqual(ok(await e.as('owner', 'parcel_list', { box: 'in' })).parcels.map((p: { id: number }) => p.id), [c]);
    assert.deepEqual(ok(await e.as('second', 'parcel_list', { box: 'out' })).parcels.map((p: { id: number }) => p.id), [c]);
    assert.deepEqual(ok(await e.as('owner', 'parcel_list', {})).parcels.map((p: { id: number }) => p.id), [c], 'no box is the inbox');
    for (const body of [{ box: 'all' }, { box: 'in', extra: 1 }]) refused(await e.as('owner', 'parcel_list', body), 400, 'bad_request', JSON.stringify(body));
  });
});

describe('parcel_read', () => {
  it('gives the sender and the recipient the note and item metadata, never contents or paths', async () => {
    const e = await setup();
    e.h.clock.advance(42);
    const id = ok(await e.send({ note: 'SECRET-NOTE', items: FULL })).parcel;
    const want = {
      id, from: 'owner', to: 'second', at: T0 + 42, note: 'SECRET-NOTE',
      items: [
        { kind: 'text', text: 'SECRET-TEXT pick three' }, { kind: 'link', url: 'https://claude.ai/share/SECRET-LINK' },
        { kind: 'file', name: 'secret-file.png', bytes: 5 }, { kind: 'git', name: 'secret-repo', bytes: 27 },
      ],
    };
    for (const who of ['second', 'owner'] as const) {
      const r = await e.as(who, 'parcel_read', { parcel: id });
      assert.deepEqual(ok(r), want, who);
      for (const leak of [FULL[2]!.base64 as string, FULL[3]!.bundle_base64 as string, e.parcelsDir, '"path"']) assert.ok(!r.text.includes(leak), `${who}: ${leak}`);
    }
    assert.equal(e.h.store.parcels.get(id)!.imported_at, null, 'reading imports nothing');
    refused(await e.as('second', 'parcel_read', { parcel: id + 100 }), 404, 'not_found');
    for (const parcel of [0, -1, '1', 1.5]) refused(await e.as('second', 'parcel_read', { parcel }), 400, 'bad_request', String(parcel));
  });

  it("refuses a third account's chat (403 forbidden_peer)", async () => {
    const e = await setup({ kit: true });
    const id = ok(await e.send({ to: 'Sam', note: 'n' })).parcel;
    const kit = await e.h.attach({ account: 'kit' }, KIT);
    refused(await e.h.callAs(kit, 'parcel_read', { parcel: id }, KIT), 403, 'forbidden_peer');
    assert.deepEqual(ok(await e.h.callAs(kit, 'parcel_list', { box: 'in' }, KIT)).parcels, []);
  });
});
