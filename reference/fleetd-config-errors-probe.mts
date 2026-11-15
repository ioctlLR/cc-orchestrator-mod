import { callFleetd } from '/home/afward/src/cc-orchestrator-mod/fleetd/src/cli/socket-client.ts';
import { PROTOCOL } from '/home/afward/src/cc-orchestrator-mod/fleetd/src/socket/protocol.ts';
const sock = '/home/fleet/run/fleetd.sock';
const a = await callFleetd(sock, 'attach', { session_id: 'cfgerr-probe', cwd: '/tmp', account: 'owner', protocol: PROTOCOL });
const id = (a.json as any)?.data?.attachment;
const s = await callFleetd(sock, 'status', { attachment: id });
console.log(a.status, JSON.stringify(a.json).slice(0,200)); console.log(s.status, Object.keys((s.json as any)?.data ?? {}).join(","), JSON.stringify((s.json as any)?.error ?? null));
for (const e of (s.json as any)?.data?.config_errors ?? []) console.log(`${e.file} [${e.kind}] ${e.message}`);
await callFleetd(sock, 'detach', { attachment: id });
