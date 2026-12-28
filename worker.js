// AquaControl Pro – On-Demand WebSocket-Relay (Cloudflare Workers + Durable Object)

const TANK_RE = /^tank-[1-4]$/;            // Becken 1–4 laut Spezifikation
const MAX_MESSAGE = 16 * 1024;             // Zeichen pro Nachricht
const PUSH_COOLDOWN_MS = 5 * 60 * 1000;    // gleicher Alarm höchstens alle 5 Minuten

const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
  });

const parse = (text) => {
  try { return JSON.parse(text); } catch { return null; }
};

const send = (ws, data) => {
  try { ws.send(typeof data === "string" ? data : JSON.stringify(data)); return true; }
  catch { return false; }
};

// Fernzugriff: nur diese Befehle werden durchgelassen. Alles andere
// (Not-Aus-Überbrückung, Kalibrierung, Unbekanntes) wird abgelehnt.
function allowedCommand(msg) {
  if (!msg || typeof msg !== "object" || Array.isArray(msg)) return null;
  if (msg.cmd === "dose" || msg.cmd === "alarm_confirm") return pinCommand(msg);
  const keys = Object.keys(msg);
  if (keys.length !== 1) return null;
  if (keys[0] === "feed" && typeof msg.feed === "boolean") return { feed: msg.feed };
  if (keys[0] === "cmd" && msg.cmd === "SYNC_NOW") return { cmd: "SYNC_NOW" };
  return null;
}

const ID_RE = /^[A-Za-z0-9-]{8,64}$/;      // Befehls-ID
const ALARM_RE = /^[A-Za-z0-9_-]{1,64}$/;  // Alarm-ID

// Befehle mit PIN: nur Form prüfen. PIN und Grenzwerte prüft allein die Box.
function pinCommand(m) {
  const { cmd, id, pin } = m;
  if (typeof id !== "string" || !ID_RE.test(id)) return null;
  if (typeof pin !== "string" || !/^\d{4}$/.test(pin)) return null;
  if (cmd === "dose") {
    const { channel, ml } = m;
    if (Object.keys(m).length !== 5) return null;
    if (!Number.isInteger(channel) || channel < 1 || channel > 16) return null;
    if (typeof ml !== "number" || !(ml >= 0.1 && ml <= 100)) return null;
    return { cmd, id, channel, ml, pin };
  }
  if (Object.keys(m).length !== 4) return null;
  if (typeof m.alarm_id !== "string" || !ALARM_RE.test(m.alarm_id)) return null;
  return { cmd, id, alarm_id: m.alarm_id, pin };
}

export class AquaBridge {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.lastSaved = 0;
    this.latest = null;
    this.pinTimes = [];
    // Heartbeat wird beantwortet, ohne das Durable Object aufzuwecken
    state.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  open(role) {
    return this.state.getWebSockets(role).filter((ws) => ws.readyState === 1);
  }

  broadcast(data) {
    for (const ws of this.open("client")) send(ws, data);
  }

  notifyViewers() {
    const count = this.open("client").length;
    for (const ws of this.open("aquarium")) send(ws, { type: "system", clients: count });
  }

