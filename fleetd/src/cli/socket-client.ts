// socket-client: the owner's side of fleetd's socket (2a rework, DESIGN §2b "Git through fleetd").
// Used by `fleet project add` and by `git-remote-fleet`; loads nothing of fleetd's daemon (no native
// addon, no store).
//
//   fleetSocket(env)            FLEET_SOCKET (absolute) when set, else `<fleet user's home>/run/fleetd.sock`
//                               (`getent passwd fleet`, the default of src/daemon/args.ts); a SocketError
//                               when neither is there.
//   callFleetd(socket, name, body)  POST /v1/<name> with a JSON body over HTTP/1.1 on the Unix socket,
//                               a fresh connection each time (fleetd reads peer credentials once per
//                               connection) → { status, json }. Rejects with a SocketError
//                               `cannot reach fleetd at <path>: <code>` when the socket is unreachable.

import { spawnSync } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import { parseArgs } from '../daemon/args.ts';

/** A failure to find or reach fleetd, with a message for the person. */
export class SocketError extends Error {}

/** The `fleet` user's home from `getent passwd fleet`, or undefined when there is no such user. */
export function fleetUserHome(): string | undefined {
  const r = spawnSync('getent', ['passwd', 'fleet'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  if (r.error || r.status !== 0) return undefined;
  const line = (r.stdout ?? '').split('\n').find((l) => l.startsWith('fleet:'));
  const home = line?.split(':')[5];
  return home !== undefined && path.isAbsolute(home) ? home : undefined;
}

/** fleetd's socket as the owner's tools find it: FLEET_SOCKET, else the fleet user's (see the header). */
export function fleetSocket(env: NodeJS.ProcessEnv = process.env): string {
  const given = env.FLEET_SOCKET;
  if (given !== undefined && given !== '') {
    if (!path.isAbsolute(given)) throw new SocketError(`FLEET_SOCKET must be an absolute path, not ${JSON.stringify(given)}`);
    return given;
  }
  const home = fleetUserHome();
  if (home === undefined) {
    throw new SocketError('there is no fleet user (getent passwd fleet found none) and FLEET_SOCKET is not set: give fleetd\'s socket');
  }
  const args = parseArgs([], { home });
  if ('error' in args) throw new SocketError(args.error);
  return args.socket;
}

export interface FleetdReply { status: number; json: any }

/** One call to fleetd: see the header. */
export function callFleetd(socketPath: string, name: string, body: unknown, o: { timeoutMs?: number } = {}): Promise<FleetdReply> {
  const text = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    let answered = false;
    const req = http.request({
      socketPath, method: 'POST', path: `/v1/${name}`, agent: false, timeout: o.timeoutMs ?? 120_000,
      headers: { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(text)) },
    });
    req.on('response', (res) => {
      answered = true;
      const parts: Buffer[] = [];
      res.on('data', (d: Buffer) => parts.push(d));
      res.on('error', (e) => reject(new SocketError(`fleetd's answer to ${name} broke off: ${(e as NodeJS.ErrnoException).code ?? e.message}`)));
      res.on('end', () => {
        let json: any;
        try { json = JSON.parse(Buffer.concat(parts).toString('utf8')); } catch { json = undefined; }
        resolve({ status: res.statusCode ?? 0, json });
      });
    });
    req.on('timeout', () => req.destroy(Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' })));
    req.on('error', (e: NodeJS.ErrnoException) => {
      if (!answered) reject(new SocketError(`cannot reach fleetd at ${socketPath}: ${e.code ?? e.message}`));
    });
    req.end(text);
  });
}

/** fleetd's refusal message from a reply, or a generic one. */
export function replyMessage(r: FleetdReply): string {
  const m = r.json?.error?.message;
  return typeof m === 'string' && m !== '' ? m : `fleetd answered ${r.status}`;
}
