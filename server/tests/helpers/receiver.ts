import http from 'http';
import { AddressInfo, Socket } from 'net';

export interface Captured {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

export type Route = (req: http.IncomingMessage, res: http.ServerResponse, captured: Captured) => void;

export interface Receiver {
  url: string;
  requests: Captured[];
  /** Number of client connections that have been closed so far. */
  closedSockets(): number;
  openSockets(): number;
  close(): Promise<void>;
}

/** Local HTTP receiver on 127.0.0.1:0. Routes are keyed by path; unknown paths answer 404. */
export async function startReceiver(routes: Record<string, Route> = {}): Promise<Receiver> {
  const requests: Captured[] = [];
  const sockets = new Set<Socket>();
  let closed = 0;
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const captured: Captured = { method: req.method!, url: req.url!, headers: req.headers, body: Buffer.concat(chunks) };
      requests.push(captured);
      const route = routes[(req.url ?? '/').split('?')[0]];
      if (route) return route(req, res, captured);
      res.statusCode = 404;
      res.end('not found');
    });
  });
  server.on('connection', (s) => {
    sockets.add(s);
    s.on('close', () => {
      sockets.delete(s);
      closed++;
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    closedSockets: () => closed,
    openSockets: () => sockets.size,
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of sockets) s.destroy();
        server.close(() => resolve());
      }),
  };
}