  async fetch(request) {
    if ((request.headers.get("Upgrade") || "").toLowerCase() !== "websocket") {
      return new Response("WebSocket erwartet.", { status: 426 });
    }
    const role = new URL(request.url).searchParams.get("role") === "aquarium" ? "aquarium" : "client";
    const [client, server] = Object.values(new WebSocketPair());

    if (role === "aquarium") {
      for (const old of this.open("aquarium")) old.close(1000, "Reconnect");
      this.state.acceptWebSocket(server, ["aquarium"]);
      this.broadcast({ type: "system", aquarium_online: true });
      this.notifyViewers();
    } else {
      this.state.acceptWebSocket(server, ["client"]);
      const aquarium = this.open("aquarium")[0];
      send(server, { type: "welcome", aquarium_online: Boolean(aquarium) });
      const last = this.latest || (await this.state.storage.get("lastState"));
      if (last) {
        send(server, last.data);
        send(server, { type: "system", state_time: last.time });
      }
      if (aquarium) send(aquarium, { cmd: "SYNC_NOW" });
      this.notifyViewers();
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, message) {
    if (typeof message !== "string" || message.length > MAX_MESSAGE) return;
    const msg = parse(message);

    if (this.state.getTags(ws).includes("aquarium")) {
      if (msg?.type === "alarm") return this.handleAlarm(ws, msg);
      if (msg?.type === "state") {
        const now = Date.now();
        this.latest = { data: message, time: now };
        // Schreibzugriffe sparen: höchstens alle 30 s dauerhaft speichern
        if (now - this.lastSaved > 30000) {
          this.lastSaved = now;
          await this.state.storage.put("lastState", this.latest);
        }
      }
      this.broadcast(message);
      return;
    }

    const command = allowedCommand(msg);
    if (!command) return send(ws, { type: "error", message: "Befehl ist aus der Ferne gesperrt." });
    const fail = (code) => send(ws, { type: "result", id: command.id, ok: false, code });
    if (command.pin) {
      // Bremse im Relay: höchstens 10 PIN-Befehle pro Minute und Becken
      const now = Date.now();
      this.pinTimes = this.pinTimes.filter((t) => now - t < 60000);
      if (this.pinTimes.length >= 10) return fail("RATE_LIMIT");
      this.pinTimes.push(now);
      command.ts = now; // Serverzeit, die Box verwirft alte Befehle
    }
    const aquarium = this.open("aquarium")[0];
    if (!aquarium || !send(aquarium, command)) {
      if (command.id) return fail("OFFLINE");
      send(ws, { type: "error", message: "Aquarium momentan offline." });
    }
  }

  async handleAlarm(ws, msg) {
    const alarm = {
      type: "alarm",
      id: String(msg.id || "").slice(0, 64),
      severity: String(msg.severity || "critical"),
      title: String(msg.title || "Alarm").slice(0, 100),
      message: String(msg.message || "").slice(0, 500),
      time: Date.now()
    };
    this.broadcast(alarm);

    // Push nur bei kritischen Alarmen
    let pushed = false;
    if (alarm.severity === "critical" && this.env.NTFY_TOPIC) {
      const key = "push:" + alarm.title;
      const previous = (await this.state.storage.get(key)) || 0;
      if (alarm.time - previous < PUSH_COOLDOWN_MS) {
        pushed = true; // wurde kurz zuvor bereits gemeldet
      } else {
        pushed = await this.push(alarm);
        if (pushed) await this.state.storage.put(key, alarm.time);
      }
    }
    send(ws, { type: "push_status", title: alarm.title, pushed });
  }

  async push(alarm) {
    const headers = { "Content-Type": "application/json" };
    if (this.env.NTFY_TOKEN) headers.Authorization = "Bearer " + this.env.NTFY_TOKEN;
    try {
      // JSON-Format, damit Umlaute in Titel und Text erhalten bleiben
      const res = await fetch(this.env.NTFY_SERVER || "https://ntfy.sh", {
        method: "POST",
        headers,
        body: JSON.stringify({
          topic: this.env.NTFY_TOPIC,
          title: "AquaControl Pro: " + alarm.title,
          message: alarm.message || alarm.title,
          priority: 5,
          tags: ["rotating_light"]
        })
      });
      if (!res.ok) console.log("Push fehlgeschlagen, Status", res.status);
      return res.ok;
    } catch (e) {
      console.log("Push fehlgeschlagen:", e.message);
      return false;
    }
  }

  async webSocketClose(ws) {
    this.drop(ws);
  }

  async webSocketError(ws) {
    this.drop(ws);
  }

  drop(ws) {
    const wasAquarium = this.state.getTags(ws).includes("aquarium");
    try { ws.close(1000, "Ende"); } catch {}
    if (!wasAquarium) return this.notifyViewers();
    if (!this.open("aquarium").some((other) => other !== ws)) {
      this.broadcast({ type: "system", aquarium_online: false });
    }
  }
}

async function tokenOk(given, expected) {
  if (!given || !expected) return false;
  const enc = new TextEncoder();
  const [a, b] = await Promise.all(
    [given, expected].map((v) => crypto.subtle.digest("SHA-256", enc.encode(v)))
  );
  const x = new Uint8Array(a), y = new Uint8Array(b);
  return x.reduce((diff, byte, i) => diff | (byte ^ y[i]), 0) === 0;
}

const isPrivateIp = (ip) =>
  /^(10\.\d{1,3}|192\.168|172\.(1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}$/.test(ip || "");

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // 1. Setup-Rücksprung: niemals mit Token in der Adresse
    if (url.pathname === "/finish-setup") {
      const ip = url.searchParams.get("local_ip");
      const host = isPrivateIp(ip) ? ip : "aquacontrol.local";
      return Response.redirect(`http://${host}/setup/remote?worker=${encodeURIComponent(url.origin)}`, 302);
    }

    // 2. Weboberfläche (enthält selbst keine Daten; der Token wird im Browser eingegeben)
    if (url.pathname === "/") {
      return new Response(PAGE, {
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Referrer-Policy": "no-referrer",
          "X-Frame-Options": "DENY",
          "Cache-Control": "no-store"
        }
      });
    }

