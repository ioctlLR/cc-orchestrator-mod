// parcel_send, parcel_list, parcel_read (STEP-4-PLAN §3 F3 first half; DESIGN §3 Parcels, §9
// Issues, §12 policy.json parcel caps; G69). A parcel is work sent from one account to the other
// for human review: a note plus text, link, file and git items. The rules are pinned in the
// header of test/socket/parcels.test.ts. Import (parcel_import) is a separate file.
//
// All three are non-acting and act for the ATTACHMENT's account (under --dev the fleet uid
// attaches for a named account). send resolves the recipient per G69, writes the file/git bytes under
// <parcelsDir>/<id>/ (mode 0o600, the dir 0o700) and, in one transaction, stores the parcel and
// raises the recipient's arrival issue (standalone_key `parcel:<id>`, naming only the sender).
// list and read answer from the store alone: read gives the note and item metadata, never
// contents or paths.

import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { z } from 'zod';

import type { AccountName } from '../../domain.ts';
import type { FleetConfig } from '../../config/types.ts';
import type { Store } from '../../store/store.ts';
import type { NewParcelItem } from '../../store/parcels.ts';
import { CallError, type CallSpec } from '../protocol.ts';
import { attachmentAccount, badRequest, forbidden, guard, idSchema, notFound, strict } from './common.ts';

export interface ParcelGit {
  /** fleetd's git, as 2a's git(gitEnv(paths, { gitDir }), args, o); import only — send, list and read never run it. */
  run(gitDir: string, args: string[], o?: { input?: string; okCodes?: number[]; timeoutMs?: number }): Promise<{ stdout: string; code: number }>;
}

export interface ParcelDeps {
  store: Store;
  /** Read per call. */
  config: () => FleetConfig;
  /** Paths.parcels (<state>/parcels); may not exist yet. */
  parcelsDir: string;
  /** Paths.projects (bare clones at <projectsDir>/<key>); import only. */
  projectsDir: string;
  /** Import only. */
  git: ParcelGit;
}

// ---------------------------------------------------------------------------------------------
// Validation (all 400 bad_request)

const B64 = /^[A-Za-z0-9+/]*={0,2}$/;

/** Canonical standard base64: the right alphabet, a multiple of 4, and it round-trips. */
function isCanonicalBase64(s: string): boolean {
  if (s.length % 4 !== 0 || !B64.test(s)) return false;
  return Buffer.from(s, 'base64').toString('base64') === s;
}

/** A plain basename: not empty, at most 255 UTF-8 bytes, no '/', no NUL, no newline, not '.', '..' or '.git' (any case). */
export function isPlainName(n: string): boolean {
  if (n === '' || Buffer.byteLength(n, 'utf8') > 255 || n.includes('/') || n.includes('\0') || n.includes('\n')) return false;
  if (n === '.' || n === '..' || n.toLowerCase() === '.git') return false;
  return true;
}

/** An absolute http(s) URL (stored, never fetched). */
function isHttpUrl(s: string): boolean {
  try {
    const u = new URL(s);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

const itemSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('text'), text: z.string().min(1) }),
  z.strictObject({ kind: z.literal('link'), url: z.string().refine(isHttpUrl, 'an absolute http(s) URL') }),
  z.strictObject({ kind: z.literal('file'), name: z.string().refine(isPlainName, 'a plain basename'), base64: z.string().refine(isCanonicalBase64, 'canonical standard base64') }),
  z.strictObject({ kind: z.literal('git'), name: z.string().refine(isPlainName, 'a plain basename'), bundle_base64: z.string().refine(isCanonicalBase64, 'canonical standard base64') }),
]);

export interface ParcelSendReq { to?: string; note: string; items?: z.infer<typeof itemSchema>[] }
export interface ParcelSendRes { parcel: number }

const sendSchema = strict({
  to: z.string().optional(),
  note: z.string().min(1),
  items: z.array(itemSchema).optional(),
});

// ---------------------------------------------------------------------------------------------
// Recipient (G69)

/**
 * `to` matches an account's key or one of its names, case-insensitively. With two accounts the
 * recipient is the other one whatever `to` says, unless `to` names the sender; with more accounts
 * `to` is required and must name another account.
 */
