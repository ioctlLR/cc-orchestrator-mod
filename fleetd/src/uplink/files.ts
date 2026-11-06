// Uploads and downloads through R2 (STEP-5-PLAN item 10; DESIGN §10 fleet_upload_link and fleet_download_link). The
// Worker holds the bytes in R2 and mints the signed one-time links; fleetd decides who may have what. File bytes never
// ride the uplink (its frames are capped at 1 MiB, its calls at 25 s): fleetd moves them over HTTPS to the Worker's
// /files/* routes with the uplink key.
//
// - upload_link { to? } (connector): the recipient an upload's parcel goes to, by account key or name; omitted, the
//   asker. Self is allowed here, unlike parcel_send (owner, 2026-11-06).
// - download_link { key, parcel + name | task + artifact } (connector): checks the asker may read the file (a parcel's
//   sender or recipient; a task's pipeline account or the engineer, through result.ts's artifact checks), then PUTs it
//   to <worker>/files/<key> in the background, answering within DOWNLOAD_WAIT_MS whether or not the PUT is done.
// - upload_done {} (web): the Worker's nudge after an upload; fleetd pulls every waiting upload. A pull also runs on
//   each uplink connect, so an upload made while fleetd was down waits in R2 for it (owner: kept 7 days).
// An upload becomes a parcel from its uploader to the link's recipient, then is deleted from R2 (DESIGN §9).

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';

import type { FleetConfig } from '../config/types.ts';
import type { AccountName } from '../domain.ts';
import type { Store } from '../store/store.ts';
import { CallError, type CallSpec } from '../socket/protocol.ts';
import { attachmentAccount, assertPipelineOrEngineer, badRequest, forbidden, guard, idSchema, notFound, strict, taskAndPipeline } from '../socket/handlers/common.ts';
import { isPlainName, matchAccount, writeParcel } from '../socket/handlers/parcels.ts';
import { readArtifactBytes } from '../socket/handlers/result.ts';
import { log } from '../util/log.ts';
import { accountOf } from './dispatch.ts';

/** The most one upload or download carries (owner, 2026-11-06; the free plan's request-body limit). Uploads use this, not policy.parcel_caps. */
export const FILE_MAX_BYTES = 100_000_000;   // Cloudflare's free-plan body limit is 100 MB, not MiB
/** How long download_link waits for its PUT before answering anyway (the Worker's call times out at 25 s). */
export const DOWNLOAD_WAIT_MS = 15_000;

export interface FilesDeps {
  store: Store;
  config: () => FleetConfig;
  paths: { tasks: string; parcels: string };
  /** The Worker's base URL (worker.json) and the uplink key. */
  base: string;
  key: string;
  fetch?: typeof fetch;
}

const KEY = /^(up|dl)\/[0-9a-f-]{36}$/;

function worker(d: FilesDeps, path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set('Authorization', `Bearer ${d.key}`);
  return (d.fetch ?? fetch)(`${d.base.replace(/\/+$/, '')}/files${path}`, { ...init, headers });
}

function uploadLink(d: FilesDeps): CallSpec<{ to?: string }, { to: AccountName }> {
  return {
    name: 'upload_link', acting: false, schema: strict({ to: z.string().min(1).max(200).optional() }),
    handler: (req, ctx) => guard(() => {
      const me = attachmentAccount(ctx);
      if (req.to === undefined) return { to: me };
      const to = matchAccount(d.config(), req.to);
      if (to === undefined) throw badRequest(`unknown recipient ${req.to}`);
      return { to };
    }),
  };
}

const dlSchema = strict({
  key: z.string().regex(/^dl\/[0-9a-f-]{36}$/),
  parcel: idSchema.optional(), name: z.string().min(1).max(255).optional(),
  task: idSchema.optional(), artifact: z.string().min(1).max(4096).optional(),
});
type DlReq = z.infer<typeof dlSchema>;

/** The file's name and bytes, if the asker may read it. */
function downloadBytes(d: FilesDeps, me: AccountName, req: DlReq): { name: string; data: Buffer } {
  if (req.parcel !== undefined && req.name !== undefined && req.task === undefined && req.artifact === undefined) {
    const p = d.store.parcels.get(req.parcel);
    if (!p) throw notFound(`parcel ${req.parcel}`);
    if (p.sender !== me && p.recipient !== me) throw forbidden(`parcel ${req.parcel} belongs to another account`);
    const item = p.items.find((i) => (i.kind === 'file' || i.kind === 'git') && i.value === req.name);
    if (!item?.path) throw notFound('parcel item');
    if ((item.bytes ?? 0) > FILE_MAX_BYTES) throw new CallError('too_large', `a download is at most ${FILE_MAX_BYTES} bytes`);
    return { name: req.name, data: readFileSync(join(d.paths.parcels, item.path)) };
  }
  if (req.task !== undefined && req.artifact !== undefined && req.parcel === undefined && req.name === undefined) {
    const { pipeline } = taskAndPipeline(d.store, req.task);
    assertPipelineOrEngineer(d.config(), pipeline, me);
    const { buf, size } = readArtifactBytes({ store: d.store, paths: d.paths }, req.task, req.artifact, FILE_MAX_BYTES);
    if (size > FILE_MAX_BYTES) throw new CallError('too_large', `a download is at most ${FILE_MAX_BYTES} bytes`);
    // An artifact's name may be a path; the download is named by its last segment.
    const base = req.artifact.split('/').pop()!;
    return { name: isPlainName(base) ? base : `artifact-${req.task}`, data: buf };
  }
  throw badRequest('name either `parcel` and `name`, or `task` and `artifact`');
}

