// users: unix_user → uid through `getent passwd` (STEP-1-PLAN §2.2 UserResolver; G8).
// Node has no getpwnam, and getent also covers NSS users. The name is validated before it reaches
// the command (never an option, never a key getent would treat specially), and no shell is involved.

import { execFileSync } from 'node:child_process';
import type { UserResolver } from './types.ts';

const NOT_A_USER_NAME = /^-|[:/\s\0]/;   // leading '-' (an option), ':' and '/' and whitespace and NUL
const GETENT_TIMEOUT_MS = 5000;

export function getentResolver(bin = 'getent'): UserResolver {
	return {
		uidOf(user: string): number | undefined {
			if (typeof user !== 'string' || user === '' || NOT_A_USER_NAME.test(user)) return undefined;
			let out: string;
			try {
				out = execFileSync(bin, ['passwd', user], {
					encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: GETENT_TIMEOUT_MS,
				});
			} catch {
				return undefined;   // exit 2 (no such user), any other failure, or a binary that cannot run
			}
			const fields = (out.split('\n')[0] ?? '').split(':');
			if (fields[0] !== user) return undefined;
			const uid = fields[2];
			return uid !== undefined && /^\d+$/.test(uid) ? Number(uid) : undefined;
		},
	};
}
