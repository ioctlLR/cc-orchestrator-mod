// SO_PEERCRED for accepted connections on fleetd's Unix socket (STEP-1-PLAN §2.6, §6).
// The addon is fleetd's one native module: build/Release/fleet_native.node, built by `npm install`
// (binding.gyp) or `npm run native`, offline against Debian's headers (`nodedir=/usr`).

import { createRequire } from 'node:module';
import type { Socket } from 'node:net';

export interface PeerCred { pid: number; uid: number; gid: number }

const require = createRequire(import.meta.url);
const addon = require('../../build/Release/fleet_native.node') as { peerCred(fd: number): PeerCred };

/** The raw addon call: the peer credentials of the socket `fd`, as of the peer's `connect()`.
 * Throws an Error whose `code` is the errno name (`ENOTSOCK`, `EBADF`, ...). */
export function peerCredFd(fd: number): PeerCred {
  return addon.peerCred(fd);
}

/** The peer credentials of an accepted Unix-socket connection, read from its handle's fd
 * (`socket._handle.fd`, undocumented but present on Unix `Pipe` handles). Read once per
 * connection: SO_PEERCRED reports the peer as of `connect()`, so keep-alive does not change it. */
export function peerCred(socket: Socket): PeerCred {
  const handle = (socket as unknown as { _handle?: { fd?: unknown } | null })._handle;
  const fd = handle?.fd;
  if (typeof fd !== 'number' || !Number.isInteger(fd) || fd < 0) {
    const seen = handle ? `_handle.fd is ${JSON.stringify(fd) ?? String(fd)}` : 'it has no _handle';
    throw new Error(`peerCred: socket has no usable fd (${seen}); expected an accepted, open Unix-socket connection`);
  }
  return peerCredFd(fd);
}
