// src/util/log.ts:
//
//   export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
//   export function log(level: LogLevel, msg: string, fields?: Record<string, unknown>): void;
//
// Each call writes exactly one line to stderr: JSON.stringify({ ts, level, msg, ...fields })
// and '\n', where ts is new Date().toISOString(). The test runs log() in a child process
// and reads its stderr, so it holds whether the module uses process.stderr or fd 2.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const fleetdDir = fileURLToPath(new URL('../..', import.meta.url));
const logUrl = pathToFileURL(fileURLToPath(new URL('../../src/util/log.ts', import.meta.url))).href;

function runLog(calls: string): { stdout: string; stderr: string; status: number | null } {
  const script = `import { log } from ${JSON.stringify(logUrl)};\n${calls}`;
  const r = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
    cwd: fleetdDir,
    encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: process.env.HOME ?? '/tmp' },
  });
  return { stdout: r.stdout, stderr: r.stderr, status: r.status };
}

describe('log', () => {
  it('writes one JSON line per call to stderr with ts, level, msg and the fields', () => {
    const r = runLog(`log('info', 'listening', { socket: '/x/fleetd.sock', n: 3 });\nlog('warn', 'two\\nlines');`);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, '');
    assert.ok(r.stderr.endsWith('\n'), 'each line ends with a newline');
    const lines = r.stderr.slice(0, -1).split('\n');
    assert.equal(lines.length, 2, `two calls, two lines: ${JSON.stringify(r.stderr)}`);

    const first = JSON.parse(lines[0]!);
    assert.equal(first.level, 'info');
    assert.equal(first.msg, 'listening');
    assert.equal(first.socket, '/x/fleetd.sock');
    assert.equal(first.n, 3);
    assert.equal(typeof first.ts, 'string');
    assert.equal(new Date(first.ts).toISOString(), first.ts);

    const second = JSON.parse(lines[1]!);
    assert.equal(second.level, 'warn');
    assert.equal(second.msg, 'two\nlines', 'a newline in msg stays inside the one JSON line');
  });

  function oneLine(r: { stderr: string; status: number | null }): Record<string, unknown> {
    assert.equal(r.status, 0, r.stderr);
    assert.ok(r.stderr.endsWith('\n'));
    const lines = r.stderr.slice(0, -1).split('\n');
    assert.equal(lines.length, 1, `one line: ${JSON.stringify(r.stderr)}`);
    return JSON.parse(lines[0]!) as Record<string, unknown>;
  }

  it('does not throw on a BigInt field and writes it as a string', () => {
    const rec = oneLine(runLog(`log('info', 'big', { n: 12345678901234567890n });`));
    assert.equal(rec.msg, 'big');
    assert.equal(rec.n, '12345678901234567890');
  });

  it('does not throw on a cyclic field and marks the repeat', () => {
    const rec = oneLine(runLog(`const a = { name: 'a' }; a.self = a;\nlog('warn', 'cyc', { a });`));
    assert.equal(rec.msg, 'cyc');
    assert.deepEqual(rec.a, { name: 'a', self: '[Circular]' });
  });

  it('renders an Error field as { name, message, stack }', () => {
    const rec = oneLine(runLog(`log('error', 'boom', { err: new RangeError('bad range') });`));
    const err = rec.err as Record<string, unknown>;
    assert.equal(err.name, 'RangeError');
    assert.equal(err.message, 'bad range');
    assert.equal(typeof err.stack, 'string');
  });

  it('writes a logError line when a field throws during serialization', () => {
    const rec = oneLine(runLog(`log('info', 'bad', { toJSON: undefined, x: { toJSON() { throw new Error('nope'); } } });`));
    assert.equal(rec.level, 'info');
    assert.equal(rec.msg, 'bad');
    assert.equal(typeof rec.ts, 'string');
    assert.equal(rec.logError, 'nope');
  });

  it('does not let fields override ts, level or msg', () => {
    const rec = oneLine(runLog(`log('info', 'real', { msg: 'fake', level: 'error', ts: 'yesterday', other: 1 });`));
    assert.equal(rec.msg, 'real');
    assert.equal(rec.level, 'info');
    assert.notEqual(rec.ts, 'yesterday');
    assert.equal(new Date(rec.ts as string).toISOString(), rec.ts);
    assert.equal(rec.other, 1);
  });
});
