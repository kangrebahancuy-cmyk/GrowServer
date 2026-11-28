# Web Client Integration (ReGrowtopia browser build)

How the `growserver-cache` website makes the server playable straight from the browser, and what each piece on the server side does.

## Architecture

```
Browser (https://growserver-cache.netlify.app)
  ├─ /                     landing page + status panel (fetches GET /status)
  ├─ /play                 ReGrowtopia web client (Emscripten/WASM Growtopia client)
  │   ├─ fetch  /growtopia/server_data.php   -> server|host  port|443  loginurl|...
  │   ├─ fetch  /play/ReGrowtopia-1.52.data  -> 341 MB asset pack (hosted on the VPS, CORS)
  │   └─ wss://  <game host>:443/            -> ENet over WebSocket (subprotocol "binary")
  └─ GrowServer VPS
      ├─ Caddy :443        TLS, websocket upgrades -> localhost:17903, /status -> :17900
      ├─ ws bridge :17903  (src/services/websocket-server.ts) 1 ws message = 1 ENet datagram
      ├─ game server :17091 (ENet over UDP, growtopia.wasm)
      ├─ https server :17900 (server_data.php + GET /status)
      ├─ login server :17901 (dashboard/login/register pages)
      └─ cdn server   :17902 (custom items, falls back to the website)
```

## Pieces

- **WebSocket ENet bridge (`src/services/websocket-server.ts`)** — browsers cannot open raw UDP sockets, so the ReGrowtopia client proxies its ENet stack over a WebSocket (the Emscripten socket shim keeps datagram boundaries: one binary message = one ENet protocol datagram, subprotocol `binary`). The bridge is transport-only: each WebSocket session gets a dedicated connected `node:dgram` UDP socket relaying datagrams to the game server, so the ENet host sees a unique peer per web player. ENet handshakes and the Growtopia protocol run end-to-end unchanged.
- **Config (`configs/server.toml` `[web]`)** — `enabled`, `port` (local bridge listener, default 17903), `public_host`/`public_port` (address advertised to browser clients in server_data.php; 443 when behind Caddy TLS). Existing configs without `[web]` fall back to the defaults.
- **`server_data.php` dual mode (`src/services/https-server.ts`)** — native clients (user agent prefix `UbiServices_SDK`) receive the raw ENet host/port as before; browser user agents receive the public bridge address plus CORS headers (`OPTIONS` preflight included).
- **`GET /status`** — JSON stats (players, worlds, servers, uptime) with `Access-Control-Allow-Origin: *`, consumed by the website status panel.
- **GrowID credential login (`src/game/server/game-server.ts` → `handleGrowIdLogin`)** — the web client and legacy clients show an in-game login dialog and send `tankIDName`/`tankIDPass` in the initial login packet instead of the webview ltoken flow. When both fields are present the credentials are verified against `accounts` (legacy `players.password` fallback), then identity + `loadFromRecord` are applied inline so `enter_game` renders a logged-in player. Empty credentials keep the guest flow. Desktop clients keep the ltoken flow unchanged.
- **Transfer validation (`src/game/player/auth.ts`)** — `validateSubServerTransfer` only accepts registered single-use transfer tokens; the old `token|0` leniency allowed account takeover with a crafted packet and was removed.

## The 341 MB data package

`ReGrowtopia-1.52.data` (341 MB) is the client's asset pack. It is too large for GitHub/Netlify, so it is downloaded once onto the VPS and served by Caddy with CORS for the website origin (see the commented `play.yourdomain.com` block in `src/resources/caddy/Caddyfile`). The website redirects `/play/ReGrowtopia-1.52.data` there. Players cache it in IndexedDB after the first download.

## Local testing

1. `bun run dev` starts the game, HTTP, login, CDN servers **and the websocket bridge** (`ws://127.0.0.1:17903`).
2. In the `growserver-cache` repo run `pnpm dev` and open `http://localhost:4321/play`. The dev build injects `Module.websocket = { url: "ws://127.0.0.1:17903/" }` into the client loader, bypassing TLS.
3. Download the data package once into `growserver-cache/public/play/ReGrowtopia-1.52.data` (see the website README), or set `PUBLIC_DATA_URL`.
4. Register an account on the login page (`http://127.0.0.1:17901/register` or through the website links), then log in with the in-game dialog.

## Known compatibility notes

- The web client speaks the old-style Growtopia login (`tankIDName|tankIDPass|token|...`) and echoes the `meta` line from server_data; the server sends `meta|GrowServer_0` and echoes the client's `protocol`.
- `items.dat` is delivered through the ENet item database packet after login (no CDN dependency for login itself). If the client ever fails to parse the item data, try swapping `.cache/items.dat` with a copy matching the ReGrowtopia 1.52 build and rerun setup.
- `wss://` is the client's default scheme (patched Emscripten shim), so production connections require TLS — always terminate WebSocket traffic on Caddy 443. Local `ws://127.0.0.1` works because localhost is a secure context.
