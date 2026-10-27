#!/usr/bin/env -S node --import tsx
// fleet: the operator CLI that writes fleet files directly (DESIGN §2b, §8).
//
//   fleet router-key set [--config-dir <dir>]
//   fleet token set <account> [--config-dir <dir>]
//
// token set: see src/cli/token-set.ts. It stores an account's Anthropic token (`claude setup-token`) at
// <config>/accounts/<account>.token, mode 0600, read from stdin like the router key, and refuses an
// account with no accounts/<account>.json. Exit 0 ok, 2 usage, 1 refusal.
//
// router-key set:
// Reads the router client key from stdin (a TTY: prompted on stderr with echo off, ended at Enter;
// otherwise read to EOF), trims it and writes <config>/router.key mode 0600 by atomic rename. The config
// dir defaults to $HOME/.config/fleet; a missing one is created, each level 0750 (G32). It makes no
// socket call. The key never reaches stdout, stderr, a log, process.env, an error message or argv.

import os from 'node:os';
import path from 'node:path';
import { atomicWrite } from '../util/atomic-write.ts';
import { ensureConfigDir, readAll, readTty, Refusal, UsageError } from './secret-io.ts';
import { tokenSet } from './token-set.ts';

const USAGE = [
  'usage: fleet router-key set [--config-dir <dir>]',
  '       fleet token set <account> [--config-dir <dir>]',
].join('\n');

async function routerKeySet(args: string[]): Promise<void> {
  let configDir: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--config-dir') {
      const v = args[++i];
      if (v === undefined || v === '') throw new UsageError('--config-dir needs a directory');
      configDir = v;
    } else if (a.startsWith('--config-dir=')) {
      configDir = a.slice('--config-dir='.length);
      if (configDir === '') throw new UsageError('--config-dir needs a directory');
    } else {
      throw new UsageError(`unknown argument ${a}`);
    }
  }
  const dir = path.resolve(configDir ?? path.join(os.homedir(), '.config', 'fleet'));

  const raw = process.stdin.isTTY ? await readTty('Router client key (input hidden): ') : await readAll(process.stdin);
  const key = raw.trim();
  if (key === '') throw new Refusal('no key given; nothing written');
  // A key is printable ASCII with no space: anything else would break the Authorization header.
  if (!/^[\x21-\x7e]+$/.test(key)) {
    throw new Refusal('the key must be printable ASCII with no spaces or control characters; nothing written');
  }

  ensureConfigDir(dir);
  const file = path.join(dir, 'router.key');
  atomicWrite(file, key + '\n', 0o600);
  process.stdout.write(`router key written to ${file}\n`);
}

async function main(argv: string[]): Promise<number> {
  const [cmd, sub, ...rest] = argv;
  try {
    if (cmd === 'router-key' && sub === 'set') {
      await routerKeySet(rest);
      return 0;
    }
    if (cmd === 'token' && sub === 'set') {
      await tokenSet(rest);
      return 0;
    }
    throw new UsageError(cmd === undefined ? 'no command' : `unknown command ${[cmd, sub].filter(Boolean).join(' ')}`);
  } catch (error) {
    if (error instanceof UsageError) {
      process.stderr.write(`fleet: ${error.message}\n${USAGE}\n`);
      return 2;
    }
    // Only the command's own messages and fs error codes: never input, so never the key.
    const code = (error as NodeJS.ErrnoException).code;
    const msg = error instanceof Refusal ? error.message : `${code ?? 'error'}: ${(error as Error).message}`;
    process.stderr.write(`fleet: ${msg}\n`);
    return 1;
  }
}

process.exit(await main(process.argv.slice(2)));
