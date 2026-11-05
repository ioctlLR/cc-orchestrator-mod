// `fleet deploy stage --out <dir> [--claude-from <f>] [--pi-from <d>] [--allow-dirty]` (STEP-7-PLAN §2.2 CLI):
// stages this checkout's HEAD as a release. Exit as fleet.ts maps it: UsageError 2, Refusal 1.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { MEASURED_CLAUDE_VERSION } from '../anthropic/version.ts';
import { Refusal, UsageError } from '../cli/secret-io.ts';
import { StageError, stageRelease } from './stage.ts';

export const DEPLOY_STAGE_USAGE = 'fleet deploy stage --out <dir> [--claude-from <f>] [--pi-from <d>] [--allow-dirty]';
/** The checkout this code runs from. */
const REPO = path.resolve(import.meta.dirname, '..', '..', '..');

export async function deployStage(args: string[]): Promise<void> {
  let values: { out?: string; 'claude-from'?: string; 'pi-from'?: string; 'allow-dirty'?: boolean };
  try {
    ({ values } = parseArgs({
      args, strict: true, allowPositionals: false,
      options: { out: { type: 'string' }, 'claude-from': { type: 'string' }, 'pi-from': { type: 'string' }, 'allow-dirty': { type: 'boolean' } },
    }));
  } catch (e) {
    throw new UsageError((e as Error).message);
  }
  if (!values.out) throw new UsageError('deploy stage needs --out <dir>');
  const home = os.homedir();
  let piFrom = values['pi-from'];
  if (piFrom === undefined) {
    const pin = (JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8')) as { config?: { pi_version?: string } }).config?.pi_version;
    if (pin === undefined) throw new Refusal(`${REPO}/package.json has no config.pi_version; give --pi-from`);
    piFrom = path.join(home, '.pi/agent/install/releases', pin);
  }
  try {
    const { dir, manifest } = await stageRelease({
      repo: REPO, out: values.out, piFrom, allowDirty: values['allow-dirty'] === true,
      claudeFrom: values['claude-from'] ?? path.join(home, '.local/share/claude/versions', MEASURED_CLAUDE_VERSION),
    });
    process.stdout.write(`staged ${manifest.version} in ${dir}\n`);
  } catch (e) {
    if (e instanceof StageError) throw new Refusal(`deploy stage: ${e.message}`);
    throw e;
  }
}
