// git-remote-fleet: the owner's git remote helper for `fleet::<key>` remotes (2a rework, G133 ruling;
// DESIGN §2b "Git through fleetd"; REMOTE-HELPER-2026-10-20; SPIKE.md §13). git runs it, through
// bin/git-remote-fleet, as `git-remote-fleet <remote> <key>` in the checkout (gitremote-helpers(7)).
//
// Capabilities: `connect` only (git speaks protocol v0 over it, SPIKE §13.2). On `connect
// git-upload-pack` or `connect git-receive-pack` it opens fleetd's socket (FLEET_SOCKET, else the
// fleet user's, socket-client.ts), sends `POST /v1/git_stream` with `Upgrade: fleet-git` and the
// body `{ project: <key>, service, protocol: GIT_PROTOCOL ?? null }`, and on `101` tells git it is
// connected (an empty line) and copies bytes both ways with half-close: git's end of input ends the
// socket's write side; the socket's end ends the helper once stdout is flushed. A refusal is printed
// as `fatal: fleet: <fleetd's message>` and the helper exits 128, as is any failure to find or reach
// fleetd. It keeps no state and reads no config of its own.

import net from 'node:net';
import { SocketError, fleetSocket } from './socket-client.ts';

const EXIT_FATAL = 128;

function fatal(message: string): never {
  process.stderr.write(`fatal: fleet: ${message}\n`);
  process.exit(EXIT_FATAL);
}

const key = process.argv[3] ?? process.argv[2];
if (key === undefined || key === '') fatal('no project key: git runs this helper for a remote fleet::<source>/<org>/<repo>');

let buf = Buffer.alloc(0);
let connected = false;

function out(s: string | Buffer): void {
  process.stdout.write(s);
}

function onCommand(d: Buffer): void {
  if (connected) return;
  buf = Buffer.concat([buf, d]);
  for (;;) {
    const nl = buf.indexOf(10);
    if (nl < 0) return;
    const line = buf.subarray(0, nl).toString('utf8');
    buf = buf.subarray(nl + 1);
    if (line === 'capabilities') { out('connect\n\n'); continue; }
    if (line === '') { process.stdout.write('', () => process.exit(0)); return; }
    const m = /^connect git-(upload-pack|receive-pack)$/.exec(line);
    if (m) {
      connected = true;
      process.stdin.off('data', onCommand);
      process.stdin.pause();
      connect(m[1] as 'upload-pack' | 'receive-pack');
      return;
    }
    out('unsupported\n');
  }
}

process.stdin.on('data', onCommand);
process.stdin.on('end', () => { if (!connected) process.exit(0); });

function connect(service: 'upload-pack' | 'receive-pack'): void {
  let socketPath: string;
  try {
    socketPath = fleetSocket();
  } catch (error) {
    fatal(error instanceof SocketError ? error.message : String(error));
  }
  const body = JSON.stringify({ project: key, service, protocol: process.env.GIT_PROTOCOL ?? null });
  const sock = net.connect(socketPath);
  let upgraded = false;
  let answered = false;
  sock.on('connect', () => {
    sock.write([
      'POST /v1/git_stream HTTP/1.1', 'Host: fleetd', 'Connection: Upgrade', 'Upgrade: fleet-git',
      'Content-Type: application/json', `Content-Length: ${Buffer.byteLength(body)}`, '', body,
    ].join('\r\n'));
  });
  sock.on('error', (e: NodeJS.ErrnoException) => {
    if (!answered) fatal(`cannot reach fleetd at ${socketPath}: ${e.code ?? e.message}`);
    if (upgraded) fatal(`the stream from fleetd broke off: ${e.code ?? e.message}`);
  });

  let rbuf = Buffer.alloc(0);
  const onHead = (d: Buffer): void => {
    rbuf = Buffer.concat([rbuf, d]);
    const end = rbuf.indexOf('\r\n\r\n');
    if (end < 0) {
      if (rbuf.length > 64 * 1024) fatal('fleetd sent an answer with no end of headers');
      return;
    }
    answered = true;
    sock.off('data', onHead);
    const head = rbuf.subarray(0, end).toString('latin1');
    const rest = rbuf.subarray(end + 4);
    const status = Number(/^HTTP\/1\.1 (\d{3})/.exec(head)?.[1] ?? 0);
    if (status !== 101) {
      refused(status, rest);
      return;
    }
    upgraded = true;
    pipe(sock, rest);
  };
  sock.on('data', onHead);
  sock.on('close', () => {
    if (!answered) fatal(`fleetd at ${socketPath} closed the connection without answering`);
  });

  function refused(status: number, first: Buffer): void {
    let rest = first;
    sock.on('data', (x: Buffer) => { rest = Buffer.concat([rest, x]); });
    const done = (): void => {
      let message = `fleetd refused the stream (HTTP ${status})`;
      try {
        const m = JSON.parse(rest.toString('utf8'))?.error?.message;
        if (typeof m === 'string' && m !== '') message = m;
      } catch {
        // not JSON: the status says it
      }
      fatal(message);
    };
    sock.once('end', done);
    sock.once('close', done);
  }
}

function pipe(sock: net.Socket, rest: Buffer): void {
  // Connected: git now speaks the protocol on our stdin and stdout.
  out('\n');
  const toGit = (d: Buffer): void => {
    if (!process.stdout.write(d)) {
      sock.pause();
      process.stdout.once('drain', () => sock.resume());
    }
  };
  if (rest.length > 0) toGit(rest);
  sock.on('data', toGit);
  sock.on('end', () => { process.stdout.write('', () => process.exit(0)); });
  sock.on('close', (hadError) => { if (hadError) fatal('the stream from fleetd broke off'); process.stdout.write('', () => process.exit(0)); });

  if (buf.length > 0) sock.write(buf);
  process.stdin.on('data', (d: Buffer) => {
    if (!sock.write(d)) {
      process.stdin.pause();
      sock.once('drain', () => process.stdin.resume());
    }
  });
  process.stdin.on('end', () => { sock.end(); });
  process.stdin.resume();
}
