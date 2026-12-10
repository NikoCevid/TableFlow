// Stands in for Sentry and for the monitor's heartbeat in the rehearsal
// (A-217): prints every request, so that the rehearsal can read what would
// have left the server.
import { readFileSync } from 'node:fs';
import { createServer } from 'node:https';

createServer(
  { key: readFileSync('/standins/server.key'), cert: readFileSync('/standins/server.crt') },
  (request, response) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      const body = Buffer.concat(chunks).toString();
      process.stdout.write(`${JSON.stringify({ url: request.url, body })}\n`);
      response.writeHead(200, { 'content-type': 'application/json' }).end('{}');
    });
  },
).listen(443);
process.on('SIGTERM', () => process.exit(0));
