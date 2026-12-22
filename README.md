# aquacontrol-pro-relay

Kostenloser, datensparsamer **Echtzeit-Fernzugriff (0,00 EUR)** für deine **AquaControl Pro** DIY-Riffaquarium-Steuerung – komplett ohne Router-Portfreigabe, ohne DynDNS und ohne IT-Vorkenntnisse.

[![Deploy to Cloudflare](https://cloudflare.com)](https://cloudflare.com)

*(Hinweis für Projekt-Ersteller: Ersetze `DEIN-GITHUB-NAME/aquacontrol-pro-relay` im Link oben durch deinen echten GitHub-Benutzernamen und Repository-Namen.)*

---

## ✨ Wie dieses Relay funktioniert

* **0 Datenverkehr im Alltag (Funkstille):** Solange du deine AquaControl-App am Handy geschlossen hast und kein Alarm vorliegt, hält dein aktives Master-Modul (egal ob Solo-Modul oder Modul 4 mit ESP32-P4) lediglich eine stillstehende, TLS-verschlüsselte WebSocket-Leitung offen.
* **< 0,2 Sekunden Echtzeit bei Bedienung:** Sobald du die App unterwegs öffnest oder einen Befehl sendest (z. B. *Fütterungs-Ruhe*, *Manuelle Dosierung*, *Not-Aus quittieren*), wird er ohne Wartezeit direkt an dein Aquarium durchgeleitet.
* **Sofort-Push bei Alarmen:** Bei kritischen Ereignissen (z. B. Überlauf-Schwimmer, Abschäumertopf voll, Temperatur-Alarm) sendet das Becken sofort eine Push-Nachricht auf dein Smartphone.
* **100 % isolierte Einzel-Instanz (Datenschutz):** Beim 1-Klick-Deploy kopiert Cloudflare diese Vorlage in dein **eigenes, privates Cloudflare-Konto**. Niemand sonst hat Zugriff auf deine URL, dein Geheimwort (`AUTH_TOKEN`) oder deine Aquarium-Daten.
