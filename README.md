# aquacontrol-pro-relay

Datensparsamer **Echtzeit-Fernzugriff** für die **AquaControl Pro** Riffaquarium-Steuerung, ohne Portfreigabe und ohne DynDNS. Für ein privates Becken ist der kostenlose Cloudflare-Tarif gedacht (Limits bitte bei Cloudflare prüfen).

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/DEIN-GITHUB-NAME/aquacontrol-pro-relay)

> Projekt-Ersteller: `DEIN-GITHUB-NAME` ersetzen. Das Repository muss öffentlich sein.

## Einrichtung

### Variante A: per Knopf
1. Auf **Deploy to Cloudflare** klicken und mit dem eigenen Cloudflare-Konto anmelden.
2. Bei `AUTH_TOKEN` ein langes Zufallswort eintragen (mindestens 32 Zeichen) und sicher notieren.
3. Die angezeigte Adresse `https://aquacontrol-pro-relay.<name>.workers.dev` notieren.

### Variante B: per Kommandozeile
```bash
npx wrangler login
npx wrangler deploy
npx wrangler secret put AUTH_TOKEN
```

### Aquarium verbinden
In AquaControl unter **Einstellungen → Cloudflare** die Worker-Adresse und das Geheimwort eingeben, dann **Verbindung testen**. Das Geheimwort wird nie per Weiterleitung übertragen.

### Handy
Worker-Adresse öffnen, Geheimwort eingeben, fertig. Es bleibt im Browser dieses Geräts gespeichert, bis man auf **Abmelden** tippt. Auf fremden Geräten immer abmelden.

## Push-Alarme (optional, über ntfy)
1. App **ntfy** installieren und ein Thema mit langem, zufälligem Namen abonnieren (wer den Namen kennt, kann mitlesen).
2. Denselben Namen als Secret anlegen: `npx wrangler secret put NTFY_TOPIC` (oder im Dashboard unter Settings → Variables and Secrets, Typ *Secret*).
3. Optional `NTFY_TOKEN` (Zugangstoken eines ntfy-Kontos) und `NTFY_SERVER` (eigener Server). Ein Konto-Token ist ratsam, falls anonyme Meldungen wegen Rate-Limits abgewiesen werden.

Gesendet werden nur Alarme mit `severity: "critical"`, derselbe Titel höchstens alle 5 Minuten.

**Wichtig:** Bei Stromausfall ist meist auch der Router aus. Dann kommt kein Alarm an, außer Router und Steuerung haben eine Mini-USV oder es gibt ein 4G-Fallback. Alle Schutzfunktionen müssen lokal ohne Cloud arbeiten.

## Schnittstelle für die Haupt-KI-Zentrale

| Zweck | Aufruf |
|---|---|
| Verbindungstest | `GET /ping` mit Header `X-Auth-Token` |
| Becken-Verbindung | `WSS /ws?role=aquarium&tank=tank-1` (bis `tank-4`), Header `X-Auth-Token` |
| Einrichtungs-Rücksprung | `GET /finish-setup?local_ip=192.168.x.x` → `/setup/remote?worker=…` |

Alle Nachrichten, Prüfregeln und Fehlercodes stehen in [PROTOKOLL.md](PROTOKOLL.md).

## Datenschutz
Jeder Deploy läuft im eigenen Cloudflare-Konto. Gespeichert werden der letzte Messwert-Stand je Becken und Zeitpunkte gesendeter Alarme. Bei aktivem Push gehen Alarmtexte an den ntfy-Server. Secrets gehören nie in `wrangler.jsonc` oder Git.
