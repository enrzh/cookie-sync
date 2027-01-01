# Leitplanken

## Ziel

Cookie Sync hält die Logins der eigenen Browser über den eigenen Server synchron, Ende-zu-Ende verschlüsselt. Kein Cloud-Dienst, kein Konto, keine fremden Nutzer.

## Architektur

- **Server (`server/`) ist Rust und bleibt Rust.** Klein, wenige bekannte Abhängigkeiten. Er sieht nur Chiffrat und zufällig wirkende IDs.
- **Erweiterung (`extension/`) ist Manifest V3**, reines JavaScript ohne Laufzeit-Abhängigkeiten. Chrome lädt den Ordner unverändert; für Firefox ändert `scripts/build-firefox.ts` nur das Manifest. Jede Änderung muss in beiden laufen.
- **Aufteilung:** `lib.js` reine Funktionen ohne `chrome.*`, `background.js` Zustand und Sync, `popup.js` Anzeige. Der Hintergrund prüft Eingaben selbst und verlässt sich nicht auf das Popup.
- **Eingefroren:** Protokoll, Datenbankschema, Schlüsselableitung und Datensatzformat. Ergänzen ja, ändern nein. Alte Versionen müssen weiter synchronisieren.
- **Ausnahmen:** Zusätze und entfernte Standardseiten getrennt speichern, damit neue Standardseiten auch bei bestehenden Installationen greifen.

## Prüfen

- `./scripts/verify.sh` muss am fertigen Commit mit Exit 0 enden (Typecheck, Unit-Tests, Firefox-Build, Rust-Format, Clippy, Rust-Tests).
- Browsertests (`bun run test:e2e`, `bun run test:soak`) nur mit leerem, temporärem Profil und erfundenen Daten (`*.test`). `TMPDIR` bestimmt, wo die Profile liegen.
- Änderungen an Krypto, Datensätzen oder Löschschutz brauchen einen eigenen Test.

## No-Gos

- Kein echtes Browserprofil, kein echter Sync-Code, keine echten Cookies, Serveradressen oder persönlichen Daten in Tests, Commits, Issues oder Logs.
- Kein Klartext und kein Schlüssel an den Server; der Sync-Code gehört in keinen Export.
- Keine Telemetrie, kein nachgeladener Code, keine zusätzlichen Berechtigungen ohne ausdrückliche Entscheidung.
- Keine Eingabe still verwerfen: ungültiger Import ändert nichts, ungespeicherte Änderungen bleiben stehen.
- Kein Push, Merge, Release, Store-Upload oder Deployment ohne Freigabe für genau diesen Stand.
