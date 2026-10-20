// Fixtures for item 7a's router tests (STEP-1-PLAN §3 7a): a FleetConfig and a Paths built inline,
// with endpoints, ESA profiles, loops and policy taken from test/fixtures/config/basic/.
//
// Only `import type` from src/: these are erased, so the fixtures do not depend at runtime on the
// config loader or paths() (items 2 and 1b).

import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { EsaProfile, FleetConfig } from '../../src/config/types.ts';
import type { Paths } from '../../src/daemon/paths.ts';

const BASIC = path.join(import.meta.dirname, '..', 'fixtures', 'config', 'basic');

function basic(rel: string): any {
  return JSON.parse(readFileSync(path.join(BASIC, rel), 'utf8'));
}

/** Paths as src/daemon/paths.ts derives them (STEP-1-PLAN §1 "Derived paths"; test/daemon/paths.test.ts). */
export function makePaths(stateDir: string, configDir: string, socket: string): Paths {
  return {
    stateDir,
    configDir,
    socket,
    socketDir: path.dirname(socket),
    db: path.join(stateDir, 'fleetd.sqlite'),
    lock: path.join(stateDir, 'fleetd.lock'),
    esaState: path.join(stateDir, 'esa'),
    tasks: path.join(stateDir, 'tasks'),
    worktrees: path.join(stateDir, 'worktrees'),
    workers: path.join(stateDir, 'workers'),
    chats: path.join(stateDir, 'chats'),
    parcels: path.join(stateDir, 'parcels'),
    pkg: path.join(stateDir, 'pkg'),
    routerKey: path.join(configDir, 'router.key'),
  } as Paths;
}

/** A FleetConfig from the basic fixture tree, with the router's base_url and the profiles overridable. */
export function makeConfig(opts: { baseUrl?: string; esaProfiles?: Record<string, EsaProfile> } = {}): FleetConfig {
  const endpoints = basic('endpoints.json');
  if (opts.baseUrl !== undefined) endpoints['llama-router'].base_url = opts.baseUrl;
  return {
    accounts: new Map(),
    endpoints,
    agents: new Map(),
    templates: new Map(),
    loops: basic('loops.json'),
    policy: basic('policy.json'),
    projects: new Map(),
    esaProfiles: opts.esaProfiles ?? basic('esa-profiles.json'),
    skills: new Map(),
    errors: [],
  } as FleetConfig;
}

/** Sets env vars for the duration of fn (undefined deletes), restoring them after, even on a throw. */
export async function withEnv<T>(vars: Record<string, string | undefined>, fn: () => T | Promise<T>): Promise<T> {
  const saved: Record<string, string | undefined> = {};
  for (const k of Object.keys(vars)) saved[k] = process.env[k];
  try {
    for (const [k, v] of Object.entries(vars)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}
