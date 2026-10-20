// Vendors external-subagents (ESA) into node_modules from a named commit, never from ESA's working tree, which
// is someone else's work in progress (STEP-2-PLAN §3 0a, G36). ESA's sandbox hides HOME, so npm's `file:`
// symlink to ../external-subagents is dead inside a local-model job; the repo's root node_modules is bound in.
//
//   node scripts/vendor-esa.mjs [--src <ESA repo>] [--dest <dir>] [--commit <rev>]
//
// Defaults derive from this script's location: <root> = its parent directory; src = <root>/../external-subagents,
// dest = <root>/node_modules/external-subagents, commit = <root>/package.json `config.esa_commit` (the pin).
//
// Steps: resolve the rev to a commit and read the source's status (read-only git, no optional locks); export the
// commit with `git archive` into a fresh dir under $TMPDIR; build it there with its own `npm run build` (the
// source's node_modules, when present, is made visible by a symlink; nothing enforces that the build leaves it
// alone, ESA's tsc config happens not to write there); copy package.json, dist/,
// extensions/, assets/ and test/fake-router.ts into a staging dir beside dest, add VENDORED.json, then swap the
// staging dir in by rename. The temp dir and any staging or old copy are removed, success or failure.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";

const root = path.resolve(import.meta.dirname, "..");
const NAME = "vendor-esa";

class Fail extends Error {}

function fail(msg) {
	throw new Fail(msg);
}

function readPin() {
	const file = path.join(root, "package.json");
	let pkg;
	try {
		pkg = JSON.parse(fs.readFileSync(file, "utf8"));
	} catch (e) {
		fail(`cannot read ${file}: ${e.message}`);
	}
	const c = pkg?.config?.esa_commit;
	if (typeof c !== "string" || !/^[0-9a-f]{40}$/.test(c)) fail(`${file} has no config.esa_commit (a full 40-hex ESA commit id)`);
	return c;
}

/**
 * An environment without npm's lifecycle variables or git's repo variables (GIT_DIR, GIT_INDEX_FILE, ... set when
 * npm runs from a git hook), so a child npm or git resolves nothing from an outer run.
 */
function cleanEnv(extra = {}) {
	const env = {};
	for (const [k, v] of Object.entries(process.env))
		if (!k.startsWith("npm_") && !k.startsWith("GIT_") && k !== "INIT_CWD") env[k] = v;
	return { ...env, ...extra };
}

/** Read-only git in the source repo: no optional locks, so a status never refreshes (rewrites) the index. */
function git(src, args, opts = {}) {
	return spawnSync("git", ["--no-optional-locks", "-C", src, ...args], {
		encoding: "utf8",
		env: cleanEnv({ GIT_OPTIONAL_LOCKS: "0" }),
		maxBuffer: 64 * 1024 * 1024,
		...opts,
	});
}

function run(cmd, args, opts) {
	const r = spawnSync(cmd, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, ...opts });
	if (r.error) fail(`${cmd} ${args.join(" ")}: ${r.error.message}`);
	if (r.status !== 0) {
		fail(`${cmd} ${args.join(" ")} failed (exit ${r.status ?? r.signal})\n${r.stdout ?? ""}${r.stderr ?? ""}`.trimEnd());
	}
	return r;
}

function lstatOrNull(p) {
	try {
		return fs.lstatSync(p);
	} catch (e) {
		if (e.code === "ENOENT") return null;
		throw e;
	}
}

/** Removes a tree, first making its directories owner-writable; a symlink is unlinked, never followed. */
function removeTree(p) {
	const st = lstatOrNull(p);
	if (!st) return;
	if (!st.isDirectory()) {
		fs.unlinkSync(p);
		return;
	}
	const writable = (d) => {
		try {
			fs.chmodSync(d, 0o700);
		} catch {
			return;
		}
		for (const e of fs.readdirSync(d, { withFileTypes: true })) if (e.isDirectory()) writable(path.join(d, e.name));
	};
	writable(p);
	fs.rmSync(p, { recursive: true, force: true });
}

// Paths to remove on exit, success or failure (main is synchronous: a signal reaches the child, whose failure
// takes the catch path). The build dir's node_modules symlink is unlinked first.
const cleanup = new Set();

function cleanupAll() {
	for (const p of [...cleanup].reverse()) {
		try {
			removeTree(p);
		} catch (e) {
			console.error(`${NAME}: could not remove ${p}: ${e.message}`);
		}
		cleanup.delete(p);
	}
}

/**
 * Undo a run killed between its two renames: with dest gone and an old copy aside, put the newest old copy back;
 * then remove every stale staging or old sibling of dest.
 */
function recoverSiblings(parent, dest) {
	const base = path.basename(dest);
	const stale = fs.readdirSync(parent).filter((n) => n.startsWith(`.${base}.staging-`) || n.startsWith(`.${base}.old-`));
	const olds = stale.filter((n) => n.startsWith(`.${base}.old-`)).sort((x, y) => Number(x.split("-").pop()) - Number(y.split("-").pop())); // .old-<pid>-<ms>
	if (!lstatOrNull(dest) && olds.length > 0) {
		const last = olds.pop();
		fs.renameSync(path.join(parent, last), dest);
		console.error(`${NAME}: restored ${dest} from ${last} (a previous run was killed mid-swap)`);
		stale.splice(stale.indexOf(last), 1);
	}
	for (const n of stale) removeTree(path.join(parent, n));
}