function downloadLink(d: FilesDeps): CallSpec<DlReq, { name: string; bytes: number; ready: boolean }> {
  return {
    name: 'download_link', acting: false, schema: dlSchema,
    handler: (req, ctx) => guard(async () => {
      const f = downloadBytes(d, attachmentAccount(ctx), req);
      const put = worker(d, `/${req.key}`, { method: 'PUT', body: new Uint8Array(f.data) })
        .then((r) => { if (!r.ok) throw new Error(`the Worker answered ${r.status}`); return true; });
      put.catch((e: unknown) => log('warn', 'download: the upload to the Worker failed', { err: String(e) }));
      let timer: ReturnType<typeof setTimeout> | undefined;
      const ready = await Promise.race([put, new Promise<false>((res) => { timer = setTimeout(() => res(false), DOWNLOAD_WAIT_MS); })])
        .catch(() => { throw new CallError('conflict', 'the file could not be handed to the Worker; try again'); })
        .finally(() => clearTimeout(timer));
      return { name: f.name, bytes: f.data.length, ready };
    }),
  };
}

interface Waiting { key: string; size: number; meta: { sub?: string; to?: string; name?: string; note?: string } }

let pulling: Promise<void> | undefined;
let again = false;

/** Pulls every upload waiting in R2 into a parcel, then deletes it. One pull at a time; a nudge during one runs another after. */
export function pullUploads(d: FilesDeps): Promise<void> {
  if (pulling) { again = true; return pulling; }
  pulling = (async () => {
    do {
      again = false;
      try { await pullOnce(d); } catch (e) { log('warn', 'uploads: the pull failed; the next nudge or reconnect retries', { err: String(e) }); }
    } while (again);
  })().finally(() => { pulling = undefined; });
  return pulling;
}

async function pullOnce(d: FilesDeps): Promise<void> {
  const r = await worker(d, '?prefix=up/');
  if (!r.ok) throw new Error(`listing uploads: the Worker answered ${r.status}`);
  const list = (await r.json()) as { objects?: Waiting[] };
  for (const o of list.objects ?? []) {
    if (!KEY.test(o.key)) continue;
    const cfg = d.config();
    const sender = accountOf(cfg, o.meta.sub ?? '');
    const recipient = o.meta.to !== undefined && cfg.accounts.has(o.meta.to as AccountName) ? (o.meta.to as AccountName) : undefined;
    if (sender === undefined || recipient === undefined || o.size > FILE_MAX_BYTES) {
      // Not an account's, or too big: never made a parcel; the bucket's 7-day rule removes it.
      log('warn', 'uploads: one skipped', { key: o.key, reason: sender === undefined ? 'unknown uploader' : recipient === undefined ? 'unknown recipient' : 'too large' });
      continue;
    }
    const got = await worker(d, `/${o.key}`);
    if (got.status === 404) continue;
    if (!got.ok) throw new Error(`fetching an upload: the Worker answered ${got.status}`);
    const data = Buffer.from(await got.arrayBuffer());
    const name = o.meta.name !== undefined && isPlainName(o.meta.name) ? o.meta.name : `upload-${o.key.slice(3, 11)}`;
    const note = o.meta.note?.trim() ? o.meta.note : `Uploaded through the web app: ${name}`;
    const id = writeParcel({ store: d.store, parcelsDir: d.paths.parcels }, sender, recipient, note, [{ kind: 'file', name, data }]);
    log('info', 'uploads: a parcel made', { parcel: id, bytes: data.length });
    // shortcut: a failed delete leaves the object, so the next pull makes a second parcel of it; dedupe by key if seen.
    const del = await worker(d, `/${o.key}`, { method: 'DELETE' });
    if (!del.ok) log('warn', 'uploads: delete failed', { key: o.key, status: del.status });
  }
}

function uploadDone(d: FilesDeps): CallSpec<Record<string, never>, { pulling: true }> {
  return {
    name: 'upload_done', acting: false, schema: strict({}),
    handler: () => { void pullUploads(d); return { pulling: true }; },
  };
}

/** The uplink's file calls; wire.ts adds them to the dispatcher's own calls. */
export function fileCalls(d: FilesDeps): CallSpec<any, any>[] {
  return [uploadLink(d), downloadLink(d), uploadDone(d)];
}
