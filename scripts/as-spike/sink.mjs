// A-S8: an HTTP sink standing in for the API; records each request's method, path, headers and body, answers 400.
import http from 'node:http';
import fs from 'node:fs';
const [port, file] = process.argv.slice(2);
http.createServer((req, res) => {
  let body = '';
  req.on('data', (d) => { body += d; });
  req.on('end', () => {
    fs.appendFileSync(file, JSON.stringify({ method: req.method, url: req.url, headers: req.headers, body }) + '\n');
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'sink' } }));
  });
}).listen(Number(port), '127.0.0.1');