    if (url.pathname !== "/ping" && url.pathname !== "/ws") {
      return json({ status: "error", message: "Nicht gefunden." }, 404);
    }

    // 3. Token-Prüfung (Box: Header, Browser-WebSocket: Query-Parameter)
    const token = request.headers.get("X-Auth-Token") || url.searchParams.get("token");
    if (!(await tokenOk(token, env.AUTH_TOKEN))) {
      return json({ status: "error", message: "AUTH_TOKEN fehlt oder ist ungültig." }, 401);
    }

    // 4. Verbindungstest
    if (url.pathname === "/ping") {
      return json({ status: "ok", mode: "realtime-websocket", push: Boolean(env.NTFY_TOPIC) });
    }

    // 5. WebSocket-Brücke, getrennt je Becken
    const tank = url.searchParams.get("tank") || "tank-1";
    if (!TANK_RE.test(tank)) return json({ status: "error", message: "Unbekanntes Becken." }, 400);
    return env.AQUA_BRIDGE.get(env.AQUA_BRIDGE.idFromName(tank)).fetch(request);
  }
};

const PAGE = `<!DOCTYPE html><html lang="de"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>AquaControl Pro (Fernzugriff)</title>
<style>
body{font-family:system-ui,sans-serif;background:#0b1120;color:#f8fafc;margin:0;padding:16px}
.top,.box{background:#1e293b;padding:14px 18px;border-radius:14px;margin-bottom:16px}
.top{display:flex;gap:10px;justify-content:space-between;align-items:center;flex-wrap:wrap}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(145px,1fr));gap:12px;margin-bottom:16px}
.card{background:#162032;border:1px solid #334155;border-radius:14px;padding:14px}
.card h4{margin:0 0 6px;color:#94a3b8;font-size:13px}
.val{font-size:24px;font-weight:700}
button,input,select{font-size:16px;border-radius:10px;border:1px solid #334155;padding:12px;background:#0b1120;color:#f8fafc}
button{background:#0f766e;border:0;font-weight:600;cursor:pointer}
button:disabled{opacity:.5}
.wide{width:100%;box-sizing:border-box;margin-bottom:8px}
.badge{padding:4px 10px;border-radius:20px;font-size:12px;background:#b45309}
#msg{color:#fbbf24;min-height:1.4em}
</style></head><body>
<div class="top"><b>AquaControl Pro</b>
<select id="tank"><option value="tank-1">Becken 1</option><option value="tank-2">Becken 2</option><option value="tank-3">Becken 3</option><option value="tank-4">Becken 4</option></select>
<span class="badge" id="st">Nicht verbunden</span></div>
<div class="box" id="login" hidden>
<input class="wide" id="tok" type="password" placeholder="Geheimwort (AUTH_TOKEN)" autocomplete="current-password">
<button class="wide" id="save">Verbinden</button></div>
<div id="msg"></div>
<div class="grid" id="grid"></div>
<small id="time" style="color:#94a3b8"></small>
<div class="box" id="alarmBox" hidden><h3>Offene Alarme</h3><div id="alarms"></div></div>
<div class="box" id="doseBox" hidden><h3>Manuelle Dosierung</h3>
<select class="wide" id="ch"></select>
<input class="wide" id="ml" type="number" min="0.1" max="100" step="0.1" inputmode="decimal" placeholder="Menge in ml">
<button class="wide" id="dose">Dosieren</button></div>
<div class="box" id="pinBox" hidden><input class="wide" id="pin" type="password" inputmode="numeric" maxlength="4" autocomplete="off" placeholder="Schnell-PIN (4 Ziffern)"></div>
<div class="box"><button class="wide" id="feed" disabled>Fütterungs-Ruhe starten (15 Min.)</button>
<button class="wide" id="logout" style="background:#334155">Abmelden</button></div>
<script>
const FIELDS = [["temp","Temperatur",1,"°C"],["psu","Salzgehalt",1,"PSU"],["ph","pH-Wert",2,""],["kh","Karbonathärte",1,"°dKH"],["ca","Calcium",0,"mg/l"],["mg","Magnesium",0,"mg/l"],["po4","Phosphat",2,"mg/l"],["no3","Nitrat",1,"mg/l"]];
const $ = (id) => document.getElementById(id);
for (const [key, label] of FIELDS) {
  $("grid").insertAdjacentHTML("beforeend", '<div class="card"><h4>' + label + '</h4><div class="val" id="v_' + key + '">--</div></div>');
}
const store = {
  get(k){ try { return localStorage.getItem(k); } catch { return null; } },
  set(k,v){ try { localStorage.setItem(k,v); } catch {} },
  del(k){ try { localStorage.removeItem(k); } catch {} }
};
let token = new URLSearchParams(location.search).get("token") || store.get("aq_token");
if (location.search) history.replaceState(null, "", location.pathname);
$("tank").value = store.get("aq_tank") || "tank-1";
let ws, retry, beat, feeding = false, delay = 1000;

const CODES = {OFFLINE:"Aquarium ist offline.",RATE_LIMIT:"Zu viele Versuche, bitte eine Minute warten.",PIN_WRONG:"PIN ist falsch.",PIN_LOCKED:"PIN ist für 15 Minuten gesperrt.",PIN_NOT_SET:"Bitte zuerst am Display eine PIN festlegen.",EXPIRED:"Befehl war zu alt.",NO_CLOCK:"Die Box hat keine gültige Uhrzeit.",LIMIT_SINGLE:"Menge über dem Limit pro Gabe.",LIMIT_DAILY:"Tageslimit erreicht.",BLOCKED:"Dosierung ist gerade gesperrt.",NOT_REMOTE:"Nur direkt am Becken möglich.",STILL_ACTIVE:"Ursache besteht noch.",UNKNOWN:"Kanal oder Alarm unbekannt.",BUSY:"Box ist beschäftigt.",HARDWARE:"Hardwarefehler, bitte am Becken prüfen."};
let pending = null, isOnline = false;

function lock() {
  for (const b of document.querySelectorAll("#dose, #alarms button")) b.disabled = !isOnline || Boolean(pending);
}
function sendPin(data) {
  const pin = $("pin").value;
  if (!/^[0-9]{4}$/.test(pin)) return void ($("msg").textContent = "Bitte die 4-stellige PIN eingeben.");
  if (pending || !ws || ws.readyState !== 1) return;
  const id = crypto.randomUUID();
  ws.send(JSON.stringify({ ...data, id, pin }));
  $("pin").value = "";
  pending = { id, timer: setTimeout(unknown, 15000) };
  $("msg").textContent = "Wird ausgeführt...";
  lock();
}
function unknown() {
  if (!pending) return;
  clearTimeout(pending.timer); pending = null;
  $("msg").textContent = "Ergebnis unbekannt. Bitte am Becken prüfen, bevor du erneut sendest.";
  lock();
}
function result(d) {
  if (!pending || d.id !== pending.id) return;
  clearTimeout(pending.timer); pending = null;
  $("msg").textContent = d.ok ? "Erledigt." : (CODES[d.code] || "Abgelehnt: " + d.code);
  lock();
}
function showDosers(list) {
  const selected = $("ch").value;
  $("ch").replaceChildren(...list.map((c) => new Option(c.name + " (max. " + c.max_ml + " ml, heute noch " + c.left_today_ml + " ml)", c.channel)));
  if (list.some((c) => String(c.channel) === selected)) $("ch").value = selected;
  $("doseBox").hidden = !list.length;
}
function showAlarms(list) {
  $("alarms").replaceChildren(...list.map((a) => {
    const row = document.createElement("div"), text = document.createElement("p");
    text.textContent = a.title + (a.remote_ack ? "" : " (nur am Becken quittierbar)");
    row.append(text);
    if (a.remote_ack) {
      const b = document.createElement("button");
      b.className = "wide"; b.textContent = "Quittieren";
      b.onclick = () => sendPin({ cmd: "alarm_confirm", alarm_id: a.id });
      row.append(b);
    }
    return row;
  }));
  $("alarmBox").hidden = !list.length;
}
function resetControls() { showDosers([]); showAlarms([]); $("pinBox").hidden = true; $("pin").value = ""; }

function status(text, color) { $("st").textContent = text; $("st").style.background = color; }
function online(on) { status(on ? "Becken online" : "Becken offline", on ? "#15803d" : "#b91c1c"); $("feed").disabled = !on; isOnline = on; lock(); }
function clearValues() { for (const [key] of FIELDS) $("v_" + key).textContent = "--"; $("time").textContent = ""; }

function stop() {
  clearTimeout(retry); clearInterval(beat);
  if (ws) { ws.onclose = ws.onmessage = null; ws.close(); ws = null; }
  $("feed").disabled = true;
  isOnline = false; unknown(); lock();
}

async function connect() {
  stop();
  $("login").hidden = Boolean(token);
  if (!token) return status("Nicht angemeldet", "#b45309");
  status("Verbinde...", "#b45309");
  try {
    const res = await fetch("/ping", { headers: { "X-Auth-Token": token } });
    if (res.status === 401) {
      token = null; store.del("aq_token"); $("login").hidden = false;
      $("msg").textContent = "Geheimwort stimmt nicht.";
      return status("Nicht angemeldet", "#b91c1c");
    }
  } catch { return again(); }
  store.set("aq_token", token);
  stop();
  const proto = location.protocol === "https:" ? "wss://" : "ws://";
  ws = new WebSocket(proto + location.host + "/ws?role=client&tank=" + $("tank").value + "&token=" + encodeURIComponent(token));
  ws.onopen = () => { delay = 1000; $("msg").textContent = ""; beat = setInterval(() => ws.send("ping"), 30000); };
  ws.onclose = again;
  ws.onmessage = (ev) => {
    if (ev.data === "pong") return;
    let d; try { d = JSON.parse(ev.data); } catch { return; }
    if (d.aquarium_online !== undefined) online(d.aquarium_online);
    if (d.state_time) $("time").textContent = "Stand: " + new Date(d.state_time).toLocaleString("de-AT");
    if (d.type === "error") $("msg").textContent = d.message;
    if (d.type === "alarm") $("msg").textContent = "ALARM: " + d.title + " – " + d.message;
    if (d.type === "result") return result(d);
    if (d.type !== "state") return;
    showDosers(Array.isArray(d.dosers) ? d.dosers : []);
    showAlarms(Array.isArray(d.alarms) ? d.alarms : []);
    $("pinBox").hidden = $("doseBox").hidden && $("alarmBox").hidden;
    lock();
    for (const [key, , digits, unit] of FIELDS) {
      $("v_" + key).textContent = Number.isFinite(d[key]) ? d[key].toFixed(digits) + " " + unit : "--";
    }
    $("time").textContent = "Stand: " + new Date().toLocaleString("de-AT");
    feeding = Boolean(d.feeding);
    $("feed").textContent = feeding ? "Fütterungs-Ruhe AKTIV (beenden)" : "Fütterungs-Ruhe starten (15 Min.)";
  };
}

function again() {
  stop();
  status("Getrennt", "#b45309");
  if (!document.hidden) retry = setTimeout(connect, delay);
  delay = Math.min(delay * 2, 30000);
}

$("save").onclick = () => { token = $("tok").value.trim(); $("tok").value = ""; $("msg").textContent = ""; connect(); };
$("logout").onclick = () => { token = null; store.del("aq_token"); clearValues(); resetControls(); connect(); };
$("tank").onchange = () => { store.set("aq_tank", $("tank").value); clearValues(); resetControls(); armed = null; connect(); };
let armed = null;
$("dose").onclick = () => {
  const channel = Number($("ch").value), ml = Number($("ml").value);
  if (!(ml >= 0.1 && ml <= 100)) return void ($("msg").textContent = "Bitte eine Menge zwischen 0,1 und 100 ml eingeben.");
  const key = channel + ":" + ml;
  if (armed !== key) {
    armed = key;
    $("msg").textContent = ml + " ml auf " + $("ch").selectedOptions[0].text.split(" (")[0] + ": zum Bestätigen nochmals tippen.";
    return;
  }
  armed = null;
  sendPin({ cmd: "dose", channel, ml });
};
$("ch").onchange = $("ml").oninput = () => { armed = null; };
$("feed").onclick = () => { if (ws && ws.readyState === 1) ws.send(JSON.stringify({ feed: !feeding })); };
// App im Hintergrund = Verbindung zu (kein unnötiger Datenverkehr)
document.addEventListener("visibilitychange", () => document.hidden ? stop() : connect());
connect();
</script></body></html>`;
