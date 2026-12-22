/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

import * as net from 'net';

export interface LoopbackProxy {
  readonly port: number;
  readonly url: string;
  /** Sever all active connections and stop listening so clients hit ECONNREFUSED. */
  pause(): Promise<void>;
  /** Re-bind on the same loopback port and resume forwarding to the target. */
  resume(): Promise<void>;
  /** Permanently close the proxy. */
  close(): Promise<void>;
}

/**
 * An in-process TCP proxy in front of the test Worker, so a test can stop
 * (`pause()`) and restart (`resume()`) "the Worker" without touching the one
 * the other suites share.
 */
export async function startLoopbackProxy(targetUrl: string): Promise<LoopbackProxy> {
  const { hostname: targetHost, port } = new URL(targetUrl);
  const targetPort = Number(port);

  let server: net.Server | null = null;
  let boundPort = 0;
  const sockets = new Set<net.Socket>();

  const attachServer = (listenPort: number): Promise<number> =>
    new Promise((resolve, reject) => {
      const srv = net.createServer((clientSocket) => {
        clientSocket.setNoDelay(true);
        sockets.add(clientSocket);
        const upstream = net.connect({ host: targetHost, port: targetPort });
        upstream.setNoDelay(true);
        sockets.add(upstream);

        clientSocket.pipe(upstream);
        upstream.pipe(clientSocket);

        const cleanup = () => {
          sockets.delete(clientSocket);
          sockets.delete(upstream);
          clientSocket.destroy();
          upstream.destroy();
        };
        clientSocket.on('error', cleanup);
        upstream.on('error', cleanup);
        clientSocket.on('close', cleanup);
        upstream.on('close', cleanup);
      });
      srv.once('error', reject);
      srv.listen(listenPort, '127.0.0.1', () => {
        const addr = srv.address() as net.AddressInfo;
        server = srv;
        resolve(addr.port);
      });
    });

  boundPort = await attachServer(0);

  const pause = async (): Promise<void> => {
    for (const s of sockets) {
      try {
        s.destroy();
      } catch {
        /* ignore */
      }
    }
    sockets.clear();
    if (server) {
      const srv = server;
      server = null;
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  };

  const resume = async (): Promise<void> => {
    if (server) return;
    await attachServer(boundPort);
  };

  return {
    get port() {
      return boundPort;
    },
    get url() {
      return `http://127.0.0.1:${boundPort}`;
    },
    pause,
    resume,
    close: pause,
  };
}
