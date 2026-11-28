import dgram from "node:dgram";
import { logger } from "../utils/logger";
import { serverManager } from "../game/server/server-manager";
import { getWebBridgePort, getWebPublicHost, getWebPublicPort, isWebBridgeEnabled, serverConfig } from "../configs/server-config";

/**
 * Runtime state of one bridged web client connection.
 * Each WebSocket is paired with a dedicated connected UDP socket that
 * forwards raw ENet protocol datagrams to the game server.
 */
interface BridgeSession {
  udp: dgram.Socket;
  targetPort: number;
  closed: boolean;
}

/** Active bridge sessions keyed by their Bun WebSocket instance. */
const sessions = new WeakMap<object, BridgeSession>();

/**
 * Resolves the game server port a new bridge session should target.
 * Accepts an explicit port from the URL path (`/enet/<port>`) when it is one
 * of the configured game server ports, otherwise falls back to the
 * least-connections optimal server.
 */
function resolveTargetPort(requestedPort: number | null): number {
  const configuredPorts = serverConfig?.game.server_ports ?? [];
  if (requestedPort && configuredPorts.includes(requestedPort)) {
    return requestedPort;
  }

  const optimal = serverManager.getOptimalServer("least_connections");
  return optimal?.port ?? configuredPorts[0] ?? 17091;
}

/** Closes a bridge session and releases its UDP socket. */
function closeSession(ws: object): void {
  const session = sessions.get(ws);
  if (!session || session.closed) return;

  session.closed = true;
  try {
    session.udp.close();
  } catch {
    // the socket may already be closed after an error
  }
  sessions.delete(ws);
  logger.info({ targetPort: session.targetPort }, "web client bridge session closed");
}

/**
 * Creates and starts the WebSocket ENet bridge server for browser clients.
 *
 * The ReGrowtopia web client (an Emscripten/WASM build of the Growtopia
 * client hosted on the `growserver-cache` website) cannot open raw UDP
 * sockets from a browser. Its ENet stack is proxied over a WebSocket
 * instead: every binary WebSocket message carries exactly one ENet protocol
 * datagram (the Emscripten socket shim preserves datagram boundaries), and
 * the "binary" WebSocket subprotocol is requested.
 *
 * This bridge is transport-only: ENet handshakes, reliability and the
 * Growtopia protocol flow run end-to-end between the web client and the
 * game server. Each WebSocket session gets a dedicated connected UDP socket
 * so the ENet host sees it as a unique peer address.
 *
 * Paths:
 * - `/` or `/enet`  -> bridge to the least-connections optimal game server
 * - `/enet/<port>`  -> bridge to a specific configured game server port
 *
 * Behind Caddy on 443 this serves `wss://<domain>/` directly; locally it
 * answers plain `ws://127.0.0.1:<port>/` for the website dev server.
 */
export function createWebSocketServer(): void {
  const port = getWebBridgePort();

  Bun.serve({
    hostname: "0.0.0.0",
    port,
    fetch(request, server) {
      const url = new URL(request.url);
      const pathMatch = url.pathname.match(/^\/enet\/(\d+)$/);
      const isBridgePath = url.pathname === "/" || url.pathname === "/enet" || pathMatch !== null;

      if (isBridgePath) {
        const requestedPort = pathMatch ? Number.parseInt(pathMatch[1], 10) : null;
        const targetPort = resolveTargetPort(requestedPort);
        const requestedProtocols = (request.headers.get("sec-websocket-protocol") ?? "")
          .split(",")
          .map((value) => value.trim())
          .filter(Boolean);
        // the Emscripten socket shim always requests the "binary" subprotocol
        // and the browser rejects the connection if it is not echoed back
        const headers = requestedProtocols.includes("binary") ? { "Sec-WebSocket-Protocol": "binary" } : undefined;

        if (server.upgrade(request, { data: { targetPort }, headers })) {
          return;
        }
        return new Response("websocket upgrade failed", { status: 400 });
      }

      return new Response("growserver websocket enet bridge\n", {
        status: 200,
        headers: { "Content-Type": "text/plain" },
      });
    },
    websocket: {
      open(ws) {
        const { targetPort } = ws.data as { targetPort: number };
        const udp = dgram.createSocket("udp4");
        const session: BridgeSession = { udp, targetPort, closed: false };
        sessions.set(ws, session);

        // one datagram from the game server is relayed as one binary message
        udp.on("message", (datagram) => {
          if (session.closed) return;
          ws.send(datagram);
        });

        udp.on("error", (err) => {
          logger.error({ err, targetPort }, "web bridge udp socket error");
          closeSession(ws);
        });

        udp.bind(() => {
          // a connected socket only receives datagrams from the game server
          udp.connect(targetPort, "127.0.0.1", (err) => {
            if (err) {
              logger.error({ err, targetPort }, "web bridge failed to connect to game server");
              closeSession(ws);
              return;
            }
            logger.info({ targetPort }, "web client bridged to game server");
          });
        });
      },
      message(ws, message) {
        const session = sessions.get(ws);
        if (!session || session.closed || typeof message === "string") return;

        session.udp.send(message as Buffer, (err) => {
          if (err) {
            logger.debug({ err }, "web bridge failed to forward datagram to game server");
          }
        });
      },
      close(ws) {
        closeSession(ws);
      },
      drain() {
        // no backpressure handling needed: ENet throttles itself
      },
    },
  });

  logger.info({ port, publicHost: getWebPublicHost() || "auto", publicPort: getWebPublicPort() }, "websocket enet bridge started");
}

export { isWebBridgeEnabled };
