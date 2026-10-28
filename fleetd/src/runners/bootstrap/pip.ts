// The pip driver (STEP-2-PLAN §3 6b; DESIGN §4 Bootstrap "pip, where a repo uses it, runs with
// --only-binary=:all:", "Policy comes from fleetd", "Caches"; G49). The rules are pinned in
// test/runners/bootstrap/pip.test.ts. Wheels only (`pip download` of an sdist runs its backend); no pip.conf
// of any level (PIP_CONFIG_FILE=/dev/null); requirements.txt options that change where pip looks or what it
// builds are findings, since a requirements file's options apply as if given on the command line. Every
// python runs isolated (`-I`, ruled 2026-10-28): `-m` would otherwise put the cwd, the worktree, first on
// sys.path, so a repo's pip.py or venv.py would run in place of the module (the fetch with the network open).

import fs from 'node:fs';
import path from 'node:path';
import type { EcoCtx, Ecosystem, PolicyFinding, Step } from './eco.ts';
import { readText } from './util.ts';

const PYPI = 'https://pypi.org/simple';
const ENV = { PIP_CONFIG_FILE: '/dev/null', PIP_DISABLE_PIP_VERSION_CHECK: '1', PIP_NO_INPUT: '1' };

function python(c: EcoCtx): string {
  if (c.tools.python === undefined) throw new Error('pip: the fleet has no python');
  return c.tools.python;
}
const reqFile = (c: EcoCtx) => path.join(c.worktree, 'requirements.txt');

/** pip's COMMENT_RE as re.match uses it: a line that is a comment (it never continues). */
const COMMENT_LINE = /^\s*#/;
const COMMENT = /(^|\s+)#.*$/;

/**
 * requirements.txt's logical lines, as pip's join_lines then ignore_comments make them: a line ending in `\`
 * joins the next unless it is a comment line, and a comment line ends a join; comments are cut after.
 */
function logicalLines(text: string): string[] {
  const out: string[] = [];
  let acc: string | undefined;
  for (const raw of text.split('\n')) {
    const l = raw.replace(/\r$/, '');
    if (!l.endsWith('\\') || COMMENT_LINE.test(l)) {
      const x = COMMENT_LINE.test(l) ? ` ${l}` : l;
      if (acc !== undefined) { out.push(acc + x); acc = undefined; } else out.push(x);
    } else {
      acc = (acc ?? '') + l.replace(/^\\+|\\+$/g, '');
    }
  }
  if (acc !== undefined) out.push(acc);
  return out.map((l) => l.replace(COMMENT, '').trim()).filter(Boolean);
}

/** An option line's name, exactly as written (`--k=v`, `--k v`, `-kv`, `-k v`). */
function optionName(line: string): string {
  const long = /^--[^\s=]*/.exec(line);
  if (line.startsWith('--') && long) return long[0];
  return line.slice(0, 2);
}
const optionValue = (line: string, name: string) => line.slice(name.length).replace(/^[=\s]+/, '').trim();

/** Options that change nothing fleetd relies on; any other option line is refused (deny by default: pip
 * also takes abbreviations, so nothing is matched loosely). */
const HARMLESS = new Set(['--hash', '--pre', '--prefer-binary', '--require-hashes']);
const INDEX = new Set(['-i', '--index-url', '--extra-index-url', '-f', '--find-links', '--trusted-host']);
const EDITABLE = new Set(['-e', '--editable']);
const ARCHIVE = /\.(whl|zip|tar|tar\.gz|tgz|tar\.bz2|tbz|tar\.xz|txz|tar\.lz|tlz)$/i;

/**
 * What one requirement (or an editable's target) is: a VCS URL, a direct URL, a local path (any, inside the
 * worktree or not: installing it runs its setup.py at the fetch), or a registry name.
 */
