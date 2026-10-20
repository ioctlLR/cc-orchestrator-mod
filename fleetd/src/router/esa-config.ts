// esa-config: fleetd's ESA engine config and engine (STEP-1-PLAN §0 "ESA exports", §2.7, §3 7a;
// DESIGN §2a, §8, §12 esa-profiles.json).
//
// The config is built through ESA's own loadConfig with a user file that cannot exist, so
// ~/.config/external-subagents/config.json (and $XDG_CONFIG_HOME's) is never read, the result is
// DEFAULT_CONFIG plus fleetd's overrides with ~ expanded, and ESA validates the profiles and the rest.
// The router key is never read here: ESA runs api_key_cmd at the first router call.

import { Engine, loadConfig } from 'external-subagents/core';
import type { Config, ConfigOverrides } from 'external-subagents/core';
import type { FleetConfig } from '../config/types.ts';
import type { Paths } from '../daemon/paths.ts';

/** A user-config path that cannot exist (nothing can be created under /proc/self): ENOENT, so ESA reads no user config. */
const NO_USER_CONFIG = '/proc/self/no-esa-user-config.json';

/** POSIX single quotes: a ' becomes '\'' so /bin/sh prints the file whatever the path holds. */
function shellQuote(s: string): string {
  return `'${s.replaceAll("'", "'\\''")}'`;
}

/** endpoints.json base_url as ESA's router.url: no trailing slash, no trailing /v1. */
function routerUrl(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, '').replace(/\/v1$/, '').replace(/\/+$/, '');
}

export function buildEsaConfig(cfg: FleetConfig, paths: Paths): Config {
  const overrides: ConfigOverrides = {
    router: {
      url: routerUrl(cfg.endpoints['llama-router'].base_url),
      api_key_cmd: `cat ${shellQuote(paths.routerKey)}`,
    },
    state_dir: paths.esaState,
    profiles: cfg.esaProfiles as ConfigOverrides['profiles'],
    // ESA's default names ~/src/pi-context-nudge/...; fleetd's workers load no extension (arrays replace in the merge).
    pi: { extra_extensions: [] },
    // The config dir holds the router key and the tokens; ~/logins the account logins; the socket dir the
    // daemon socket. None may cover the state dir, the worktrees or ~/projects (§12).
    sandbox: { masked_paths: [paths.configDir, '~/logins', paths.socketDir] },
    questions: { timeout_s: null },
  };
  return loadConfig({ userFile: NO_USER_CONFIG, overrides });
}

export function makeEngine(cfg: FleetConfig, paths: Paths): Engine {
  return new Engine({ config: buildEsaConfig(cfg, paths), project_config: false, requester: 'fleetd' });
}
