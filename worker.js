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
      const role = url.searchParams.get("role") || "client";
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

    // 1. Setup-Ruecksprung (/finish-setup)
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
        JSON.stringify({ status: "ok", mode: "realtime-websocket" }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }

    // 4. Stehende WebSocket-Bruecke (/ws)
    if (url.pathname === "/ws") {
      const tankName = url.searchParams.get("tank") || "main-aquarium";
      const id = env.AQUA_BRIDGE.idFromName(tankName);
      const stub = env.AQUA_BRIDGE.get(id);
      return stub.fetch(request);
    }

    // 5. Mobile Fernzugriff-Weboberflaeche (Live-Wasserwerte + Steuerung)
    return new Response(
      `<!DOCTYPE html><html lang="de"><head><meta charset="utf-8">
      <meta name="viewport" content="width=device-width,initial-scale=1">
      <title>AquaControl Pro (Fernzugriff)</title>
      <style>
        body{font-family:system-ui,sans-serif;background:#0b1120;color:#f8fafc;margin:0;padding:16px}
        .top{display:flex;justify-content:space-between;align-items:center;background:#1e293b;padding:14px 20px;border-radius:14px;margin-bottom:16px}
        .grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(145px,1fr));gap:12px;margin-bottom:18px}
        .card{background:#162032;border:1px solid #0284c7;border-radius:14px;padding:14px}
        .card h4{margin:0 0 6px;color:#94a3b8;font-size:13px}
        .card .val{font-size:24px;font-weight:700}
        .box{background:#162032;border-radius:14px;padding:18px;margin-bottom:16px}
        button{background:#1d4ed8;color:#fff;border:none;padding:14px;border-radius:10px;font-size:16px;font-weight:600;width:100%;cursor:pointer}
        .badge{padding:4px 10px;border-radius:20px;font-size:12px;background:#ea580c}
      </style></head><body>
      <div class="top"><div><b>AquaControl Pro</b> <small style="color:#94a3b8">Cloudflare Live</small></div>
      <span class="badge" id="st">Verbinde...</span></div>
      <div class="grid">
        <div class="card"><h4>Temperatur</h4><div class="val" id="v_temp">--</div></div>
        <div class="card"><h4>Salzgehalt</h4><div class="val" id="v_psu">--</div></div>
        <div class="card"><h4>pH-Wert</h4><div class="val" id="v_ph">--</div></div>
        <div class="card"><h4>Karbonathaerte</h4><div class="val" id="v_kh">--</div></div>
        <div class="card"><h4>Calcium (Ca)</h4><div class="val" id="v_ca">--</div></div>
        <div class="card"><h4>Magnesium</h4><div class="val" id="v_mg">--</div></div>
        <div class="card"><h4>Phosphat PO4</h4><div class="val" id="v_po4">--</div></div>
        <div class="card"><h4>Nitrat NO3</h4><div class="val" id="v_no3">--</div></div>
      </div>
      <div class="box"><h3>Fernsteuerung</h3>
      <button id="btn_feed" onclick="toggleFeed()">Fuetterungs-Ruhe starten (15 Min.)</button></div>
      <script>
        const tok = new URLSearchParams(location.search).get("token");
        const wsProto = location.protocol === "https:" ? "wss:" : "ws:";
        const ws = new WebSocket(wsProto + "//" + location.host + "/ws?role=client&token=" + encodeURIComponent(tok));
        let feeding = false;
        ws.onmessage = (ev) => {
          const d = JSON.parse(ev.data);
          if (d.aquarium_online !== undefined) {
            const b = document.getElementById("st");
            b.innerText = d.aquarium_online ? "Becken Online" : "Becken Offline";
            b.style.background = d.aquarium_online ? "#16a34a" : "#dc2626";
          }
          if (d.type === "state") {
            document.getElementById("v_temp").innerText = d.temp.toFixed(1) + " °C";
            document.getElementById("v_psu").innerText = d.psu.toFixed(1) + " PSU";
            document.getElementById("v_ph").innerText = d.ph.toFixed(2);
            document.getElementById("v_kh").innerText = d.kh.toFixed(1) + " °dKH";
            document.getElementById("v_ca").innerText = Math.round(d.ca) + " mg/l";
            document.getElementById("v_mg").innerText = Math.round(d.mg) + " mg/l";
            document.getElementById("v_po4").innerText = d.po4.toFixed(2) + " mg/l";
            document.getElementById("v_no3").innerText = d.no3.toFixed(1) + " mg/l";
            feeding = d.feeding;
            document.getElementById("btn_feed").innerText = feeding ? "Fuetterungs-Ruhe AKTIV (Beenden)" : "Fuetterungs-Ruhe starten (15 Min.)";
          }
        };
        function toggleFeed() { ws.send(JSON.stringify({ feed: !feeding })); }
      </script></body></html>`,
      { status: 200, headers: { "Content-Type": "text/html; charset=utf-8" } }
    );
  }
};
