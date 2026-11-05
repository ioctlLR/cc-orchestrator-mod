// The places in fleet's home that no bind may expose (STEP-7-PLAN §6 G544, extended by G567 and G568): the one list
// that schemas.ts's home_binds check, tools.ts's toolBinds, the EsaBackend's launch check and bwrap.ts's validate use.

import fs from 'node:fs';
import path from 'node:path';

/** Refused with their descendants and their ancestors. */
const PLACES = ['.ssh', '.gnupg', '.config', '.claude', '.pi', '.aws', '.kube', '.docker', 'run', 'logins', 'projects',
  '.cache/fleet', '.local/share/fleet', '.claude.json', '.local/share/keyrings', '.vault-token', '.yarnrc.yml', '.gitconfig',
  '.cargo/config.toml', '.password-store', '.m2/settings.xml', '.gradle/gradle.properties', '.terraform.d'];
/** Refused exactly: what is under them is a toolchain's (.cargo/bin, .local/share/uv/python). */
const EXACT = ['.cargo', '.local/share/uv'];
/** Refused as a path's last segment, anywhere. */
const NAMES = ['credentials', 'credentials.toml', '.npmrc', '.netrc', '.git-credentials', '.pypirc'];
/** G567: the toolchains, refused writable with their descendants and their ancestors. */
const TOOLCHAINS = ['.local/bin', '.local/lib', '.cargo/bin', '.rustup', '.local/share/uv/python'];

/** `rel` (relative to home, `/`-separated, empty and `.` segments ignored) → the place it would expose, or undefined.
 * The empty path is home itself. */
export function homePlaceRefusal(rel: string, o: { writable?: boolean } = {}): string | undefined {
  const r = rel.split('/').filter((s) => s !== '' && s !== '.').join('/');
  if (r === '') return 'home';
  if (r.startsWith('.claude.json')) return '.claude.json*';   // its backups too (.claude.json.backup)
  for (const pl of o.writable === true ? [...PLACES, ...TOOLCHAINS] : PLACES) {
    if (r === pl || r.startsWith(`${pl}/`)) return pl;
    if (pl.startsWith(`${r}/`)) return r;   // an ancestor shows the place
  }
  if (EXACT.includes(r)) return r;
  const last = r.split('/').at(-1)!;
  return NAMES.includes(last) ? last : undefined;
}

/** `p` with every link resolved; an absent tail resolved through its nearest existing ancestor (a dangling link
 * followed to its target), so a bind ESA would create cannot land in a refused place. Throws, with the reason, on
 * a link loop or any error other than a missing path (EACCES: what is there cannot be judged). */
export function resolveBind(p: string): string {
  let head = path.resolve(p);
  const tail: string[] = [];
  for (let hops = 0; hops < 40; hops++) {
    try {
      return path.join(fs.realpathSync(head), ...tail);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw new Error(`${p} cannot be resolved (${code ?? String(e)})`);
    }
    let link: string | undefined;
    try { link = fs.readlinkSync(head); } catch { /* absent, or not a link */ }
    if (link !== undefined) {
      head = path.resolve(path.dirname(head), link);
      continue;
    }
    const up = path.dirname(head);
    if (up === head) return path.join(head, ...tail);
    tail.unshift(path.basename(head));
    head = up;
  }
  throw new Error(`${p} cannot be resolved (too many links)`);
}

/** Why a bind of absolute `p` under `realHome` is refused, judged by resolveBind's path, or undefined. */
export function bindRefusal(realHome: string, p: string, o: { writable?: boolean } = {}): string | undefined {
  let r: string;
  try { r = resolveBind(p); } catch (e) { return (e as Error).message; }
  const rel = path.relative(realHome, r);
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return `it resolves to ${r}, outside home`;
  const place = homePlaceRefusal(rel.split(path.sep).join('/'), o);
  return place === undefined ? undefined : `it resolves to ${r}, which would expose ${place}`;
}
