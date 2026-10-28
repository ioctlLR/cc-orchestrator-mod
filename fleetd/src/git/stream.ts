// stream: the `git_stream` Upgrade (2a rework, G133 ruling; DESIGN §2b "Git through fleetd";
// REMOTE-HELPER-2026-10-20; SPIKE.md §13; G148). The owner's `git-remote-fleet` helper opens fleetd's
// socket with `POST /v1/git_stream`, `Upgrade: fleet-git` and a JSON body `{ project, service,
// protocol }`; fleetd runs `git upload-pack` or `git receive-pack` in the project's clone, as itself,
// and copies the raw git protocol both ways.
//
// The server (socket/server.ts) checks the route, the peer, the allowlist and git rights, then hands
// the socket here. In order: the body (Content-Length ≤ 4096, JSON, strict), the key's shape, the
// clone's path (no level under `<projects>` resolving elsewhere: 409), the clone (a directory at
// `<projects>/<key>`, else 404), no `<clone>/.git` in any form (409: receive-pack would take it for the
// repo, clone-path.ts), G98's config check through git() on the clone (refused: 409, logged at
// error), the `.git` check again, then the spawn and `101`. What is left open: a `.git` (or a swapped
// path level) appearing between the last check and the spawn sends the stream to another repo of
// fleet's; it runs nothing (fleetd's hooksPath, core.alternateRefsCommand pinned, no autogc), but
// reads or writes the wrong repo (G131's class: only `fleet` can write there). Every refusal is a
// JSON HTTP answer, then the socket ends.
//
// git runs with fleetd's built env (env.ts baseGitEnv; GIT_PROTOCOL only as `version=0|1|2`), in its
// own process group, cwd the clone, with run.ts's depth `-c` set but fleetd's own hooks dir
// (`core.hooksPath`, whose `pre-receive` enforces the branch rules and reports the refs it accepted
// to $FLEET_REF_LOG) and, for receive-pack, no non-fast-forward, no delete, fsck on receive.
//
// A stream ends when git does (its stdout drained, then the socket ended) or is killed: after
// `idleMs` with no byte either way, past `maxBytes` inbound, when the client goes before git exits,
// or on close(). A kill sends SIGTERM to git's process group and SIGKILL to the group 5 s later
// whether or not git itself has exited (a hook that ignores SIGTERM outlives it, G148), and destroys
// the socket. One log line per stream: account, project, service, bytes in and out, the outcome
// (`ok`, `git exit N`, `killed: idle|cap|client gone|shutdown`) and, for receive-pack, the ref lines.

import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type net from 'node:net';
import path from 'node:path';
import { z } from 'zod';

import type { Paths } from '../daemon/paths.ts';
import type { AccountName } from '../domain.ts';
import { STATUS, oneLine, schemaMessage, type ErrCode, type ErrExtra } from '../socket/protocol.ts';
import { log } from '../util/log.ts';
import { dotGitProblem, realPathProblem } from './clone-path.ts';
import { baseGitEnv, gitEnv } from './env.ts';
import { partProblem, repoProblem } from './names.ts';
import { DEPTH_CONFIG, git } from './run.ts';

export interface GitStreamDeps {
  paths: Paths;
  /** fleetd's own hooks (`assets/git-hooks`): git's core.hooksPath for every stream. */
  hooksDir: string;
  /** No byte either way for this long ends a stream (default STREAM_IDLE_MS). */
  idleMs?: number;
  /** Inbound bytes past this end a stream (default STREAM_MAX_BYTES). */
  maxBytes?: number;
}

export const STREAM_IDLE_MS = 120_000;
export const STREAM_MAX_BYTES = 2 * 1024 * 1024 * 1024;
/** The JSON body's cap: it arrives before any git byte. */
export const MAX_STREAM_BODY = 4096;
/** SIGTERM, then SIGKILL to the group this long after (G148). */
export const KILL_GRACE_MS = 5000;
/** How long a client may take to send the body, and a refused or ended socket may linger. */
const BODY_TIMEOUT_MS = 10_000;
const LINGER_MS = 5000;
/** git's stderr kept for the log. */
const MAX_STDERR = 4096;