/** The account whose key or one of whose names is `name`, case-insensitively. */
export function matchAccount(cfg: FleetConfig, name: string): AccountName | undefined {
  const lower = name.toLowerCase();
  for (const [key, a] of cfg.accounts) {
    if (key.toLowerCase() === lower || a.names.some((n) => n.toLowerCase() === lower)) return key;
  }
  return undefined;
}

function resolveRecipient(cfg: FleetConfig, sender: AccountName, to: string | undefined): AccountName {
  const keys = [...cfg.accounts.keys()];
  const match = (name: string) => matchAccount(cfg, name);
  if (keys.length === 2) {
    if (to !== undefined && match(to) === sender) throw badRequest(`a parcel cannot be sent to its sender (${sender})`);
    return keys.find((k) => k !== sender)!;
  }
  if (to === undefined) throw badRequest('`to` is required: this fleet has more than two accounts');
  const m = match(to);
  if (m === undefined) throw badRequest(`unknown recipient ${to}`);
  if (m === sender) throw badRequest(`a parcel cannot be sent to its sender (${sender})`);
  return m;
}

// ---------------------------------------------------------------------------------------------
// parcel_send

function parcelSend(deps: ParcelDeps): CallSpec<ParcelSendReq, ParcelSendRes> {
  return {
    name: 'parcel_send',
    acting: false,
    schema: sendSchema,
    handler: (req, ctx) => guard(() => {
      const sender = attachmentAccount(ctx);
      const items = req.items ?? [];

      // Item names are unique within the parcel (across file AND git items); at most one git item.
      const seen = new Set<string>();
      let gitItems = 0;
      for (const it of items) {
        if (it.kind === 'git') gitItems++;
        if (it.kind === 'file' || it.kind === 'git') {
          if (seen.has(it.name)) throw badRequest(`duplicate item name ${it.name}`);
          seen.add(it.name);
        }
      }
      if (gitItems > 1) throw badRequest('a parcel holds at most one git item');

      const recipient = resolveRecipient(deps.config(), sender, req.to);

      // Caps (policy.parcel_caps, read per call) on DECODED bytes; text and links are not counted.
      const caps = deps.config().policy.parcel_caps;
      if (items.length > caps.items) throw new CallError('too_large', `a parcel holds at most ${caps.items} items`);
      const bytes = items.map((it) => (it.kind === 'file' ? Buffer.from(it.base64, 'base64') : it.kind === 'git' ? Buffer.from(it.bundle_base64, 'base64') : null));
      let total = 0;
      for (const [i, it] of items.entries()) {
        if (it.kind !== 'file' && it.kind !== 'git') continue;
        const n = bytes[i]!.length;
        if (n > caps.file_bytes) throw new CallError('too_large', `a parcel item is at most ${caps.file_bytes} bytes`);
        total += n;
      }
      if (total > caps.total_bytes) throw new CallError('too_large', `a parcel's files are at most ${caps.total_bytes} bytes`);

      const id = writeParcel(deps, sender, recipient, req.note, items.map((it, i) =>
        it.kind === 'text' ? { kind: 'text', value: it.text }
          : it.kind === 'link' ? { kind: 'link', value: it.url }
            : { kind: it.kind, name: it.name, data: bytes[i]! }));
      return { parcel: id };
    }),
  };
}

export type ParcelContent = { kind: 'text'; value: string } | { kind: 'link'; value: string }
  | { kind: 'file'; name: string; data: Buffer } | { kind: 'git'; name: string; data: Buffer };

/**
 * Stores a checked parcel: its file and git bytes under <parcelsDir>/<id>/, and in one transaction the parcel and the
 * recipient's arrival issue. Callers have checked names, caps and the recipient; sender may equal recipient (an upload, §10).
 */
