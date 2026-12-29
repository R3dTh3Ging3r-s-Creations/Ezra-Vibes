// Fixed TLS passthrough. The client authenticates api.resend.com end to end.
import { createConnection, createServer } from 'node:net';

const relay = createServer((client) => {
  const upstream = createConnection({ host: 'api.resend.com', port: 443 });
  const close = () => {
    client.destroy();
    upstream.destroy();
  };
  for (const stream of [client, upstream]) {
    stream.setTimeout(30_000, close);
    stream.on('error', close);
    stream.on('close', close);
  }
  client.pipe(upstream).pipe(client);
});
relay.maxConnections = 16;
relay.listen(443, '0.0.0.0');