function main() {
	const { values } = parseArgs({
		options: { src: { type: "string" }, dest: { type: "string" }, commit: { type: "string" } },
		strict: true,
	});
	const src = path.resolve(values.src ?? path.join(root, "..", "external-subagents"));
	const dest = path.resolve(values.dest ?? path.join(root, "node_modules", "external-subagents"));
	const rev = values.commit ?? readPin();

	if (!fs.existsSync(src)) fail(`ESA's repo is not at ${src}`);

	// 1. Resolve the rev, and read the source's state (both read-only, before anything is created).
	const rp = git(src, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${rev}^{commit}`]);
	if (rp.error) fail(`git rev-parse in ${src}: ${rp.error.message}`);
	const commit = rp.status === 0 ? rp.stdout.trim() : "";
	if (!/^[0-9a-f]{40}$/.test(commit)) fail(`'${rev}' is not a commit in ${src}${rp.stderr ? `: ${rp.stderr.trim()}` : ""}`);
	const st = git(src, ["status", "--porcelain"]);
	if (st.error || st.status !== 0) fail(`git status in ${src} failed: ${st.error?.message ?? st.stderr.trim()}`);
	const changes = st.stdout.split("\n").filter(Boolean);
	const sourceDirty = changes.length > 0;
	if (sourceDirty) {
		const shown = changes.slice(0, 10).map((l) => `  ${l}`).join("\n");
		const more = changes.length > 10 ? `\n  ... ${changes.length - 10} more` : "";
		console.error(
			`${NAME}: warning: ${src} has uncommitted changes; they are not vendored (the copy is commit ${commit.slice(0, 12)}):\n${shown}${more}`,
		);
	}

	// 2. Export the commit into a fresh dir under $TMPDIR.
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `${NAME}-`));
	cleanup.add(tmp);
	const exp = path.join(tmp, "export");
	fs.mkdirSync(exp);
	const tar = path.join(tmp, "commit.tar");
	const ar = git(src, ["archive", "--format=tar", `--output=${tar}`, commit]);
	if (ar.error || ar.status !== 0) fail(`git archive ${commit} in ${src} failed: ${ar.error?.message ?? ar.stderr.trim()}`);
	run("tar", ["-xf", tar, "-C", exp], { env: cleanEnv() });
	fs.unlinkSync(tar);

	// 3. Build there. The source's node_modules (ESA's build tools) is made visible by a symlink, never written.
	const srcModules = path.join(src, "node_modules");
	const expModules = path.join(exp, "node_modules");
	if (fs.existsSync(srcModules) && !lstatOrNull(expModules)) {
		fs.symlinkSync(srcModules, expModules, "dir");
		cleanup.add(expModules); // removed (unlinked) before the temp dir
	}
	run("npm", ["run", "build"], { cwd: exp, env: cleanEnv() });
	if (cleanup.has(expModules)) {
		fs.unlinkSync(expModules);
		cleanup.delete(expModules);
	}

	const parts = ["package.json", "dist", "extensions", "assets", path.join("test", "fake-router.ts")];
	for (const p of parts) if (!fs.existsSync(path.join(exp, p))) fail(`commit ${commit} has no ${p} after its build`);

	// 4. Assemble the copy in a staging dir beside dest (same device, so the swap is a rename).
	const parent = path.dirname(dest);
	fs.mkdirSync(parent, { recursive: true });
	recoverSiblings(parent, dest);
	const staging = fs.mkdtempSync(path.join(parent, `.${path.basename(dest)}.staging-`));
	cleanup.add(staging);
	fs.chmodSync(staging, 0o755); // mkdtemp makes it 0700; the package is an ordinary directory
	for (const p of parts) {
		fs.mkdirSync(path.dirname(path.join(staging, p)), { recursive: true });
		fs.cpSync(path.join(exp, p), path.join(staging, p), { recursive: true, errorOnExist: true, force: false });
	}
	const at = new Date().toISOString();
	fs.writeFileSync(
		path.join(staging, "VENDORED.json"),
		`${JSON.stringify({ commit, dirty: false, at, source_dirty: sourceDirty }, null, 2)}\n`,
	);

	// 5. Swap it in. npm's `file:` symlink is unlinked, never written through; an old copy is renamed aside, then
	// removed; if the swap fails the old copy is put back.
	const old = lstatOrNull(dest);
	if (old && !old.isDirectory()) {
		fs.unlinkSync(dest);
		fs.renameSync(staging, dest);
	} else if (old) {
		const aside = path.join(parent, `.${path.basename(dest)}.old-${process.pid}-${Date.now()}`);
		fs.renameSync(dest, aside);
		try {
			fs.renameSync(staging, dest);
		} catch (e) {
			fs.renameSync(aside, dest);
			throw e;
		}
		cleanup.add(aside);
	} else {
		fs.renameSync(staging, dest);
	}
	cleanup.delete(staging);
	cleanupAll();
	console.log(`${NAME}: vendored ${src} at ${commit} into ${dest} (source_dirty: ${sourceDirty})`);
}

try {
	main();
} catch (e) {
	cleanupAll();
	console.error(`${NAME}: ${e instanceof Fail ? e.message : (e?.stack ?? String(e))}`);
	process.exit(1);
}
