import { createServer, type RequestListener, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { HotelSearch } from '../src/api/hotels';
import { createLogger } from '../src/logger';

export const silentLog = createLogger('silent', 'test');

/** Search stub for tests that do not exercise /api/hotels. */
export const noSearch: HotelSearch = async () => {
  throw new Error('search not used in this test');
};

export interface Running {
  url: string;
  close: () => Promise<void>;
}

/** Starts a handler (or an Express app) on an ephemeral localhost port. */
export async function listen(handler: RequestListener): Promise<Running> {
  const server: Server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/** A localhost URL that refuses connections (server started, then closed). */
export async function closedPortUrl(): Promise<string> {
  const running = await listen((_req, res) => res.end());
  await running.close();
  return running.url;
}