function target(c: EcoCtx, spec: string, line: string): PolicyFinding | undefined {
  const at = /^([A-Za-z0-9][A-Za-z0-9._-]*(?:\[[^\]]*\])?)\s*@\s*(\S+)/.exec(spec);
  const name = at?.[1]?.replace(/\[.*$/, '');
  const ref = (at?.[2] ?? spec.split(/[\s;]/)[0]!).trim();
  const pkg = name ?? (/#egg=([A-Za-z0-9._-]+)/.exec(ref)?.[1]) ?? ref;
  if (/^(git|hg|svn|bzr)\+/.test(ref)) return { kind: 'git', package: pkg, detail: `${line}: a VCS requirement` };
  if (/^https?:\/\//.test(ref)) return { kind: 'url', package: pkg, detail: `${line}: a direct URL` };
  const bare = ref.replace(/(\[[^\]]*\])?([<>=!~;].*)?$/, '');
  let exists = false;
  try {
    fs.lstatSync(path.resolve(c.worktree, bare));
    exists = bare !== '';
  } catch {
    exists = false;
  }
  if (at !== null || /^(file:|\.|\/|~)/.test(ref) || ref.includes('/') || ARCHIVE.test(bare) || exists) {
    return { kind: 'path', package: pkg, detail: `${line}: a local path or file (installing it runs its own build at the fetch)` };
  }
  return undefined;
}

export const pip: Ecosystem = {
  name: 'pip',
  allow: ['pypi.org:443', 'files.pythonhosted.org:443'],
  inputs: ['requirements.txt'],
  lockfiles: [],
  tools: ['python'],

  detect: (wt) => fs.existsSync(path.join(wt, 'requirements.txt')),

  // Nothing resolves before the fetch: `pip download` of an sdist would run its backend.
  resolve: () => [],

  fetch: (c): Step[] => [{
    name: 'fetch', env: { ...ENV },
    argv: [python(c), '-I', '-m', 'pip', 'download', '--dest', c.cache, '--index-url', PYPI, '--only-binary', ':all:', '-r', reqFile(c)],
  }],

  build(c) {
    const venv = path.join(c.worktree, '.venv');
    return [
      { name: 'build-venv', argv: [python(c), '-I', '-m', 'venv', venv], env: { ...ENV } },
      {
        name: 'build', env: { ...ENV },
        argv: [path.join(venv, 'bin', 'python'), '-I', '-m', 'pip', 'install', '--no-index', '--find-links', c.cache, '--only-binary', ':all:', '-r', reqFile(c)],
      },
    ];
  },

  readOnlyCache: (c) => ({ tmpfs: [], ro: [c.cache] }),

  async policy(c) {
    const text = readText(reqFile(c));
    if (text === undefined) return [];
    const out: PolicyFinding[] = [];
    for (const line of logicalLines(text)) {
      // pip expands `${VAR}` in a requirements line: what it means depends on an env fleetd does not read.
      if (line.includes('${')) {
        out.push({ kind: 'option', package: line, detail: `${line}: pip expands environment variables here` });
        continue;
      }
      if (!line.startsWith('-')) {
        // A requirement, then its own options from the first `-` token on (pip's break_args_options).
        const toks = line.split(/\s+/);
        const k = toks.findIndex((t) => t.startsWith('-'));
        const req = (k < 0 ? toks : toks.slice(0, k)).join(' ');
        const f = target(c, req, line);
        if (f) out.push(f);
        if (k >= 0) {
          for (let i = k; i < toks.length; i++) {
            const t = toks[i]!;
            if (!t.startsWith('-')) continue;
            if (t.startsWith('--hash=')) continue;
            if (t === '--hash') { i++; continue; }
            out.push({ kind: 'option', package: line, detail: `${line}: the requirement option ${t} is not one fleetd allows` });
          }
        }
        continue;
      }
      const name = optionName(line);
      const value = optionValue(line, name);
      if (HARMLESS.has(name)) continue;
      if (INDEX.has(name)) out.push({ kind: 'index', package: value || name, detail: `${line}: the file names where pip looks` });
      else if (EDITABLE.has(name)) out.push(target(c, value, line) ?? { kind: 'path', package: value || name, detail: `${line}: an editable install` });
      else out.push({ kind: 'option', package: line, detail: `${line}: an option fleetd does not allow in a requirements file (-r/-c includes, --no-binary, abbreviations and the rest)` });
    }
    return out;
  },
};
