import { createServer } from 'node:http';

const watched = 'worker-heartbeat';
let fired = false;
let resolved = false;

createServer(async (request, response) => {
  if (request.method === 'GET' && request.url === '/state') {
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ fired, resolved }));
    return;
  }
  if (request.method !== 'POST' || request.url !== '/alerts') {
    response.writeHead(404).end();
    return;
  }
  try {
    let body = '';
    for await (const chunk of request) {
      body += chunk;
      if (body.length > 64 * 1024) throw new Error('Alert payload exceeded the fixture limit.');
    }
    const payload = JSON.parse(body);
    if (!Array.isArray(payload?.alerts) || !Array.isArray(payload.resolved)) throw new Error('Invalid alert payload.');
    fired ||= payload.alerts.some(({ key, severity }) => key === watched && severity === 'page');
    resolved ||= fired && payload.resolved.includes(watched);
    response.writeHead(204).end();
  } catch {
    response.writeHead(400).end();
  }
}).listen(4319, '0.0.0.0');
