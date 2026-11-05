// `fleet deploy stage`, run as the owner (STEP-7-PLAN §1 "A release", "The seam between the two users"; §2.2;
// §3 7c; G532–G535, G549, G558–G560). It decides what leaves the owner's tree for the `fleet` user: HEAD's files
// only (git archive), a fresh tsc build and addon, the production node_modules npm ls lists, and the pins (claude,
// pi, fd, rg), laid as the release of §1. No network, no package scripts, no owner secret (the scan, G558).
//
// Every process goes through `run`, by absolute path, with an environment built from nothing (keys within PATH,
// HOME, CLAUDE_CONFIG_DIR): the owner's PATH has Node 24 first, and their environment may hold tokens.
//
// Steps: refusals before any write (dirty, esa, claude, pi, tools, out; the node fields and the secret needles are
// read here too); then export (git archive of HEAD into <out>/.export), build (tsc with .export/node_modules linked
// to the repo's), native (node-gyp in the export), the export's files moved into place, deps (npm ls, the pins, the
// bin links, RELEASE.json), .export removed, link (every symlink relative and inside), validate (`claude plugin
// validate` by the staged claude), secret (the scan), then modes and group. Any failure after `out` is created
// removes it, without following a link (G559).

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MEASURED_CLAUDE_VERSION, parseClaudeVersion } from '../anthropic/version.ts';
import { SCHEMA_VERSION } from '../store/migrate.ts';
import { releaseVersion, type ReleaseManifest } from './manifest.ts';

export interface RunResult { status: number | null; stdout: string; stderr: string }
export type Runner = (cmd: string, args: string[], o: { cwd?: string; env: Record<string, string>; timeoutMs?: number })
  => Promise<RunResult>;

export interface StageOpts {
  repo: string; out: string; claudeFrom: string; piFrom: string;
  toolDirs?: string[]; node?: string; group?: string; allowDirty?: boolean; run?: Runner;
  configDir?: string;                         // the owner's fleet config dir; default ~/.config/fleet (G558)
}

export type StageStep = 'dirty' | 'esa' | 'claude' | 'pi' | 'tools' | 'out'
  | 'export' | 'build' | 'native' | 'deps' | 'link' | 'validate' | 'secret';

export class StageError extends Error {
  readonly step: StageStep;
  constructor(step: StageStep, message: string) {
    super(`${step}: ${message}`);
    this.step = step;
    this.name = 'StageError';
  }
}

const SYS_PATH = '/usr/bin:/bin';
const GIT = '/usr/bin/git';
const TAR = '/usr/bin/tar';
const NPM = '/usr/bin/npm';
const NODE_GYP = '/usr/bin/node-gyp';
const GETENT = '/usr/bin/getent';
const BUILD_TIMEOUT_MS = 15 * 60_000;
/** git archive's set (§3 7c): what a release needs from HEAD, nothing else. */
const ARCHIVE = ['fleetd/src', 'fleetd/assets', 'fleetd/bin', 'fleetd/native', 'fleetd/binding.gyp', 'fleetd/package.json',
  'fleetd/tsconfig.json', 'fleetd/tsconfig.build.json', 'mod', 'config.example', 'systemd', 'package.json', '.npmrc'];
const SHIMS = ['fleetd', 'fleet', 'git-remote-fleet'];

export const spawnRunner: Runner = (cmd, args, o) => new Promise((resolve) => {
  const child = spawn(cmd, args, { cwd: o.cwd, env: o.env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d: Buffer) => (stdout += d.toString('utf8')));
  child.stderr.on('data', (d: Buffer) => (stderr += d.toString('utf8')));
  const t = o.timeoutMs === undefined ? undefined : setTimeout(() => child.kill('SIGKILL'), o.timeoutMs);
  child.on('error', (e) => { clearTimeout(t); resolve({ status: 127, stdout, stderr: `${stderr}${e.message}` }); });
  child.on('close', (status) => { clearTimeout(t); resolve({ status, stdout, stderr }); });
});

