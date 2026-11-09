// `fleet deploy install` (run as `fleet`) and `fleet deploy` (run as the owner) (STEP-7-PLAN §1 "A release", "The seam
// between the two users"; §2.2; §3 7d; G534, G538, G539, G580–G584).
//
// installRelease reads a dir another user wrote, so it trusts nothing in it. Steps: 'staged' (the dir, RELEASE.json a
// regular file, version and pi of their forms; before any write), 'activate' (a `current` that is not a link is refused
// up front), 'exists' (an installed <version>: reused when its RELEASE.json equals the staged one but for staged_at,
// else refused), 'copy' (entry by entry into <prefix>/.<version>.tmp-XXXXXX, modes masked, links re-checked on the
// copy, the manifest re-read from it), 'probe' (claude, pi and fleetd --bogus of the installed copy, env from nothing,
// bounded), then the rename to <version> and `current` swapped by renaming a new link over it.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { parseClaudeVersion } from '../anthropic/version.ts';
import type { ReleaseManifest } from './manifest.ts';
import { removeTree, spawnRunner, stageRelease, walk, type RunResult, type Runner, type StageOpts } from './stage.ts';

export type InstallStep = 'staged' | 'exists' | 'copy' | 'probe' | 'activate';

export class InstallError extends Error {
  readonly step: InstallStep;
  constructor(step: InstallStep, message: string) {
    super(`${step}: ${message}`);
    this.step = step;
    this.name = 'InstallError';
  }
}

export interface InstallOpts { staged: string; home: string; activate?: boolean; run?: Runner }
export interface InstallResult {
  version: string; dir: string; activated: boolean; previous?: string;
  unitDiffers: boolean; restart: string;
}

export const RESTART = 'systemctl --user restart fleetd.service';
const SYS = { PATH: '/usr/bin:/bin' };
const PROBE_TIMEOUT_MS = 30_000;
const code = (e: unknown): string => (e as NodeJS.ErrnoException).code ?? (e as Error).message;
const tail = (r: RunResult): string => `${r.stderr}\n${r.stdout}`.trim().split('\n').slice(-3).join('; ') || `status ${r.status}`;

