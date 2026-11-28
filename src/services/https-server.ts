import { Hono } from "hono";
import { HTTPS } from "../constants";
import { ensureTlsCertificate } from "../utils/tls";
import { TextParser } from "../utils/text-parser";
import { logger } from "../utils/logger";
import { serverManager } from "../game/server/server-manager";
import { worldManager } from "../game/world/world-manager";
import { getServerAddress, getWebPublicHost, getWebPublicPort, isWebBridgeEnabled } from "../configs/server-config";

function createLoginText(): string {
  const optimalServer = serverManager.getOptimalServer("least_connections");
  const selectedPort = optimalServer ? optimalServer.port.toString() : "17091";

  const text = new TextParser();
  text.add("server", getServerAddress());
  text.add("port", selectedPort);
  text.add("loginurl", HTTPS.LOGIN_URL);

  return text.toString() + "\nRTENDMARKERBS1001";
}

/**
 * Builds the server_data response for the ReGrowtopia browser client.
 * Browsers cannot reach the raw ENet UDP port, so web clients are pointed at
 * the WebSocket ENet bridge instead (see src/services/websocket-server.ts).
 */
function createWebLoginText(): string {
  const text = new TextParser();
  text.add("server", getWebPublicHost());
  text.add("port", getWebPublicPort().toString());
  text.add("loginurl", HTTPS.LOGIN_URL);
  text.add("meta", "GrowServer_0");

  return text.toString() + "\nRTENDMARKERBS1001";
}

/**
 * Checks whether a user agent belongs to a browser instead of the native
 * Growtopia client (the ReGrowtopia web client fetches server_data.php with
 * the browser's own user agent).
 */
function isBrowserUserAgent(userAgent: string): boolean {
  return /Mozilla\/|Chrome\/|Firefox\/|Safari\/|Edg\//.test(userAgent);
}

/** CORS headers for browser access to server_data.php. */
function browserCorsHeaders(origin: string | undefined): Record<string, string> {
  return {
    "Access-Control-Allow-Origin": origin || "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Cache-Control": "no-store",
  };
}

export async function createHonoServer(): Promise<void> {
  const app = new Hono();

  const keyPath = HTTPS.TLS_KEY_PATH;
  const certPath = HTTPS.TLS_CERT_PATH;
  await ensureTlsCertificate(certPath, keyPath);

  app.get("/", async (c) => {
    return c.text("hello world");
  });

  // public server status consumed by the growserver-cache website status panel
  app.get("/status", (c) => {
    const servers = serverManager.getAllServers().map((server) => ({
      label: server.serverLabel,
      port: server.port,
      players: server.playerCount,
      startedAt: server.uptime,
    }));
    const firstServer = serverManager.getAllServers()[0];

    return c.json(
      {
        status: "online",
        name: "GrowServer",
        version: "4.0.0",
        players: serverManager.getTotalPlayersCount(),
        worlds: worldManager.worlds.size,
        servers,
        startedAt: firstServer?.uptime ?? 0,
      },
      200,
      {
        "Access-Control-Allow-Origin": "*",
        "Cache-Control": "no-store",
      },
    );
  });

  app.all("/growtopia/server_data.php", async (c) => {
    const userAgent = c.req.header("user-agent") || "";

    // the ReGrowtopia browser client: answer with the websocket bridge
    // address and permissive CORS so the website origin can reach us
    if (isBrowserUserAgent(userAgent)) {
      const cors = browserCorsHeaders(c.req.header("origin"));

      if (c.req.method === "OPTIONS") {
        return c.body(null, 204, cors);
      }
      if (!isWebBridgeEnabled()) {
        return c.text("web client bridge is disabled on this server", 503, cors);
      }

      logger.info({ origin: c.req.header("origin") || undefined }, "server data response generated for web client");
      return c.text(createWebLoginText(), 200, { ...cors, "Content-Type": "text/html" });
    }

    const body = await c.req.parseBody();

    const protocol = typeof body["protocol"] === "string" ? body["protocol"] : "";
    const version = typeof body["version"] === "string" ? body["version"] : "";
    const platform = typeof body["platform"] === "string" ? body["platform"] : "";

    const isValidUserAgent = userAgent.startsWith(HTTPS.USER_AGENT_PREFIX) || HTTPS.USER_AGENTS.includes(userAgent);
    if (!isValidUserAgent || !protocol || !version || !platform) {
      logger.warn(
        { userAgent, protocol, version, platform },
        "rejected server data request with unexpected user agent or body",
      );
      return c.text("forbidden", 403);
    }

    const loginText = createLoginText();
    logger.info({ loginText }, "server data response generated");

    return c.text(loginText);
  });

  Bun.serve({
    fetch: app.fetch,
    hostname: HTTPS.HOST,
    port: HTTPS.PORT,
  });
}
