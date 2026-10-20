// Path helpers for the policy evaluator (STEP-1-PLAN §2.5, §3 5a "paths", G16, G17).
//
// defaultRealpath is CallContext.realpath's default: kernel-order resolution, symlinks
// followed component by component before a later `..` applies; at the first missing
// component the rest is appended lexically (the nearest existing ancestor); a dangling
// link resolves to its target; a symlink loop throws. staticPrefix gives a glob
// pattern's leading non-glob components (G17). matchExecutableConfig is G16: an entry
// ending in `/` matches that directory at any depth, any other entry a file of that
// name (or trailing component sequence) at any depth; case-sensitive.

import { lstatSync, readlinkSync } from 'node:fs';

const GLOB_CHARS = new Set(['*', '?', '[', '{']);

/** Kernel-order realpath: nearest existing ancestor, dangling links followed, `..` after symlinks. */
export function defaultRealpath(input: string): string {
	if (!input.startsWith('/')) throw new Error(`defaultRealpath wants an absolute path: ${input}`);
	let todo = input.split('/').filter((c) => c !== '' && c !== '.');
	let cur: string[] = [];
	let missing = false;
	let hops = 0;
	const exists = (p: string): boolean => {
		try {
			lstatSync(p);
			return true;
		} catch {
			return false;
		}
	};
	while (todo.length > 0) {
		const c = todo.shift() as string;
		if (c === '..') {
			cur.pop();
			missing = !exists('/' + cur.join('/'));
			continue;
		}
		const next = '/' + [...cur, c].join('/');
		if (!missing) {
			let link = false;
			try {
				link = lstatSync(next).isSymbolicLink();
			} catch {
				missing = true;
			}
			if (link) {
				if (++hops > 40) throw Object.assign(new Error(`ELOOP: ${input}`), { code: 'ELOOP' });
				const target = readlinkSync(next);
				if (target.startsWith('/')) cur = [];
				todo = [...target.split('/').filter((x) => x !== '' && x !== '.'), ...todo];
				continue;
			}
		}
		cur.push(c);
	}
	return '/' + cur.join('/');
}

/**
 * The leading `/`-separated components holding no glob metacharacter (`*?[{`), joined
 * with `/`; '' when the first component is a glob; '/' for `/**`; the whole pattern
 * when it has no glob.
 */
export function staticPrefix(pattern: string): string {
	const lead = pattern.startsWith('/') ? '/' : '';
	const parts = pattern.split('/');
	if (lead !== '') parts.shift();   // drop the empty first component of an absolute pattern
	const prefix: string[] = [];
	for (const p of parts) {
		if (p === '' || p === '.' || [...p].some((ch) => GLOB_CHARS.has(ch))) break;
		prefix.push(p);
	}
	if (prefix.length === parts.length) return pattern;   // no glob at all
	if (prefix.length === 0) return lead;                 // '/' for `/**`, '' for `**/x`
	return lead + prefix.join('/');
}

/**
 * G16: an entry ending in `/` matches when the path has that directory (one or more
 * components) at any depth; another entry matches a file of that name (or that trailing
 * component sequence, e.g. `.cargo/config.toml`) at any depth. Returns the entry,
 * case-sensitive; null when none matches.
 */
export function matchExecutableConfig(relPath: string, entries: string[]): string | null {
	const path = relPath.split('/').filter((c) => c !== '' && c !== '.');
	for (const entry of entries) {
		const e = entry.split('/').filter((c) => c !== '' && c !== '.');
		if (e.length === 0) continue;
		if (entry.endsWith('/')) {
			// The directory at any depth, with at least one component after it.
			const n = e.length;
			for (let i = 0; i + n < path.length; i++) {
				if (path.slice(i, i + n).join('/') === e.join('/')) return entry;
			}
		} else if (path.length >= e.length && path.slice(path.length - e.length).join('/') === e.join('/')) {
			return entry;
		}
	}
	return null;
}
