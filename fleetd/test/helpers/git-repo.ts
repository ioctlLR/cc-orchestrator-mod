// git-repo: real git repos for the git tests (STEP-2-PLAN §3 2a). Everything here runs git with the
// test's own isolated environment (no system or global config, a fixed identity), never fleetd's
// runner, so a test's setup and its "control" runs (a planted hook does fire under plain git) do not
// depend on the code under test.

import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

/** The environment the helpers run git under: no system or global config, a fixed identity. */
export function testGitEnv(): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: '/nonexistent-git-test-home',
    LANG: 'C',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_NAME: 'Test Author',
    GIT_AUTHOR_EMAIL: 'author@test.invalid',
    GIT_COMMITTER_NAME: 'Test Author',
    GIT_COMMITTER_EMAIL: 'author@test.invalid',
  };
}

export interface GitRun { status: number | null; stdout: string; stderr: string }

/** Runs `git <args>` in `cwd` under the test env (plus `extra`); never throws. */
export function gitTry(cwd: string, args: string[], extra: NodeJS.ProcessEnv = {}): GitRun {
  const r = spawnSync('git', args, { cwd, env: { ...testGitEnv(), ...extra }, encoding: 'utf8', timeout: 30_000 });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

/**
 * gitTry without blocking the event loop: for controls against a server in the test's own process
 * (a spawnSync'd git would wait on a server that cannot answer). Never rejects; killed after 30 s.
 */
export function gitAsync(cwd: string, args: string[], extra: NodeJS.ProcessEnv = {}): Promise<GitRun> {
  return new Promise((resolve) => {
    const c = spawn('git', args, { cwd, env: { ...testGitEnv(), ...extra }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    c.stdout.on('data', (d) => (stdout += d));
    c.stderr.on('data', (d) => (stderr += d));
    const killer = setTimeout(() => c.kill('SIGKILL'), 30_000);
    c.on('close', (status) => {
      clearTimeout(killer);
      resolve({ status, stdout, stderr });
    });
  });
}

/** Runs `git <args>` in `cwd` under the test env; throws with stderr on a non-zero exit; returns trimmed stdout. */
export function sh(cwd: string, args: string[], extra: NodeJS.ProcessEnv = {}): string {
  const r = gitTry(cwd, args, extra);
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} (in ${cwd}) exited ${r.status}: ${r.stderr}`);
  return r.stdout.trim();
}

/** Writes `files` (relative path → content) into `dir`, then `git add -A` and a commit; returns the new HEAD. */
export function commit(dir: string, files: Record<string, string>, message = 'change'): string {
  for (const [rel, body] of Object.entries(files)) {
    const p = path.join(dir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, body);
  }
  sh(dir, ['add', '-A']);
  sh(dir, ['commit', '-q', '--allow-empty', '-m', message]);
  return sh(dir, ['rev-parse', 'HEAD']);
}

/**
 * scaf: a non-bare repo at `dir` (created) on `branch` (default main) with one commit of `files`.
 * `origin`, when given, is set as remote.origin.url (nothing is fetched). `objectFormat` sha256 makes a
 * sha256 repo (`extensions.objectformat=sha256`, `core.repositoryformatversion=1`).
 */
export function scaf(dir: string, o: { branch?: string; files?: Record<string, string>; origin?: string; objectFormat?: 'sha1' | 'sha256' } = {}): { dir: string; gitDir: string; head: string } {
  fs.mkdirSync(dir, { recursive: true });
  sh(dir, ['init', '-q', '-b', o.branch ?? 'main', ...(o.objectFormat ? [`--object-format=${o.objectFormat}`] : [])]);
  const head = commit(dir, o.files ?? { 'README.md': 'hello\n' }, 'first');
  if (o.origin !== undefined) sh(dir, ['remote', 'add', 'origin', o.origin]);
  return { dir, gitDir: path.join(dir, '.git'), head };
}

/** A bare repo at `dir` (created). */
export function bareRepo(dir: string): string {
  fs.mkdirSync(dir, { recursive: true });
  sh(dir, ['init', '-q', '--bare', '-b', 'main']);
  return dir;
}

/** A shell script at `file` that appends `tag` to `marker` and exits `code`; returns `file`. */
export function markerScript(file: string, marker: string, tag: string, code = 0): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const q = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
  fs.writeFileSync(file, `#!/bin/sh\necho ${q(tag)} >> ${q(marker)}\nexit ${code}\n`, { mode: 0o755 });
  fs.chmodSync(file, 0o755);
  return file;
}

/** A credential helper at `file` that appends `tag` to `marker` and answers `username=<tag>`, `password=<tag>-secret`. */
export function credScript(file: string, marker: string, tag: string): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const q = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
  fs.writeFileSync(file, `#!/bin/sh\necho ${q(tag)} >> ${q(marker)}\necho ${q(`username=${tag}`)}\necho ${q(`password=${tag}-secret`)}\n`, { mode: 0o755 });
  fs.chmodSync(file, 0o755);
  return file;
}

/** Plants hook `name` in `<hooksDir>` writing `name` to `marker`. */
export function plantHook(hooksDir: string, name: string, marker: string): string {
  return markerScript(path.join(hooksDir, name), marker, name);
}

/** The marker's lines ([] when it was never written). */
export function markerLines(marker: string): string[] {
  try {
    return fs.readFileSync(marker, 'utf8').split('\n').filter(Boolean);
  } catch {
    return [];
  }
}
