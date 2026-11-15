// `fleet deploy stage --out <dir> [--claude-from <f>] [--pi-from <d>] [--allow-dirty]`, `fleet deploy install <staged>
// [--home <dir>] [--no-activate]` and `fleet deploy [--allow-dirty]` (STEP-7-PLAN §2.2 CLI): stage this checkout's HEAD
// as a release; install a staged release (as `fleet`); both through the sudo hop. Exit as fleet.ts maps it: UsageError
// 2, Refusal 1.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs, type ParseArgsOptionsConfig } from 'node:util';
import { MEASURED_CLAUDE_VERSION } from '../anthropic/version.ts';
import { Refusal, UsageError } from '../cli/secret-io.ts';
import { deployRelease, InstallError, installRelease } from './install.ts';
import { StageError, stageRelease } from './stage.ts';

export const DEPLOY_USAGE = 'fleet deploy [--allow-dirty]';
export const DEPLOY_STAGE_USAGE = 'fleet deploy stage --out <dir> [--claude-from <f>] [--pi-from <d>] [--allow-dirty]';
export const DEPLOY_INSTALL_USAGE = 'fleet deploy install <staged> [--home <dir>] [--no-activate]';
/** The checkout this code runs from. */
const REPO = path.resolve(import.meta.dirname, '..', '..', '..');

function parse<T>(args: string[], options: ParseArgsOptionsConfig, positionals = false): { values: T; positionals: string[] } {
  try {
    const r = parseArgs({ args, strict: true, allowPositionals: positionals, options });
    return { values: r.values as T, positionals: r.positionals };
  } catch (e) {
    throw new UsageError((e as Error).message);
  }
}

/** The owner's pins: claude's measured version and pi's managed install at config.pi_version. */
function pins(claudeFrom: string | undefined, piFrom: string | undefined): { claudeFrom: string; piFrom: string } {
  const home = os.homedir();
  if (piFrom === undefined) {
    const pin = (JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8')) as { config?: { pi_version?: string } }).config?.pi_version;
    if (pin === undefined) throw new Refusal(`${REPO}/package.json has no config.pi_version; give --pi-from`);
    piFrom = path.join(home, '.pi/agent/install/releases', pin);
  }
  return { piFrom, claudeFrom: claudeFrom ?? measuredClaude(home) };
}

/**
 * The measured claude (2026-11-15): Claude Code's updater prunes old versions, so the first deploy that finds the pinned
 * version under ~/.local/share/claude/versions keeps a copy under ~/.local/share/fleet-pins/claude/, and later deploys
 * fall back to it. (The running release's own copy is in fleet's home, which this user cannot read.)
 */
export function measuredClaude(home: string): string {
  const live = path.join(home, '.local/share/claude/versions', MEASURED_CLAUDE_VERSION);
  const kept = path.join(home, '.local/share/fleet-pins/claude', MEASURED_CLAUDE_VERSION);
  if (!fs.statSync(live, { throwIfNoEntry: false })?.isFile()) return kept;
  if (!fs.existsSync(kept)) {
    try {
      fs.mkdirSync(path.dirname(kept), { recursive: true });
      fs.copyFileSync(live, `${kept}.tmp`, fs.constants.COPYFILE_FICLONE);
      fs.chmodSync(`${kept}.tmp`, 0o755);
      fs.renameSync(`${kept}.tmp`, kept);
    } catch { /* no copy kept; this deploy still uses the live file */ }
  }
  return live;
}

export async function deployStage(args: string[]): Promise<void> {
  const { values } = parse<{ out?: string; 'claude-from'?: string; 'pi-from'?: string; 'allow-dirty'?: boolean }>(args,
    { out: { type: 'string' }, 'claude-from': { type: 'string' }, 'pi-from': { type: 'string' }, 'allow-dirty': { type: 'boolean' } });
  if (!values.out) throw new UsageError('deploy stage needs --out <dir>');
  try {
    const { dir, manifest } = await stageRelease({
      repo: REPO, out: values.out, allowDirty: values['allow-dirty'] === true, ...pins(values['claude-from'], values['pi-from']),
    });
    process.stdout.write(`staged ${manifest.version} in ${dir}\n`);
  } catch (e) {
    if (e instanceof StageError) throw new Refusal(`deploy stage: ${e.message}`);
    throw e;
  }
}

export async function deployInstall(args: string[]): Promise<void> {
  const { values, positionals } = parse<{ home?: string; 'no-activate'?: boolean }>(args,
    { home: { type: 'string' }, 'no-activate': { type: 'boolean' } }, true);
  if (positionals.length !== 1) throw new UsageError('deploy install takes one staged dir');
  try {
    const r = await installRelease({ staged: positionals[0]!, home: path.resolve(values.home ?? os.homedir()), activate: values['no-activate'] !== true });
    const lines = [`installed ${r.version} in ${r.dir}${r.activated ? `; current -> ${r.version}${r.previous !== undefined ? ` (was ${r.previous})` : ''}` : ' (not activated)'}`];
    if (r.unitDiffers) {
      lines.push('the user unit is absent or differs from the release\'s; install it with:',
        `  install -D -m 0644 ${r.dir}/systemd/fleetd.service ~/.config/systemd/user/fleetd.service`, '  systemctl --user daemon-reload');
    }
    if (r.activated) lines.push(`restart to run it: ${r.restart}`);
    else lines.push(`activate it with a deploy install without --no-activate, then: ${r.restart}`);
    process.stdout.write(`${lines.join('\n')}\n`);
  } catch (e) {
    if (e instanceof InstallError) throw new Refusal(`deploy install: ${e.message}`);
    throw e;
  }
}

export async function deploy(args: string[]): Promise<void> {
  const { values } = parse<{ 'allow-dirty'?: boolean }>(args, { 'allow-dirty': { type: 'boolean' } });
  try {
    const { output } = await deployRelease({ repo: REPO, allowDirty: values['allow-dirty'] === true, ...pins(undefined, undefined) });
    process.stdout.write(output);
  } catch (e) {
    if (e instanceof StageError) throw new Refusal(`deploy stage: ${e.message}`);
    if (e instanceof Refusal) throw e;
    throw new Refusal(`deploy: ${(e as Error).message}`);
  }
}