const tail = (r: RunResult): string => `${r.stderr}\n${r.stdout}`.trim().split('\n').slice(-5).join('; ') || `status ${r.status}`;

export interface Entry { rel: string; abs: string; st: fs.Stats }
/** Every entry under `dir` (lstat: a link is never followed), `dir` itself first as rel ''. */
export function walk(dir: string): Entry[] {
  const out: Entry[] = [];
  const go = (rel: string): void => {
    const abs = rel === '' ? dir : path.join(dir, rel);
    const st = fs.lstatSync(abs);
    out.push({ rel, abs, st });
    if (st.isDirectory()) for (const n of fs.readdirSync(abs)) go(rel === '' ? n : path.join(rel, n));
  };
  go('');
  return out;
}

/** Removes `dir`, first making its real dirs owner-writable; links are unlinked, never followed. */
export function removeTree(dir: string): void {
  const open = (d: string): void => {
    try { fs.chmodSync(d, 0o700); } catch { return; }
    for (const e of fs.readdirSync(d, { withFileTypes: true })) if (e.isDirectory()) open(path.join(d, e.name));
  };
  try { if (fs.lstatSync(dir).isDirectory()) open(dir); } catch { /* gone */ }
  fs.rmSync(dir, { recursive: true, force: true });
}

const COPY = { recursive: true, verbatimSymlinks: true, mode: fs.constants.COPYFILE_FICLONE } as const;

