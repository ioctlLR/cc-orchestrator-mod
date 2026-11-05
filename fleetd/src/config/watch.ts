// watchConfig: a ConfigSource over a config dir (STEP-1-PLAN §2.2 ConfigSource, §3 Item 2 "2b"; G3).
// Loads synchronously, then watches the config dir and the directories the loader reads with fs.watch
// (one watcher per directory, re-synced on every event so a new projects/<source>/<org>/ is watched too;
// if the config dir does not exist yet, its parent is watched until it appears). Every event re-arms one
// debounce timer on deps.clock, but never past `maxWaitMs` after the first event of a burst, so steady
// writes cannot defer a reload forever. When the timer fires the whole tree is re-read. A file that is now
// bad keeps its last good entity (loadSnapshot's `prev`), and a reload in which no file the loader reads
// changed emits nothing. router.key, tokens/ and the like are never read; an event for them only arms
// the timer.

import { statSync, watch, type FSWatcher } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { Clock, TimerHandle } from '../util/clock.ts';
import { log } from '../util/log.ts';
import { listSubdirs, loadSnapshot, type LoadDeps } from './load.ts';
import type { ConfigSource, FleetConfig } from './types.ts';

const DEFAULT_DEBOUNCE_MS = 200;
const MAX_WAIT_FACTOR = 5;
const FLAT_DIRS = ['accounts', 'agents', 'templates', 'skills', 'prompts'];   // directories the loader lists (prompts: the haiku prompt, G522)
type Listener = (cfg: FleetConfig, changedFiles: string[]) => void;
export type WatchDeps = LoadDeps & { clock: Clock; debounceMs?: number; maxWaitMs?: number };

function inoOf(path: string): number | undefined {
	try { return statSync(path).ino; } catch { return undefined; }
}

export function watchConfig(dir: string, deps: WatchDeps): ConfigSource {
	const root = resolve(dir);
	const { clock } = deps;
	const debounceMs = deps.debounceMs ?? DEFAULT_DEBOUNCE_MS;
	const maxWaitMs = deps.maxWaitMs ?? debounceMs * MAX_WAIT_FACTOR;
	const loadDeps: LoadDeps = {
		users: deps.users, fleetUid: deps.fleetUid, dev: deps.dev,
		...(deps.validateTemplates ? { validateTemplates: deps.validateTemplates } : {}),
	};

	const initial = loadSnapshot(root, loadDeps);
	let current = initial.cfg;
	let texts = initial.texts;
	const listeners: Listener[] = [];
	const watchers = new Map<string, { w: FSWatcher; ino: number }>();   // absolute dir → watcher
	let timer: TimerHandle | undefined;
	let burstStart = 0;   // clock time of the first event of the pending burst
	let closed = false;

	/** The config dir and every directory the loader reads; just the parent while the config dir is missing. */
	function dirsToWatch(): string[] {
		if (inoOf(root) === undefined) return [dirname(root)];
		const out = [root, ...FLAT_DIRS.map((d) => join(root, d))];
		const walk = (rel: string): void => {
			out.push(join(root, rel));
			for (const d of listSubdirs(root, rel)) walk(`${rel}/${d}`);
		};
		walk('projects');
		return out;
	}

	function closeWatcher(path: string): void {
		const h = watchers.get(path);
		watchers.delete(path);
		try { h?.w.close(); } catch { /* already closed */ }
	}

	function addWatcher(path: string, ino: number): void {
		try {
			const w = watch(path, { persistent: false }, onEvent);
			w.on('error', (e) => { log('warn', 'config watcher error', { dir: path, error: e }); closeWatcher(path); });
			watchers.set(path, { w, ino });
		} catch (e) {
			log('warn', 'cannot watch config dir', { dir: path, error: e });
		}
	}

	/** Make the watcher set match the directories that exist now. */
	function sync(): void {
		if (closed) return;
		const want = new Set(dirsToWatch());
		for (const [path, h] of [...watchers]) {
			if (!want.has(path) || inoOf(path) !== h.ino) closeWatcher(path);
		}
		for (const path of want) {
			const ino = inoOf(path);
			if (!watchers.has(path) && ino !== undefined) addWatcher(path, ino);
		}
	}

	function onEvent(): void {
		if (closed) return;
		sync();
		const now = clock.now();
		if (timer !== undefined) clock.clearTimeout(timer);
		else burstStart = now;
		const delay = Math.min(debounceMs, Math.max(0, burstStart + maxWaitMs - now));
		timer = clock.setTimeout(reload, delay);
	}

	/** Re-read the tree; the files whose text differs from the last reload's (or appeared or vanished). */
	function reload(): void {
		timer = undefined;
		if (closed) return;
		let next;
		try {
			next = loadSnapshot(root, loadDeps, current);
		} catch (e) {
			log('error', 'config reload failed', { error: e });
			return;
		}
		const changed: string[] = [];
		for (const [rel, text] of next.texts) if (texts.get(rel) !== text) changed.push(rel);
		for (const rel of texts.keys()) if (!next.texts.has(rel)) changed.push(rel);
		sync();
		if (changed.length === 0) return;
		texts = next.texts;
		current = next.cfg;
		for (const fn of [...listeners]) {
			try { fn(current, [...changed]); } catch (e) { log('error', 'config change listener threw', { error: e }); }
		}
	}

	sync();

	return {
		current: () => current,
		on(ev, fn) {
			if (ev === 'change') listeners.push(fn);
		},
		close() {
			closed = true;
			if (timer !== undefined) { clock.clearTimeout(timer); timer = undefined; }
			for (const path of [...watchers.keys()]) closeWatcher(path);
		},
	};
}