const RECEIVE_CONFIG = [
  'receive.denyNonFastforwards=true', 'receive.denyDeletes=true', 'receive.fsckObjects=true',
  'transfer.fsckObjects=true', 'receive.advertisePushOptions=false',
  // Depth behind G98 for keys planted between the listing and the spawn: receive-pack's advertisement
  // runs core.alternateRefsCommand, and its autogc would run gc with the repo's config.
  'core.alternateRefsCommand=true', 'receive.autogc=false',
];
const UPLOAD_CONFIG = ['uploadpack.allowAnySHA1InWant=false'];

const bodySchema = z.strictObject({
  project: z.string(),
  service: z.enum(['upload-pack', 'receive-pack']),
  protocol: z.string().nullable().optional(),
});

type Service = 'upload-pack' | 'receive-pack';
type KillReason = 'idle' | 'cap' | 'client gone' | 'shutdown';

/**
 * Answers an upgrade request with a JSON refusal (`{ ok: false, error }` at the code's status) and
 * ends the socket; anything the client still sends is read and dropped, and the socket is destroyed
 * after LINGER_MS if the client has not closed it by then.
 */
export function refuseUpgrade(socket: net.Socket, code: ErrCode, message: string, extra: ErrExtra = {}): void {
  if (socket.destroyed) return;
  const error: Record<string, unknown> = { code, message: oneLine(message) };
  if (extra.reason === 'fleet-uid' || extra.reason === 'not-an-account') error.reason = extra.reason;
  const text = JSON.stringify({ ok: false, error });
  const status = STATUS[code];
  socket.on('data', () => undefined);
  socket.resume();
  socket.end([
    `HTTP/1.1 ${status} ${http.STATUS_CODES[status] ?? 'Error'}`,
    'content-type: application/json; charset=utf-8',
    `content-length: ${Buffer.byteLength(text)}`,
    'connection: close', '', text,
  ].join('\r\n'));
  linger(socket);
}

function linger(socket: net.Socket): void {
  const t = setTimeout(() => socket.destroy(), LINGER_MS);
  t.unref();
  socket.once('close', () => clearTimeout(t));
}

class Refused extends Error {
  readonly code: ErrCode;
  constructor(code: ErrCode, message: string) {
    super(message);
    this.code = code;
  }
}

interface Stream {
  account: AccountName; project: string; service: Service;
  socket: net.Socket; child: ChildProcess; pgid: number;
  bytesIn: number; bytesOut: number; stderr: string;
  refLog?: string;
  killed?: KillReason;
  exited: boolean; finished: boolean;
  idle?: NodeJS.Timeout; killTimer?: NodeJS.Timeout; closeTimer?: NodeJS.Timeout;
  /** Resolves once git has exited and its group is empty (or got its SIGKILL). */
  settled: Promise<void>;
  settle: () => void;
}

/** The live `git_stream`s of one server. */
export class GitStreams {
  readonly #deps: GitStreamDeps;
  readonly #live = new Set<Stream>();
  #closed = false;

  constructor(deps: GitStreamDeps) {
    this.#deps = deps;
  }

