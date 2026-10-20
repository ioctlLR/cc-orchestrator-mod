#!/usr/bin/env node
// Runs inside the sandbox, before the agent: bridges 127.0.0.1:<port> (the only network the sandbox has)
// to the job's model proxy on a Unix socket, then runs the agent and exits with its status.
//
//   node forwarder.mjs <port> <socket> -- <command> [args...]

import net from "node:net";
import { spawn } from "node:child_process";

const [port, socket, sep, cmd, ...args] = process.argv.slice(2);
if (!port || !socket || sep !== "--" || !cmd) {
	process.stderr.write("usage: forwarder.mjs <port> <socket> -- <command> [args...]\n");
	process.exit(2);
}

const server = net.createServer((client) => {
	const up = net.connect(socket);
	client.pipe(up);
	up.pipe(client);
	const end = () => {
		client.destroy();
		up.destroy();
	};
	client.on("error", end);
	up.on("error", end);
	client.on("close", end);
	up.on("close", end);
});

server.on("error", (err) => {
	process.stderr.write(`forwarder: ${err.message}\n`);
	process.exit(70);
});

server.listen(Number(port), "127.0.0.1", () => {
	const child = spawn(cmd, args, { stdio: "inherit" });
	for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(sig, () => child.kill(sig));
	child.on("error", (err) => {
		process.stderr.write(`forwarder: cannot run ${cmd}: ${err.message}\n`);
		process.exit(127);
	});
	child.on("exit", (code, signal) => {
		server.close();
		process.exit(code ?? (signal ? 128 : 1));
	});
});