/** The secret scan's needles (G558): the contents of the config dir's secret files, and the repo's and its paths. */
function secretNeedles(repo: string, configDir: string): { label: string; bytes: Buffer }[] {
  const needles: { label: string; bytes: Buffer }[] = [];
  const paths = (p: string): string[] => {
    try { return [...new Set([path.resolve(p), fs.realpathSync(p)])]; } catch { return [path.resolve(p)]; }
  };
  for (const p of paths(repo)) needles.push({ label: 'the repo\'s path', bytes: Buffer.from(p) });
  for (const p of paths(configDir)) needles.push({ label: 'the config dir\'s path', bytes: Buffer.from(p) });
  const files = ['router.key'];
  try {
    for (const n of fs.readdirSync(path.join(configDir, 'accounts'))) {
      if (n.endsWith('.token') || n.endsWith('.github')) files.push(path.join('accounts', n));
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw new StageError('secret', `cannot list ${configDir}/accounts (${(e as NodeJS.ErrnoException).code})`);
  }
  for (const f of files) {
    let body: string;
    try {
      body = fs.readFileSync(path.join(configDir, f), 'utf8').trim();
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw new StageError('secret', `cannot read ${configDir}/${f} to scan for it (${(e as NodeJS.ErrnoException).code})`);
    }
    if (body !== '') needles.push({ label: `the content of ${f}`, bytes: Buffer.from(body) });
  }
  return needles;
}

export async function stageRelease(o: StageOpts): Promise<{ dir: string; manifest: ReleaseManifest }> {
  const run = o.run ?? spawnRunner;
  const node = o.node ?? '/usr/bin/node';
  const repo = fs.realpathSync(o.repo);
  const out = path.resolve(o.out);
  const configDir = o.configDir ?? path.join(os.homedir(), '.config', 'fleet');
  const sys = { PATH: SYS_PATH };
  const git = (args: string[]): Promise<RunResult> => run(GIT, ['-C', repo, ...args], { env: {} });

  // ---- refusals, before anything is written ----
  const st = await git(['--no-optional-locks', 'status', '--porcelain', '--untracked-files=no']);
  if (st.status !== 0) throw new StageError('dirty', `git status failed in ${repo}: ${tail(st)}`);
  if (st.stdout.trim() !== '' && !o.allowDirty) throw new StageError('dirty', `${repo} has uncommitted tracked changes; commit them (a release is HEAD only)`);
  const head = await git(['rev-parse', '--verify', 'HEAD']);
  const commit = head.stdout.trim();
  if (head.status !== 0 || !/^[0-9a-f]{40}$/.test(commit)) throw new StageError('dirty', `no HEAD commit in ${repo}`);
  const pkgRun = await git(['show', 'HEAD:package.json']);
  let pins: { esa_commit?: unknown; pi_version?: unknown } = {};
  try { pins = (JSON.parse(pkgRun.stdout) as { config?: typeof pins }).config ?? {}; } catch { /* checked below */ }

  if (typeof pins.esa_commit !== 'string') throw new StageError('esa', 'HEAD\'s package.json has no config.esa_commit');
  const vendoredFile = path.join(repo, 'node_modules/external-subagents/VENDORED.json');
  let vendored: { commit?: unknown; dirty?: unknown };
  try {
    vendored = JSON.parse(fs.readFileSync(vendoredFile, 'utf8')) as typeof vendored;
  } catch {
    throw new StageError('esa', `${vendoredFile} is missing or unreadable; run npm run vendor-esa`);
  }
  if (vendored.dirty !== false) throw new StageError('esa', 'the vendored ESA was built from a dirty tree; run npm run vendor-esa');
  if (vendored.commit !== pins.esa_commit) throw new StageError('esa', `the vendored ESA is ${String(vendored.commit)}, the pin ${pins.esa_commit}; run npm run vendor-esa`);

  if (!fs.statSync(o.claudeFrom, { throwIfNoEntry: false })?.isFile()) throw new StageError('claude', `${o.claudeFrom} is not a file`);
  const cv = await run(o.claudeFrom, ['--version'], { env: {}, timeoutMs: 30_000 });
  const claude = cv.status === 0 ? parseClaudeVersion(cv.stdout) : undefined;
  if (claude !== MEASURED_CLAUDE_VERSION) {
    throw new StageError('claude', `${o.claudeFrom} --version is ${claude ?? `unreadable (${tail(cv)})`}, not the measured ${MEASURED_CLAUDE_VERSION}`);
  }

  if (typeof pins.pi_version !== 'string' || !/^\d+\.\d+\.\d+$/.test(pins.pi_version)) throw new StageError('pi', 'HEAD\'s package.json has no config.pi_version of the form x.y.z');
  const piBin = path.join(o.piFrom, 'node_modules/.bin/pi');
  if (!fs.existsSync(piBin)) throw new StageError('pi', `${piBin} is missing`);
  const pv = await run(piBin, ['--version'], { env: sys, timeoutMs: 30_000 });
  const pi = pv.stdout.trim();
  if (pv.status !== 0 || pi !== pins.pi_version) throw new StageError('pi', `pi --version is ${pv.status === 0 ? pi : `unreadable (${tail(pv)})`}, not the pinned ${pins.pi_version}`);

  // As ESA's hostTool looks: each name in every dir before the next name.
  const find = (names: string[]): string | undefined => names.flatMap((n) => (o.toolDirs ?? ['/usr/bin', '/bin']).map((d) => path.join(d, n)))
    .find((c) => { try { fs.accessSync(c, fs.constants.X_OK); return fs.statSync(c).isFile(); } catch { return false; } });
  const fdPath = find(['fd', 'fdfind']);
  if (fdPath === undefined) throw new StageError('tools', 'no fd or fdfind (pi\'s find needs it): sudo apt install fd-find');
  const rgPath = find(['rg']);
  if (rgPath === undefined) throw new StageError('tools', 'no rg (pi\'s grep needs it): sudo apt install ripgrep');
  const toolVersion = async (p: string): Promise<string> => {
    const r = await run(p, ['--version'], { env: sys, timeoutMs: 30_000 });
    const v = r.stdout.split('\n').find((l) => l.trim() !== '')?.trim();
    if (r.status !== 0 || v === undefined) throw new StageError('tools', `${p} --version failed: ${tail(r)}`);
    return v;
  };
  const fd = await toolVersion(fdPath);
  const rg = await toolVersion(rgPath);

  const nv = await run(node, ['-p', 'process.version + " " + process.versions.modules'], { env: {}, timeoutMs: 30_000 });
  const [nodeVersion, nodeAbi] = nv.stdout.trim().split(' ');
  if (nv.status !== 0 || !nodeVersion || !nodeAbi) throw new StageError('tools', `${node} -p failed: ${tail(nv)}`);

  let gid: number | undefined;
  if (o.group !== undefined) {
    const g = await run(GETENT, ['group', o.group], { env: {} });
    gid = Number(g.stdout.split(':')[2]);
    if (g.status !== 0 || !Number.isInteger(gid)) throw new StageError('out', `no group ${o.group}`);
  }
  const needles = secretNeedles(repo, configDir);
  if (fs.lstatSync(out, { throwIfNoEntry: false }) !== undefined) throw new StageError('out', `${out} exists; give a new directory`);

  // ---- writes: any failure from here removes out (G559) ----
  // out is private until the final chmod (7c review).
  try { fs.mkdirSync(out, { mode: 0o700 }); } catch (e) { throw new StageError('out', `cannot create ${out} (${(e as NodeJS.ErrnoException).code})`); }
  try {
    const phase = async <T>(step: StageStep, fn: () => Promise<T> | T): Promise<T> => {
      try {
        return await fn();
      } catch (e) {
        throw e instanceof StageError ? e : new StageError(step, (e as Error).message);
      }
    };
    const exp = path.join(out, '.export');
    const need = (r: RunResult, step: StageStep, what: string): void => {
      if (r.status !== 0) throw new StageError(step, `${what} failed: ${tail(r)}`);
    };

    await phase('export', async () => {
      const tar = path.join(out, '.export.tar');
      need(await git(['archive', '--format=tar', `--output=${tar}`, commit, '--', ...ARCHIVE]), 'export', 'git archive');
      fs.mkdirSync(exp);
      need(await run(TAR, ['-xf', tar, '-C', exp], { env: {} }), 'export', 'tar -x');
      fs.rmSync(tar);
    });

    await phase('build', async () => {
      const link = path.join(exp, 'node_modules');
      fs.symlinkSync(path.join(repo, 'node_modules'), link);
      try {
        need(await run(node, [path.join(repo, 'node_modules/.bin/tsc'), '-p', path.join(exp, 'fleetd/tsconfig.build.json'), '--outDir', path.join(out, 'fleetd/dist')],
          { cwd: path.join(exp, 'fleetd'), env: sys, timeoutMs: BUILD_TIMEOUT_MS }), 'build', 'tsc');
      } finally {
        fs.unlinkSync(link);
      }
    });

    await phase('native', async () => {
      need(await run(node, [NODE_GYP, 'rebuild', '--nodedir=/usr'], { cwd: path.join(exp, 'fleetd'), env: sys, timeoutMs: BUILD_TIMEOUT_MS }), 'native', 'node-gyp rebuild');
      fs.mkdirSync(path.join(out, 'fleetd/build/Release'), { recursive: true });
      fs.copyFileSync(path.join(exp, 'fleetd/build/Release/fleet_native.node'), path.join(out, 'fleetd/build/Release/fleet_native.node'));
    });

    await phase('deps', async () => {
      for (const p of ['fleetd/assets', 'fleetd/bin', 'fleetd/package.json', 'mod', 'config.example', 'systemd']) fs.renameSync(path.join(exp, p), path.join(out, p));

      const nm = path.join(repo, 'node_modules');
      const ls = await run(node, [NPM, 'ls', '--omit=dev', '--parseable', '--all'], { cwd: repo, env: sys, timeoutMs: 120_000 });
      need(ls, 'deps', 'npm ls');
      const dirs = ls.stdout.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => path.resolve(repo, l))
        .filter((d) => d !== repo && d !== path.join(nm, 'fleetd') && d !== path.join(repo, 'fleetd')).sort();
      for (const d of dirs) {
        if (!d.startsWith(nm + path.sep)) throw new StageError('deps', `npm ls listed ${d}, outside ${nm}`);
        // Nested packages are listed (and copied) on their own; a package's test/ never ships (G533).
        fs.cpSync(d, path.join(out, 'node_modules', path.relative(nm, d)), {
          ...COPY, filter: (src) => !['node_modules', 'test'].includes(path.relative(d, src)),
        });
      }

      // The pins, as regular files (copyFile follows a link): claude, pi's release, fd (fdfind as fd) and rg.
      fs.mkdirSync(path.join(out, 'bin'));
      fs.copyFileSync(o.claudeFrom, path.join(out, 'bin/claude'), fs.constants.COPYFILE_FICLONE);
      fs.cpSync(o.piFrom, path.join(out, 'pi/install/releases', pi), COPY);
      fs.writeFileSync(path.join(out, 'pi/install/current-version'), `${pi}\n`);
      fs.mkdirSync(path.join(out, 'pi/bin'));
      fs.copyFileSync(fdPath, path.join(out, 'pi/bin/fd'), fs.constants.COPYFILE_FICLONE);
      fs.copyFileSync(rgPath, path.join(out, 'pi/bin/rg'), fs.constants.COPYFILE_FICLONE);
      for (const s of SHIMS) fs.symlinkSync(`../fleetd/bin/${s}`, path.join(out, 'bin', s));
    });

    const stagedAt = new Date();
    const manifest: ReleaseManifest = {
      version: releaseVersion(commit, stagedAt), commit, esa_commit: pins.esa_commit, claude, pi, fd, rg,
      node: nodeVersion, node_abi: nodeAbi, schema_version: SCHEMA_VERSION, staged_at: stagedAt.toISOString(),
    };
    fs.writeFileSync(path.join(out, 'RELEASE.json'), `${JSON.stringify(manifest, null, 2)}\n`);
    removeTree(exp);

    // `fleet` cannot read the owner's tree: every link relative and inside the release (G560). Run again after
    // validate, which runs claude on the staged mod (7c review).
    const realOut = fs.realpathSync(out);
    const checkLinks = (): void => {
      for (const e of walk(out).filter((x) => x.st.isSymbolicLink())) {
        const t = fs.readlinkSync(e.abs);
        // The kernel's resolution, a dangling link refused: a chain of links escapes where a lexical check (or JS
        // realpath, which collapses `link/..`) sees inside (7d review).
        let real = '';
        try { real = fs.realpathSync.native(e.abs); } catch { /* dangling or a loop: refused below */ }
        if (path.isAbsolute(t) || !real.startsWith(realOut + path.sep)) throw new StageError('link', `${e.rel} -> ${t} leaves the release or does not resolve`);
      }
    };
    checkLinks();

    await phase('validate', async () => {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-stage-validate-'));
      try {
        need(await run(path.join(out, 'bin/claude'), ['plugin', 'validate', path.join(out, 'mod')], {
          cwd: home, env: { HOME: home, CLAUDE_CONFIG_DIR: path.join(home, 'cc'), PATH: SYS_PATH }, timeoutMs: 120_000,
        }), 'validate', 'claude plugin validate');
      } finally {
        removeTree(home);
      }
    });
    checkLinks();

    const entries = walk(out);
    for (const e of entries) {
      if (!e.st.isFile()) continue;
      // shortcut: reads each file whole (the claude ELF is ~323 MiB); stream it if memory ever matters.
      const body = fs.readFileSync(e.abs);
      const hit = needles.find((n) => body.includes(n.bytes));
      if (hit) throw new StageError('secret', `${e.rel} holds ${hit.label}`);
    }

    for (const e of entries) {
      if (e.st.isSymbolicLink()) {
        if (gid !== undefined) fs.lchownSync(e.abs, -1, gid);
        continue;
      }
      fs.chmodSync(e.abs, e.st.isDirectory() || e.st.mode & 0o111 ? 0o750 : 0o640);
      if (gid !== undefined) fs.chownSync(e.abs, -1, gid);
    }
    return { dir: out, manifest };
  } catch (e) {
    // Any error, not only a StageError: a group-readable half-tree is never left behind (G559).
    try {
      removeTree(out);
    } catch (r) {
      if (e instanceof Error) e.message += `; removing ${out} also failed (${(r as NodeJS.ErrnoException).code ?? (r as Error).message})`;
    }
    throw e;
  }
}