function parseManifest(text: string): Record<string, unknown> | undefined {
  try {
    const m: unknown = JSON.parse(text);
    return typeof m === 'object' && m !== null && !Array.isArray(m) ? m as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}
const withoutStagedAt = (m: Record<string, unknown>): Record<string, unknown> => {
  const { staged_at: _, ...rest } = m;
  return rest;
};

export async function installRelease(o: InstallOpts): Promise<InstallResult> {
  const run = o.run ?? spawnRunner;
  const staged = path.resolve(o.staged);

  // ---- staged: refusals before any write (G580) ----
  if (!fs.lstatSync(staged, { throwIfNoEntry: false })?.isDirectory()) throw new InstallError('staged', `${staged} is not a directory`);
  const mfile = path.join(staged, 'RELEASE.json');
  const mst = fs.lstatSync(mfile, { throwIfNoEntry: false });
  if (!mst?.isFile()) throw new InstallError('staged', `${mfile} is not a regular file`);
  let text: string;
  try {
    text = withRegular(mfile, mst, (fd) => fs.readFileSync(fd, 'utf8'));
  } catch (e) {
    throw new InstallError('staged', `cannot read ${mfile} (${code(e)})`);
  }
  const raw = parseManifest(text);
  if (raw === undefined) throw new InstallError('staged', `${mfile} is not a JSON object`);
  const { version, pi } = raw;
  // Anchored at both ends: the version names a dir in the prefix (G532), pi a path in the release.
  if (typeof version !== 'string' || !/^\d{8}-[0-9a-f]{12}$/.test(version)) throw new InstallError('staged', `RELEASE.json's version ${JSON.stringify(version)} is not <yyyymmdd>-<12 hex>`);
  if (typeof pi !== 'string' || !/^\d+\.\d+\.\d+$/.test(pi)) throw new InstallError('staged', `RELEASE.json's pi ${JSON.stringify(pi)} is not x.y.z`);
  const manifest = raw as unknown as ReleaseManifest;

  const prefix = path.join(o.home, '.local/share/fleet');
  const dir = path.join(prefix, version);
  const current = path.join(prefix, 'current');
  const activate = o.activate !== false;
  if (activate) {
    const cur = fs.lstatSync(current, { throwIfNoEntry: false });
    if (cur !== undefined && !cur.isSymbolicLink()) throw new InstallError('activate', `${current} is not a symlink; move it aside`);
  }

  // ---- exists: an installed <version> is reused only when it is the same release (G584) ----
  const have = fs.lstatSync(dir, { throwIfNoEntry: false });
  const reuse = have !== undefined;
  if (reuse) {
    if (!have.isDirectory()) throw new InstallError('exists', `${dir} exists and is not a directory`);
    let theirs: Record<string, unknown> | undefined;
    try { theirs = parseManifest(fs.readFileSync(path.join(dir, 'RELEASE.json'), 'utf8')); } catch { /* below */ }
    if (theirs === undefined || !isDeepStrictEqual(withoutStagedAt(theirs), withoutStagedAt(raw))) {
      throw new InstallError('exists', `${dir} exists and is not this release (RELEASE.json missing or different); move it aside`);
    }
  }

  // ---- the prefix: each missing level 0750 whatever the umask; an existing one keeps its mode ----
  let d = o.home;
  for (const p of ['.local', 'share', 'fleet']) {
    d = path.join(d, p);
    if (fs.lstatSync(d, { throwIfNoEntry: false }) === undefined) {
      fs.mkdirSync(d, { mode: 0o750 });
      fs.chmodSync(d, 0o750);
    }
  }

  // ---- copy: into a tmp dir beside <version>, renamed after the probe ----
  let tmp: string | undefined;
  if (!reuse) {
    // G583: a crashed install's tmp dirs of this version.
    for (const n of fs.readdirSync(prefix)) if (n.startsWith(`.${version}.tmp-`)) removeTree(path.join(prefix, n));
    tmp = fs.mkdtempSync(path.join(prefix, `.${version}.tmp-`));
    try {
      copyRelease(staged, tmp, dir);
      if (fs.readFileSync(path.join(tmp, 'RELEASE.json'), 'utf8') !== text) throw new InstallError('copy', 'RELEASE.json changed while it was copied');
    } catch (e) {
      removeTree(tmp);
      throw e instanceof InstallError ? e : new InstallError('copy', `copying ${staged}: ${code(e)}`);
    }
  }

  // ---- probe the installed copy (G538); a reused dir is probed too and never removed (G581) ----
  const rel = tmp ?? dir;
  try {
    const probe = (cmd: string, args: string[]): Promise<RunResult> => run(cmd, args, { cwd: '/', env: { ...SYS }, timeoutMs: PROBE_TIMEOUT_MS });
    const cv = await probe(path.join(rel, 'bin/claude'), ['--version']);
    const claude = cv.status === 0 ? parseClaudeVersion(cv.stdout) : undefined;
    if (claude !== manifest.claude) throw new InstallError('probe', `bin/claude --version is ${claude ?? `unreadable (${tail(cv)})`}, not ${String(manifest.claude)}`);
    const pv = await probe(path.join(rel, 'pi/install/releases', pi, 'node_modules/.bin/pi'), ['--version']);
    if (pv.status !== 0 || pv.stdout.trim() !== pi) throw new InstallError('probe', `pi --version is ${pv.status === 0 ? pv.stdout.trim() : `unreadable (${tail(pv)})`}, not ${pi}`);
    const fv = await probe(path.join(rel, 'bin/fleetd'), ['--bogus']);
    if (fv.status !== 2 || !/usage: fleetd/.test(fv.stderr)) throw new InstallError('probe', `bin/fleetd --bogus did not exit 2 with its usage: ${tail(fv)}`);
    if (tmp !== undefined) {
      try { fs.renameSync(tmp, dir); } catch (e) { throw new InstallError('copy', `cannot rename into ${dir} (${code(e)})`); }
    }
  } catch (e) {
    if (tmp !== undefined) removeTree(tmp);
    throw e;
  }

  // ---- activate: a new link renamed over current ----
  let previous: string | undefined;
  if (activate) {
    if (fs.lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink()) previous = fs.readlinkSync(current);
    const link = path.join(prefix, '.current.tmp');
    try {
      fs.rmSync(link, { force: true });
      fs.symlinkSync(version, link);
      fs.renameSync(link, current);
    } catch (e) {
      fs.rmSync(link, { force: true });
      throw new InstallError('activate', `cannot point ${current} at ${version} (${code(e)}); ${dir} is installed and probed: rerun the install to activate it (it reuses the installed version)`);
    }
  }

  let unitDiffers = true;
  try {
    unitDiffers = !fs.readFileSync(path.join(o.home, '.config/systemd/user/fleetd.service')).equals(fs.readFileSync(path.join(dir, 'systemd/fleetd.service')));
  } catch { /* absent: differs */ }
  return { version, dir, activated: activate, ...(previous !== undefined ? { previous } : {}), unitDiffers, restart: RESTART };
}

/** fn on an fd of `file`, opened without following a last-component link and without blocking (a FIFO), and only when
 * it is still the regular file `st` names (the other uid may swap it after the lstat). Node opens with O_CLOEXEC. */
function withRegular<T>(file: string, st: fs.Stats, fn: (fd: number) => T): T {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const now = fs.fstatSync(fd);
    if (!now.isFile() || now.ino !== st.ino || now.dev !== st.dev) throw new InstallError('copy', `${file} changed while it was read`);
    return fn(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** Copies `src` into the empty `dst` entry by entry (lstat: a link is copied as a link, never followed), modes masked to
 * 0750 for dirs and executables, 0640 for other files, no setuid/setgid/sticky. Then every link of the copy is checked
 * against `final`, where it will live: relative, inside it lexically, and resolved by the kernel strictly inside the
 * copy (a dangling link is refused: a chain of links can escape where the lexical check and JS realpath see inside). */
function copyRelease(src: string, dst: string, final: string): void {
  const entries = walk(src);
  const mask = (st: fs.Stats): number => st.mode & (st.isDirectory() || st.mode & 0o111 ? 0o750 : 0o640);
  for (const e of entries) {
    const to = path.join(dst, e.rel);
    if (e.st.isDirectory()) {
      if (e.rel !== '') fs.mkdirSync(to, { mode: 0o700 });
    } else if (e.st.isFile()) {
      withRegular(e.abs, e.st, (fd) => fs.copyFileSync(`/proc/self/fd/${fd}`, to, fs.constants.COPYFILE_FICLONE));
      fs.chmodSync(to, mask(e.st));
    } else if (e.st.isSymbolicLink()) {
      fs.symlinkSync(fs.readlinkSync(e.abs), to);
    } else {
      throw new InstallError('copy', `${e.rel} is not a file, directory or symlink`);
    }
  }
  // Dirs last, deepest first: a masked dir may not be writable.
  for (const e of entries.reverse()) if (e.st.isDirectory()) fs.chmodSync(path.join(dst, e.rel), mask(e.st));

  const realDst = fs.realpathSync(dst);
  for (const e of walk(dst)) {
    if (!e.st.isSymbolicLink()) continue;
    const t = fs.readlinkSync(e.abs);
    const lexical = path.resolve(path.dirname(path.join(final, e.rel)), t);
    let real = '';
    try { real = fs.realpathSync.native(e.abs); } catch { /* dangling or a loop: refused below */ }
    if (path.isAbsolute(t) || !lexical.startsWith(final + path.sep) || !real.startsWith(realDst + path.sep)) {
      throw new InstallError('copy', `${e.rel} -> ${t} leaves the release`);
    }
  }
}

// ---- fleet deploy, as the owner ----

export interface DeployOpts {
  repo: string; claudeFrom: string; piFrom: string; allowDirty?: boolean;
  configDir?: string; toolDirs?: string[]; node?: string;
  stageRoot?: string; user?: string; group?: string;
  run?: Runner;
  stage?: (o: StageOpts) => Promise<{ dir: string; manifest: ReleaseManifest }>;
}

/** Stages into a new <stageRoot>/fleet-stage-…, runs the install as `user` by one sudo hop, then removes the stage.
 * `output` is the install's stdout (its version, restart and unit lines). */
export async function deployRelease(o: DeployOpts): Promise<{ version: string; output: string }> {
  const run = o.run ?? spawnRunner;
  // Not created here: 7c refuses an existing out, and removes it itself on any failure after creating it (G559).
  const out = path.join(o.stageRoot ?? '/var/tmp', `fleet-stage-${crypto.randomBytes(6).toString('hex')}`);
  const { dir, manifest } = await (o.stage ?? stageRelease)({
    repo: o.repo, out, claudeFrom: o.claudeFrom, piFrom: o.piFrom, group: o.group ?? 'fleet',
    ...(o.allowDirty !== undefined ? { allowDirty: o.allowDirty } : {}),
    ...(o.configDir !== undefined ? { configDir: o.configDir } : {}),
    ...(o.toolDirs !== undefined ? { toolDirs: o.toolDirs } : {}),
    ...(o.node !== undefined ? { node: o.node } : {}),
  });
  const user = o.user ?? 'fleet';
  let installed: RunResult;
  try {
    // G582: sudo by absolute path; -H so the install's os.homedir() is the user's.
    installed = await run('/usr/bin/sudo', ['-H', '-u', user, '--', path.join(dir, 'bin/fleet'), 'deploy', 'install', dir], { cwd: '/', env: { ...SYS } });
    if (installed.status !== 0) throw new Error(`the install as ${user} failed (exit ${installed.status}): ${tail(installed)}`);
  } finally {
    removeTree(dir);
  }
  // Owner, 2026-11-09: the deploy restarts fleetd itself (a skipped restart left pipeline 16 on the old release).
  // The install's own restart hint is for `user`, not for the owner who runs this, so it is dropped.
  const restart = ['--user', '-M', `${user}@`, 'restart', 'fleetd.service'];
  const shown = `sudo systemctl ${restart.join(' ')}`;
  const r = await run('/usr/bin/sudo', ['--', '/usr/bin/systemctl', ...restart], { cwd: '/', env: { ...SYS } });
  if (r.status !== 0) throw new Error(`${manifest.version} is installed and current, but the restart failed (exit ${r.status}): ${tail(r)}; run: ${shown}`);
  const lines = installed.stdout.split('\n').filter((l) => !l.startsWith('restart to run it:'));
  return { version: manifest.version, output: `${lines.join('\n').trimEnd()}\nrestarted fleetd (${shown})\n` };
}