export function writeParcel(deps: Pick<ParcelDeps, 'store' | 'parcelsDir'>, sender: AccountName, recipient: AccountName, note: string, items: ParcelContent[]): number {
  // The id a rolled-back rowid leaves for the next insert: clear a stale <id>/ first.
  const id = deps.store.parcels.nextId();
  const dir = join(deps.parcelsDir, String(id));
  const rows: NewParcelItem[] = items.map((it) =>
    it.kind === 'text' || it.kind === 'link' ? { kind: it.kind, value: it.value }
      : { kind: it.kind, value: it.name, path: `${id}/${it.name}`, bytes: it.data.length });
  try {
    // A failure anywhere from here (ENOSPC, ENAMETOOLONG, the insert) leaves nothing under parcelsDir.
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    for (const it of items) if (it.kind !== 'text' && it.kind !== 'link') writeFileSync(join(dir, it.name), it.data, { mode: 0o600 });
    deps.store.tx(() => {
      const pid = deps.store.parcels.create({ sender, recipient, note, items: rows });
      if (pid !== id) throw new Error(`parcel id moved: expected ${id}, got ${pid}`);
      // The arrival issue names only the sender: none of the note, text, URLs or item names.
      deps.store.issues.raise({
        account: recipient, kind: 'parcel', standalone_key: `parcel:${pid}`,
        ...(sender === recipient
          ? { title: 'Your upload arrived', text: 'A file you uploaded through the web app is now a parcel in your inbox.' }
          : { title: `Parcel from ${sender}`, text: `A parcel arrived from ${sender}.` }),
      });
    });
  } catch (e) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch { /* the original error is the one answered (and logged) */ }
    throw e;
  }
  return id;
}

// ---------------------------------------------------------------------------------------------
// parcel_list

export interface ParcelListReq { box: 'in' | 'out' }
export interface ParcelListEntry { id: number; from: AccountName; to: AccountName; note_preview: string; items: number; at: number; imported: boolean }
export interface ParcelListRes { parcels: ParcelListEntry[] }

// box defaults to 'in' (2026-11-15): the connector's tool documents that default and passes the arguments as given.
const listSchema = strict({ box: z.enum(['in', 'out']).default('in') });

/** The note's first line, whole when ≤ 80 chars, else its first 80 chars + '…'. */
function notePreview(note: string): string {
  const first = note.split('\n')[0] ?? '';
  return first.length <= 80 ? first : first.slice(0, 80) + '…';
}

function parcelList(deps: ParcelDeps): CallSpec<ParcelListReq, ParcelListRes> {
  return {
    name: 'parcel_list',
    acting: false,
    schema: listSchema,
    handler: (req, ctx) => guard(() => {
      const me = attachmentAccount(ctx);
      const rs = req.box === 'in' ? deps.store.parcels.inbox(me) : deps.store.parcels.outbox(me);
      return {
        parcels: rs.map((r) => ({
          id: r.id, from: r.sender, to: r.recipient, note_preview: notePreview(r.note),
          items: r.item_count, at: r.created_at, imported: r.imported_at !== null,
        })),
      };
    }),
  };
}

// ---------------------------------------------------------------------------------------------
// parcel_read

export interface ParcelReadReq { parcel: number }
export interface ParcelReadRes {
  id: number; from: AccountName; to: AccountName; at: number; note: string;
  items: ({ kind: 'text'; text: string } | { kind: 'link'; url: string } | { kind: 'file'; name: string; bytes: number } | { kind: 'git'; name: string; bytes: number })[];
}

const readSchema = strict({ parcel: idSchema });

function parcelRead(deps: ParcelDeps): CallSpec<ParcelReadReq, ParcelReadRes> {
  return {
    name: 'parcel_read',
    acting: false,
    schema: readSchema,
    handler: (req, ctx) => guard(() => {
      const me = attachmentAccount(ctx);
      const p = deps.store.parcels.get(req.parcel);
      if (!p) throw notFound(`parcel ${req.parcel}`);
      if (p.sender !== me && p.recipient !== me) throw forbidden(`parcel ${req.parcel} belongs to another account`);
      // Metadata only: no contents, no path (contents reach a project through import).
      return {
        id: p.id, from: p.sender, to: p.recipient, at: p.created_at, note: p.note,
        items: p.items.map((i) =>
          i.kind === 'text' ? { kind: 'text' as const, text: i.value! }
            : i.kind === 'link' ? { kind: 'link' as const, url: i.value! }
              : { kind: i.kind, name: i.value!, bytes: i.bytes! }),
      };
    }),
  };
}

// ---------------------------------------------------------------------------------------------

/** The three parcel calls (send, list, read); main.ts adds them to the call table. */
export function parcelCalls(deps: ParcelDeps): CallSpec<any, any>[] {
  return [parcelSend(deps), parcelList(deps), parcelRead(deps)];
}
