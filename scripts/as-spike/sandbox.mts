// A-S4: one `claude -p` inside fleetd's own net line (fleetd/src/sandbox/bwrap.ts netLine) in its own network
// namespace, its only route out fleetd's EgressProxy allowing the given hosts. Runs drive.mjs as the host, with the
// line as its wrap. The token goes in through bwrap's `--args 3`, never on a command line.
//
// usage (from fleetd/, Node 22 first on PATH): node --import tsx ../scripts/as-spike/sandbox.mts <spec.json>
//   spec: drive.mjs's fields plus { allow?: string[], roCwd?: boolean (default true) }
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EgressProxy, type Refusal } from '../../fleetd/src/egress/proxy.ts';
import { netLine } from '../../fleetd/src/sandbox/bwrap.ts';
import { realClock } from '../../fleetd/src/util/clock.ts';

const specPath = path.resolve(process.argv[2]!);
const spec = JSON.parse(fs.readFileSync(specPath, 'utf8'));
const home = os.homedir();
const logDir = spec.logDir ?? path.join(home, '.cache/fleet/spike/a-s-2026-11-04');
const runDir = path.join(logDir, spec.name);
fs.rmSync(runDir, { recursive: true, force: true });
const configDir = path.join(runDir, 'config');
const dbgDir = path.join(runDir, 'dbg');
const cwd = path.join(runDir, 'cwd');
for (const d of [configDir, dbgDir, cwd]) fs.mkdirSync(d, { recursive: true });
fs.writeFileSync(path.join(cwd, 'README'), 'read-only worktree stand-in\n');
if (spec.gitRepo) {
  // A committed repo as the read-only cwd, its .git inside it (bound read-only with it).
  const { execFileSync } = await import('node:child_process');
  const g = (...a: string[]) => execFileSync('git', ['-C', cwd, ...a], { env: { PATH: '/usr/bin:/bin', HOME: home } });
  g('init', '-q'); g('-c', 'user.name=spike', '-c', 'user.email=spike@invalid', 'add', '.');
  g('-c', 'user.name=spike', '-c', 'user.email=spike@invalid', 'commit', '-qm', 'spike');
}

const proxyRun = fs.mkdtempSync(path.join(os.tmpdir(), 'as4-'));
const refused: Refusal[] = [];
const proxy = new EgressProxy({ runDir: proxyRun, clock: realClock, log: (r) => refused.push(r) });
const box = await proxy.open(spec.name.replace(/[^a-z0-9-]/gi, '-'), spec.allow ?? ['api.anthropic.com:443']);

const claudeBin = fs.realpathSync(path.join(home, '.local/bin/claude'));
const env: Record<string, string> = {
  HOME: home, PATH: '/usr/bin:/bin', LANG: process.env.LANG ?? 'C.UTF-8', TERM: 'dumb',
  CLAUDE_CONFIG_DIR: configDir,
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', CLAUDE_CODE_DISABLE_BUNDLED_SKILLS: '1',
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1', CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1',
  CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS: '1', CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1',
  ...(spec.extraEnv ?? {}),
};
const roCwd = spec.roCwd ?? true;
const line = netLine({
  cwd, ro: [], rw: [], home, env, command: [claudeBin], proxySocket: box.socket, port: 47613,
  homeBinds: [
    { path: claudeBin, rw: false },
    { path: configDir, rw: true },
    { path: dbgDir, rw: true },
    { path: cwd, rw: !roCwd },
    ...((spec.extraHomeBinds ?? []) as string[]).map((p) => ({ path: p, rw: false })),
  ],
  masked: [path.join(home, '.config/fleet')],
});
// The token rides in through `--args 3`, placed just before the `--` that starts the forwarder.
const sep = line.indexOf('--', line.indexOf('--clearenv'));
const wrapped = ['/usr/bin/bwrap', ...line.slice(0, sep), '--args', '3', ...line.slice(sep, -1)];

const driveSpec = path.join(dbgDir, 'drive-spec.json');
fs.writeFileSync(driveSpec, JSON.stringify({ ...spec, logDir, keepRunDir: true, tokenViaFd3: true, wrap: wrapped,
  claudeBin, cwd }));
const child = spawn('/usr/bin/node', [path.join(import.meta.dirname, 'drive.mjs'), driveSpec],
  { stdio: ['ignore', 'pipe', 'inherit'] });
let out = '';
child.stdout.on('data', (d) => { out += d; });
child.on('exit', async () => {
  const leftover = await box.close();
  const summaryFile = path.join(runDir, 'summary.json');
  const summary = JSON.parse(fs.readFileSync(summaryFile, 'utf8'));
  summary.egress = { refused: refused.map((r) => ({ host: r.host, port: r.port, reason: r.reason })), close: leftover };
  fs.writeFileSync(summaryFile, JSON.stringify(summary, null, 1));
  fs.rmSync(proxyRun, { recursive: true, force: true });
  console.log(JSON.stringify(summary, null, 1));
});
