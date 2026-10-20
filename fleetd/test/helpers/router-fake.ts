// RouterFake (STEP-1-PLAN §1 Test layout, §0 "ESA's test/fake-router.ts", §3 7b, §7 G27): ESA's FakeRouter
// plus an HTTP front on its own port. Point fleetd's endpoints.json base_url at `url` (the front).
//
// - `GET /status` is answered by the front from `status` (settable; any JSON value, so a test can serve a bad
//   body), in the real router's shape (§0 "The real /status shape"). Left undefined, the front builds one from
//   the FakeRouter's state (`statusFromRouter()`): every FakeRouter model, `ready` on GPU 0 when it is the
//   resident one, else `unloaded`, with `slots` from `modelFacts[id].slots` (null when absent).
//   `statusCode` (default 200) is the status the front answers it with.
// - Every other request is forwarded to the FakeRouter unchanged: method, path and query, headers (host
//   rewritten), body; its status, headers and body come back as they are. So FakeRouter's `apiKey` still applies
//   there, and FakeRouter records its `credentials` as usual.
// - The front enforces FakeRouter's `apiKey` on its own `/status` exactly as FakeRouter does (`Authorization:
//   Bearer <key>` or `X-Api-Key: <key>`, else 401 with FakeRouter's `invalid_api_key` body), and records every
//   `/status` request in the same `credentials` list first. So `credentials` lists every request that reached
//   either server, and "no HTTP request was made" is `credentials.length === 0`.
// - `unreachable = true` makes the front destroy every incoming connection before answering (any route), so a
//   client sees a network error (ESA: RouterError with no status, "router unreachable"); setting it back to
//   false brings the router back at the same URL. Such requests are not recorded in `credentials`.
// - `stop()` is idempotent and closes both servers with their keep-alive connections (global fetch keeps them).

import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { FakeRouter } from '../../../node_modules/external-subagents/test/fake-router.ts';

export { FakeRouter };

export class RouterFake {
  readonly router = new FakeRouter();
  /** The front's base URL (no trailing slash). */
  url = '';
  /** The GET /status body; undefined builds one from the FakeRouter's state. */
  status: unknown = undefined;
  /** The HTTP status the front answers GET /status with. */
  statusCode = 200;
  /** When true, every connection to the front is destroyed unanswered. */
  unreachable = false;
  /** GET /status requests that passed the key check (answered from `status`). */
  statusRequests = 0;
  #server: http.Server | null = null;
  #stopped = false;

  /** Every request either server saw, with the credentials it carried (FakeRouter's list). */
  get credentials(): FakeRouter['credentials'] {
    return this.router.credentials;
  }

  async start(): Promise<void> {
    await this.router.start();
    this.#server = http.createServer((req, res) => this.#handle(req, res));
    await new Promise<void>((resolve) => this.#server!.listen(0, '127.0.0.1', () => resolve()));
    this.url = `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    if (this.#stopped) return;
    this.#stopped = true;
    const server = this.#server;
    if (server) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    await this.router.stop();
  }

  /** A /status body in the real router's shape built from the FakeRouter's models, residency and modelFacts. */
  statusFromRouter(): Record<string, unknown> {
    const resident = this.router.resident;
    const models: Record<string, unknown> = {};
    for (const m of this.router.models) {
      const ready = m.id === resident;
      const facts = this.router.modelFacts[m.id] as { slots?: number | null } | undefined;
      models[m.id] = {
        state: ready ? 'ready' : 'unloaded',
        engine: 'llama-server',
        gpus: ready ? [0] : [],
        ports: ready ? [30000] : [],
        inflight: 0,
        slots: facts?.slots ?? null,
        queued: 0,
        idle_s: 0,
        leases: [],
        recent: null,
        footprint: {},
      };
    }
    return {
      status: 'ok',
      lifecycle: 'running',
      gpu_status: { '0': 'ready' },
      num_gpus: 1,
      queue: { depth: 0 },
      models,
      lease_queue: [],
      footprint: {},
      replicas: [],
      time: new Date(0).toISOString(),
    };
  }

  #handle(req: http.IncomingMessage, res: http.ServerResponse): void {
    if (this.unreachable) {
      req.socket.destroy();
      return;
    }
    const url = new URL(req.url ?? '/', 'http://x');
    if (url.pathname === '/status' && req.method === 'GET') {
      this.#serveStatus(req, res, url.pathname);
      return;
    }
    this.#forward(req, res);
  }

  #serveStatus(req: http.IncomingMessage, res: http.ServerResponse, pathname: string): void {
    // Drain any body, then answer.
    req.resume();
    req.on('end', () => {
      const authorization = req.headers.authorization;
      const xApiKey = req.headers['x-api-key'] as string | undefined;
      this.router.credentials.push({ method: req.method ?? 'GET', path: pathname, authorization, xApiKey });
      const send = (status: number, obj: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(obj));
      };
      const key = this.router.apiKey;
      if (key !== undefined && authorization !== `Bearer ${key}` && xApiKey !== key) {
        send(401, { error: { message: 'Incorrect API key provided.', type: 'invalid_request_error', param: null, code: 'invalid_api_key' } });
        return;
      }
      this.statusRequests++;
      send(this.statusCode, this.status === undefined ? this.statusFromRouter() : this.status);
    });
  }

  #forward(req: http.IncomingMessage, res: http.ServerResponse): void {
    const target = new URL(this.router.url);
    const headers = { ...req.headers, host: target.host };
    const upstream = http.request(
      { hostname: target.hostname, port: target.port, method: req.method, path: req.url, headers },
      (up) => {
        res.writeHead(up.statusCode ?? 502, up.headers);
        up.pipe(res);
      },
    );
    upstream.on('error', (err) => {
      if (!res.headersSent) {
        res.writeHead(502, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: `RouterFake front: ${err.message}`, code: 'bad_gateway' } }));
      } else {
        res.destroy();
      }
    });
    res.on('close', () => upstream.destroy());
    req.pipe(upstream);
  }
}
