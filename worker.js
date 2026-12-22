javascript
// ============================================================================
// AQUACONTROL PRO (v3.12) – ECHTZEIT-WEBSOCKET & RELAY WORKER (0,00 EUR)
// ============================================================================
export class AquaBridge {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.aquariumSocket = null;
    this.clientSockets = new Set();
    this.lastStateJson = null;
  }

  async fetch(request) {
    const url = new URL(request.url);

    if (request.headers.get("Upgrade") === "websocket") {
      const role = url.searchParams.get("role") || "client"; // "aquarium" oder "client"
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      server.accept();

      if (role === "aquarium") {
        if (this.aquariumSocket) {
          try { this.aquariumSocket.close(1000, "Reconnect"); } catch (e) {}
        }
        this.aquariumSocket = server;
        this.broadcastToClients(JSON.stringify({ type: "system", aquarium_online: true }));

        server.addEventListener("message", (event) => {
          this.lastStateJson = event.data;
          this.broadcastToClients(event.data);
        });

        server.addEventListener("close", () => {
          if (this.aquariumSocket === server) {
            this.aquariumSocket = null;
            this.broadcastToClients(JSON.stringify({ type: "system", aquarium_online: false }));
          }
        });
      } else {
        this.clientSockets.add(server);
        server.send(JSON.stringify({
          type: "welcome",
          aquarium_online: Boolean(this.aquariumSocket)
        }));
        if (this.lastStateJson) {
          server.send(this.lastStateJson);
        }
        if (this.aquariumSocket) {
          try { this.aquariumSocket.send(JSON.stringify({ cmd: "SYNC_NOW" })); } catch (e) {}
        }

        server.addEventListener("message", (event) => {
          if (this.aquariumSocket) {
            try {
              this.aquariumSocket.send(event.data);
            } catch (e) {
              server.send(JSON.stringify({ type: "error", message: "Aquarium momentan offline." }));
            }
          } else {
            server.send(JSON.stringify({ type: "error", message: "Aquarium momentan offline." }));
          }
        });

        server.addEventListener("close", () => {
          this.clientSockets.delete(server);
        });
      }

      return new Response(null, { status: 101, webSocket: client });
    }

    return new Response("AquaControl Pro Bridge bereit.", { status: 200 });
  }

  broadcastToClients(message) {
    for (const sock of this.clientSockets) {
      try { sock.send(message); } catch (e) { this.clientSockets.delete(sock); }
    }
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // 1. Automatischer Setup-Ruecksprung nach 1-Klick-Deploy (inkl. Android-IP-Fallback)
    if (url.pathname === "/finish-setup") {
      const localIp = url.searchParams.get("local_ip");
      const baseHost = localIp && /^[0-9.]+$/.test(localIp) ? localIp : "aquacontrol.local";
      const target = `http://${baseHost}/api/cloud/callback?url=${encodeURIComponent(url.origin)}&token=${encodeURIComponent(env.AUTH_TOKEN || "")}`;
      return Response.redirect(target, 302);
    }

    // 2. Geheimwort-Pruefung (AUTH_TOKEN)
    const token = request.headers.get("X-Auth-Token") || url.searchParams.get("token");
    if (!env.AUTH_TOKEN || token !== env.AUTH_TOKEN) {
      return new Response(
        JSON.stringify({
          status: "error",
          message: "Zugriff verweigert: AUTH_TOKEN fehlt oder stimmt nicht ueberein."
        }),
        { status: 401, headers: { "Content-Type": "application/json" } }
      );
    }

    // 3. Verbindungstest (/ping)
    if (url.pathname === "/ping") {
      return new Response(
        JSON.stringify({
          status: "ok",
          mode: "realtime-websocket",
          message: "Cloudflare Echtzeit-Worker ist aktiv!"
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }

    // 4. Weiterleitung an die stehende WebSocket-Bruecke (/ws, inkl. Multibecken-Trennung)
    if (url.pathname === "/ws") {
      const tankName = url.searchParams.get("tank") || "main-aquarium";
      const id = env.AQUA_BRIDGE.idFromName(tankName);
      const stub = env.AQUA_BRIDGE.get(id);
      return stub.fetch(request);
    }

    return new Response(
      `<html><body style="font-family:sans-serif;text-align:center;padding:40px;">
        <h2>AquaControl Pro Echtzeit-Worker ist aktiv!</h2>
        <p><a href="/finish-setup" style="display:inline-block;padding:14px 24px;background:#0284c7;color:#fff;text-decoration:none;border-radius:8px;font-weight:bold;">Zurueck zu AquaControl (Setup abschliessen)</a></p>
        <p style="font-size:13px;color:#64748b;margin-top:20px;">Falls dein Smartphone <b>aquacontrol.local</b> nicht oeffnet, gib deine lokale IP an:<br><code>/finish-setup?local_ip=192.168.1.50</code></p>
      </body></html>`,
      { status: 200, headers: { "Content-Type": "text/html; charset=utf-8" } }
    );
  }
};
