// names: the rules for a project key's parts and a branch name (2a; G33). Shared by the owner's side
// (checkout.ts, `fleet project add`) and fleetd's (project-create.ts, the `git_stream` key), so both
// refuse the same names. Pure.

/** The config loader's name rule (load.ts STEM), minus names it skips (a leading '.') and '.'/'..'. */
const PART = /^[A-Za-z0-9._-]+$/;

/** The project sources `fleet project add` creates. */
export const SOURCES = ['local', 'GitHub'] as const;
export type Source = typeof SOURCES[number];

/** Why `v` is not a valid key part, or undefined when it is. */
export function partProblem(what: string, v: string): string | undefined {
  if (!PART.test(v) || v.startsWith('.') || v.startsWith('-')) {
    return `${what} ${JSON.stringify(v)} is not a valid name (letters, digits, '.', '_' and '-' only, not starting with '.' or '-')`;
  }
  return undefined;
}

/** A repo part: also not ending in `.merge`, or `<repo>.json` would be read as a merge file (load.ts MERGE_SUFFIX). */
export function repoProblem(what: string, v: string): string | undefined {
  const p = partProblem(what, v);
  if (p !== undefined) return p;
  if (v.endsWith('.merge')) return `${what} ${JSON.stringify(v)} is not a valid name: it may not end in '.merge'`;
  return undefined;
}

/** Throws an Error naming the problem when `v` is not a valid key part. */
export function checkPart(what: string, v: string): void {
  const p = partProblem(what, v);
  if (p !== undefined) throw new Error(p);
}

/** Throws an Error naming the problem when `v` is not a valid repo part. */
export function checkRepo(what: string, v: string): void {
  const p = repoProblem(what, v);
  if (p !== undefined) throw new Error(p);
}

/**
 * Why `b` is not a branch name `git check-ref-format --branch` would accept, or undefined. The rules
 * of git-check-ref-format(1) applied to `refs/heads/<b>`, plus --branch's own: no leading '-', not
 * `HEAD`. `@{-N}` shorthands are refused too (they name another branch, not this one).
 */
export function branchProblem(b: string): string | undefined {
  const bad = (why: string) => `branch ${JSON.stringify(b)} is not a valid branch name: ${why}`;
  if (b === '') return bad('it is empty');
  if (b.startsWith('-')) return bad("it starts with '-'");
  if (b === 'HEAD' || b === '@') return bad(`${b} is reserved`);
  if (/[\x00-\x20\x7f~^:?*[\\]/.test(b)) return bad("it holds a space, a control character or one of ~ ^ : ? * [ \\");
  if (b.includes('..')) return bad("it holds '..'");
  if (b.includes('@{')) return bad("it holds '@{'");
  if (b.startsWith('/') || b.endsWith('/') || b.includes('//')) return bad("it has an empty component ('/' at an end, or '//')");
  if (b.endsWith('.')) return bad("it ends with '.'");
  for (const c of b.split('/')) {
    if (c.startsWith('.')) return bad("a component starts with '.'");
    if (c.endsWith('.lock')) return bad("a component ends with '.lock'");
  }
  return undefined;
}
