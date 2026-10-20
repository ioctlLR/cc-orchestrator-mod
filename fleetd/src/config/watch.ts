// watchConfig: a ConfigSource over a config dir (STEP-1-PLAN §2.2 ConfigSource, §3 Item 2 "2b"; G3).
// Loads synchronously, then watches the config dir and the directories the loader reads with fs.watch
// (one watcher per directory, re-synced on every event so a new projects/<source>/<org>/ is watched too).
// Every event re-arms one debounce timer on deps.clock; when it fires the whole tree is re-read. A file
// that is now bad keeps its last good entity (loadSnapshot's `prev`), and a reload in which no file the
// loader reads changed emits nothing. router.key, tokens/ and the like are never read; an event for them
// only arms the timer.

import { statSync, watch, readdirSync, type FSWatcher } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Clock, TimerHandle } from '../util/clock.ts';
import { log } from '../util/log.ts';
import { loadSnapshot, type LoadDeps } from './load.ts';
import type { ConfigSource, FleetConfig } from './types.ts';

const DEFAULT_DEBOUNCE_MS = 200;
const FLAT_DIRS = ['accounts', 'agents', 'templates', 'skills'];   // directories the loader lists
type Listener = (cfg: FleetConfig, changedFiles: string[]) => void;

export function watchConfig(dir: string, deps: LoadDeps & { clock: Clock; debounceMs?: number }): ConfigSource {
	const root = resolve(dir);
	const { clock } = deps;
	const debounceMs = deps.debounceMs ?? DEFAULT_DEBOUNCE_MS;
	const loadDeps: LoadDeps = { users: deps.users, fleetUid: deps.fleetUid, dev: deps.dev, ...(deps.validateTemplates ? { validateTemplates: deps.validateTemplates } : {}) };

	let loaded = loadSnapshot(root, loadDeps);
	let current = loaded.cfg;
	let texts = loaded.texts;
	const listeners: Listener[] = [];
	const watchers = new Map<string, { w: FSWatcher; ino: number }>();
	let timer: TimerHandle | undefined;
	let closed = false;

	function dirsToWatch(): string[] {
		const out = ['.'];
		for (const d of FLAT_DIRS) out.push(d);
		const walk = (rel: string): void => {
			out.push(rel);
			let names: string[] = [];
			try {
				names = readdirSync(join(root, rel), { withFileTypes: true })
					.filter((e) => e.isDirectory() && !e.name.startsWith('.'))
					.map((e) => e.name);
			} catch { /* missing: nothing below */ }
			for (const n of names) walk(`${rel}/${n}`);
		};
		walk('projects');
		return out;
	}

	function sync(): void {
		if (closed) return;
		const want = new Set(dirsToWatch());
		for (const [rel, h] of [...watchers]) {
			if (!want.has(rel) || inoOf(rel) !== h.ino) { closeWatcher(rel); }
		}
		for (const rel of want) {
			if (watchers.has(rel)) continue;
			const ino = inoOf(rel);
			if (ino === undefined) continue;   // not there (yet): the parent's event will bring us back
			try {
				const w = watch(join(root, rel), { persistent: false }, onEvent);
				w.on('error', (e) => { log('warn', 'config watcher error', { dir: rel, error: e }); closeWatcher(rel); });
				watchers.set(rel, { w, ino });
			} catch (e) {
				log('warn', 'cannot watch config dir', { dir: rel, error: e });
			}
		}
	}

	function inoOf(rel: string): number | undefined {
		try { return statSync(join(root, rel)).ino; } catch { return undefined; }
	}

	function closeWatcher(rel: string): void {
		const h = watchers.get(rel);
		watchers.delete(rel);
		try { h?.w.close(); } catch { /* already closed */ }
	}

	function onEvent(): void {
		if (closed) return;
		sync();
		if (timer !== undefined) clock.clearTimeout(timer);
		timer = clock.setTimeout(reload, debounceMs);
	}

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
			for (const rel of [...watchers.keys()]) closeWatcher(rel);
		},
	};
}