  /** After the server's checks (route, peer, allowlist, git rights): the body, the project, then the stream. */
  open(socket: net.Socket, req: http.IncomingMessage, head: Buffer, account: AccountName): void {
    if (this.#closed) { socket.destroy(); return; }
    const declared = req.headers['content-length'];
    if (req.headers['transfer-encoding'] !== undefined || declared === undefined || !/^[0-9]{1,10}$/.test(declared) || Number(declared) === 0) {
      refuseUpgrade(socket, 'bad_request', 'git_stream needs a JSON body with a Content-Length');
      return;
    }
    const len = Number(declared);
    if (len > MAX_STREAM_BODY) {
      refuseUpgrade(socket, 'bad_request', `the body is over ${MAX_STREAM_BODY} bytes`);
      return;
    }
    let acc = head;
    const timer = setTimeout(() => { socket.off('data', onData); socket.destroy(); }, BODY_TIMEOUT_MS);
    const go = (): void => {
      clearTimeout(timer);
      socket.off('data', onData);
      socket.pause();
      const body = acc.subarray(0, len);
      const rest = acc.subarray(len);
      this.#start(socket, body, rest, account).catch((error: unknown) => {
        if (error instanceof Refused) {
          refuseUpgrade(socket, error.code, error.message);
          return;
        }
        log('error', 'git stream failed to start', { account, error });
        refuseUpgrade(socket, 'internal', 'internal error');
      });
    };
    const onData = (d: Buffer): void => {
      acc = Buffer.concat([acc, d]);
      if (acc.length >= len) go();
    };
    if (acc.length >= len) { go(); return; }
    socket.on('data', onData);
    socket.resume();
  }

  /** G353 (9b): whether a stream is live on the clone at `clone` (<projects>/<key>): cleanup's pruneIncoming and gc skip it. */
  openOn(clone: string): boolean {
    const want = path.resolve(clone);
    for (const s of this.#live) if (path.join(this.#deps.paths.projects, ...s.project.split('/')) === want) return true;
    return false;
  }

  /** Kills every live stream ('shutdown'), refuses new ones, and resolves once each git has settled. The server destroys the other upgraded sockets. */
  async close(): Promise<void> {
    this.#closed = true;
    const live = [...this.#live];
    for (const s of live) this.#kill(s, 'shutdown');
    await Promise.all(live.map((s) => s.settled));
  }

  async #start(socket: net.Socket, raw: Buffer, rest: Buffer, account: AccountName): Promise<void> {
    let json: unknown;
    try {
      json = JSON.parse(raw.toString('utf8'));
    } catch {
      throw new Refused('bad_request', 'the body must be a JSON object');
    }
    const parsed = bodySchema.safeParse(json);
    if (!parsed.success) throw new Refused('bad_request', schemaMessage(parsed.error.issues));
    const { project, service } = parsed.data;
    const protocol = parsed.data.protocol ?? null;
    const parts = project.split('/');
    if (parts.length !== 3) throw new Refused('bad_request', `project ${JSON.stringify(project)} is not a key <source>/<org>/<repo>`);
    const problem = partProblem('the source', parts[0]!) ?? partProblem('the org', parts[1]!) ?? repoProblem('the repo', parts[2]!);
    if (problem !== undefined) throw new Refused('bad_request', `project ${JSON.stringify(project)}: ${problem}`);

    const clone = path.join(this.#deps.paths.projects, ...parts);
    const elsewhere = realPathProblem(this.#deps.paths.projects, parts);
    if (elsewhere !== undefined) {
      log('error', "git stream refused: the clone's path", { account, project, service, error: elsewhere });
      throw new Refused('conflict', `project ${project}: ${elsewhere}`);
    }
    let isDir = false;
    try {
      isDir = fs.lstatSync(clone).isDirectory();
    } catch {
      // absent
    }
    if (!isDir) throw new Refused('not_found', `no project ${project}`);
    this.#checkDotGit(clone, account, project, service);

    // G98: the clone's config is checked before any git runs in it, on every stream.
    let bare: string;
    try {
      bare = (await git(gitEnv(this.#deps.paths, { gitDir: clone }), ['rev-parse', '--is-bare-repository'])).stdout.trim();
    } catch (error) {
      log('error', "git stream refused: the clone's config", { account, project, service, error: (error as Error).message });
      throw new Refused('conflict', (error as Error).message);
    }
    if (bare !== 'true') throw new Refused('conflict', `project ${project}: its clone is not a bare repository`);
    if (this.#closed || socket.destroyed) { socket.destroy(); return; }
    // Again, as late as it can be: git() above was async.
    this.#checkDotGit(clone, account, project, service);
    this.#spawn(socket, rest, { account, project, service, protocol, clone });
  }

  #checkDotGit(clone: string, account: AccountName, project: string, service: Service): void {
    const problem = dotGitProblem(clone);
    if (problem === undefined) return;
    log('error', 'git stream refused: a .git in the clone', { account, project, service, error: problem });
    throw new Refused('conflict', `project ${project}: ${problem}`);
  }

  #spawn(socket: net.Socket, rest: Buffer, o: { account: AccountName; project: string; service: Service; protocol: string | null; clone: string }): void {
    const env = baseGitEnv(this.#deps.paths);
    if (o.protocol !== null && /^version=[0-2]$/.test(o.protocol)) env.GIT_PROTOCOL = o.protocol;
    let refLog: string | undefined;
    if (o.service === 'receive-pack') {
      const tmp = path.join(this.#deps.paths.stateDir, 'tmp');
      fs.mkdirSync(tmp, { recursive: true, mode: 0o700 });
      refLog = path.join(tmp, `git-refs-${randomBytes(8).toString('hex')}`);
      env.FLEET_REF_LOG = refLog;
    }
    const config = [
      ...DEPTH_CONFIG.filter((kv) => !kv.startsWith('core.hooksPath=')),
      `core.hooksPath=${this.#deps.hooksDir}`,
      ...(o.service === 'receive-pack' ? RECEIVE_CONFIG : UPLOAD_CONFIG),
    ];
    const args = [...config.flatMap((kv) => ['-c', kv]), o.service, ...(o.service === 'upload-pack' ? ['--strict'] : []), o.clone];
    const child = spawn('git', args, { cwd: o.clone, env, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
    if (child.pid === undefined) {
      child.once('error', (error) => {
        log('error', 'git stream: cannot start git', { account: o.account, project: o.project, service: o.service, error });
        refuseUpgrade(socket, 'internal', 'internal error');
      });
      return;
    }
    let settle!: () => void;
    const settled = new Promise<void>((r) => { settle = r; });
    const s: Stream = {
      account: o.account, project: o.project, service: o.service, socket, child, pgid: child.pid,
      bytesIn: 0, bytesOut: 0, stderr: '', ...(refLog !== undefined ? { refLog } : {}),
      exited: false, finished: false, settled, settle,
    };
    this.#live.add(s);

    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: fleet-git\r\nConnection: Upgrade\r\n\r\n');
    const idleMs = this.#deps.idleMs ?? STREAM_IDLE_MS;
    const maxBytes = this.#deps.maxBytes ?? STREAM_MAX_BYTES;
    s.idle = setTimeout(() => this.#kill(s, 'idle'), idleMs);
    const touch = (): void => { s.idle?.refresh(); };

    // git may exit before reading all its input (EPIPE): its exit is what counts.
    child.stdin!.on('error', () => undefined);
    const inbound = (d: Buffer): void => {
      if (s.killed || s.exited) return;
      s.bytesIn += d.length;
      if (s.bytesIn > maxBytes) { this.#kill(s, 'cap'); return; }
      touch();
      if (!child.stdin!.write(d)) {
        socket.pause();
        child.stdin!.once('drain', () => { if (!socket.destroyed) socket.resume(); });
      }
    };
    if (rest.length > 0) inbound(rest);
    socket.on('data', inbound);
    socket.on('end', () => { child.stdin!.end(); });
    socket.on('error', () => { if (!s.exited) this.#kill(s, 'client gone'); });
    socket.on('close', () => { if (!s.exited) this.#kill(s, 'client gone'); });

    child.stdout!.on('data', (d: Buffer) => {
      s.bytesOut += d.length;
      touch();
      if (socket.destroyed) return;
      if (!socket.write(d)) {
        child.stdout!.pause();
        socket.once('drain', () => child.stdout!.resume());
      }
    });
    child.stderr!.on('data', (d: Buffer) => {
      if (s.stderr.length < MAX_STDERR) s.stderr += d.toString('utf8').slice(0, MAX_STDERR - s.stderr.length);
    });
    child.on('error', (error) => { log('error', 'git stream: git failed', { account: s.account, project: s.project, service: s.service, error }); });
    child.on('exit', (code, signal) => {
      s.exited = true;
      if (s.idle !== undefined) clearTimeout(s.idle);
      if (s.killed !== undefined) {
        // The socket is gone already: log now, and settle once the group is empty or has its SIGKILL.
        this.#finish(s, code, signal);
        this.#settleWhenGroupGone(s);
        return;
      }
      // A grandchild holding git's stdout or stderr must not keep the stream open.
      s.closeTimer = setTimeout(() => { child.stdout!.destroy(); child.stderr!.destroy(); }, KILL_GRACE_MS);
      s.closeTimer.unref();
    });
    child.on('close', (code, signal) => {
      if (s.closeTimer !== undefined) clearTimeout(s.closeTimer);
      if (s.killed !== undefined) {
        // Killed after git's exit (a grandchild held its pipes): #kill is settling it.
        this.#finish(s, code, signal);
        return;
      }
      // stdout is drained: end the socket once what was written is flushed.
      if (!socket.destroyed) {
        socket.end();
        linger(socket);
      }
      this.#finish(s, code, signal);
      s.settle();
    });
    socket.resume();
  }

  #kill(s: Stream, reason: KillReason): void {
    if (s.killed !== undefined || s.finished) return;
    s.killed = reason;
    if (s.idle !== undefined) clearTimeout(s.idle);
    // Once git has exited its pid may be reused when its group empties: signal the group only while
    // it still has members (a live member keeps the pgid from reuse), checked just before.
    const signalGroup = (sig: NodeJS.Signals): void => {
      try {
        if (s.exited) process.kill(-s.pgid, 0);
        process.kill(-s.pgid, sig);
      } catch {
        // the group is gone
      }
    };
    signalGroup('SIGTERM');
    // SIGKILL to the group whether or not git has exited: a hook ignoring SIGTERM outlives it (G148).
    // The group poll (#settleWhenGroupGone) cancels it once the group is empty.
    s.killTimer = setTimeout(() => {
      s.killTimer = undefined;
      signalGroup('SIGKILL');
      removeRefLog(s);
      s.settle();
    }, KILL_GRACE_MS);
    s.socket.destroy();
    if (s.exited) {
      // git exited but its stdio is still held: let 'close' come (it logs), and settle on the group.
      if (s.closeTimer !== undefined) clearTimeout(s.closeTimer);
      s.child.stdout?.destroy();
      s.child.stderr?.destroy();
      this.#settleWhenGroupGone(s);
    }
  }

  /** Polls the killed stream's group until it is empty; the SIGKILL timer settles it otherwise. */
  #settleWhenGroupGone(s: Stream): void {
    const poll = (): void => {
      try {
        process.kill(-s.pgid, 0);
      } catch {
        if (s.killTimer !== undefined) clearTimeout(s.killTimer);
        s.killTimer = undefined;
        removeRefLog(s);
        s.settle();
        return;
      }
      if (s.killTimer !== undefined) setTimeout(poll, 100).unref();
    };
    poll();
  }

  #finish(s: Stream, code: number | null, signal: NodeJS.Signals | null): void {
    if (s.finished) return;
    s.finished = true;
    this.#live.delete(s);
    const outcome = s.killed !== undefined ? `killed: ${s.killed}` : code === 0 ? 'ok' : `git exit ${code ?? signal}`;
    const refs = s.refLog === undefined ? undefined : readRefLog(s);
    log(outcome === 'ok' ? 'info' : 'warn', 'git stream', {
      account: s.account, project: s.project, service: s.service, bytes_in: s.bytesIn, bytes_out: s.bytesOut, outcome,
      ...(refs !== undefined ? { refs } : {}),
      ...(outcome !== 'ok' && s.stderr.trim() !== '' ? { stderr: s.stderr.trim() } : {}),
    });
  }
}

function readRefLog(s: Stream): string[] {
  let lines: string[] = [];
  try {
    lines = fs.readFileSync(s.refLog!, 'utf8').split('\n').filter(Boolean);
  } catch {
    // nothing accepted
  }
  removeRefLog(s);
  return lines;
}

function removeRefLog(s: Stream): void {
  if (s.refLog === undefined) return;
  try {
    fs.rmSync(s.refLog, { force: true });
  } catch {
    // best effort
  }
}
