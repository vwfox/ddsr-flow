# Anmeldung am DDSR-Broker und am MQTT-Broker

Ein DDSR-Broker kann eine Anmeldung verlangen (`DDSR_AUTH_MODE=bearer`), ein MQTT-Broker ein
Client-Zertifikat. Beides gilt für den ganzen Server und steht in der Umgebung, nie in einem Flow.
Ohne diese Variablen verhält sich der Server wie bisher.

| Variable | Bedeutung |
|---|---|
| `DDSR_BROKER_URL` | REST-Basis des Brokers. Vorgabe für neue Flows im Editor (`GET /api/broker-defaults`). |
| `DDSR_TOKEN_URI`, `DDSR_CLIENT_ID`, `DDSR_CLIENT_SECRET` | OAuth 2.0 Client Credentials; alle drei oder keine. `DDSR_TOKEN_SCOPE` ist optional. |
| `DDSR_MQTT_URL` | MQTT-Broker, Vorgabe für neue Flows. `ssl://` und `tls://` gelten wie `mqtts://`. |
| `DDSR_MQTT_CERT`, `DDSR_MQTT_KEY`, `DDSR_MQTT_CA` | Zertifikat, Schlüssel und Zertifizierungsstelle (PEM); alle drei oder keine. |
| `DDSR_SERVICES` | Dienste, die Flow mit seinem Token aufruft (siehe unten). Braucht die Anmeldung. |

Secret, Zertifikat, Schlüssel und CA gehen auch als Datei: `<NAME>_FILE`. Eine halbe Angabe beendet
den Start mit den Namen, die fehlen.

## Wohin die Anmeldung geht

Wer einen Flow bearbeitet, kann jede Broker-URL eintragen. Deshalb:

- Der Token geht nur an URLs unter `DDSR_BROKER_URL` (gleiche Herkunft, ganze Pfadsegmente).
- Er geht mit beim Lesen von Katalog, Modellen, Tags und Registry-Ereignissen und beim Anmelden eines
  Anbieters (`FlowProvider`). Aufrufe von Diensten gehen ohne ihn, außer an die Dienste in `DDSR_SERVICES`.
- Änderungen an Tags brauchen die Anmeldung dessen, der sie macht; der Server leiht seine nicht aus.
- Das Zertifikat gilt nur für Host und Port von `DDSR_MQTT_URL`.
- Sein Name (CN) ist das Segment der Antwort-Topics, das der Broker freigeben kann. `@ddsr/transport-mqtt`
  schreibt dabei `_` für `.` (auch für `/`, `+`, `#`, `*` und Leerzeichen): Aus `flow.own.1` wird
  `…/res/flow_own_1/…`, und so muss es in der Freigabe stehen.

## Dienste, die eine Anmeldung verlangen

`DDSR_SERVICES` nennt die Adressen dieser Dienste, durch Leerzeichen oder Zeilenumbruch getrennt:

```
https://portal.example/api/launcher/notifications=http://gateway:9090/api/launcher/notifications
```

Links steht die Adresse, die der Dienst im Katalog ankündigt, rechts die, unter der dieser Server ihn
erreicht. Ohne `=` ist es dieselbe. Aufrufe unter der linken Adresse (ganze Pfadsegmente) gehen an die
rechte und tragen den Token; eine Weiterleitung dort ist ein Fehler. Alle anderen Aufrufe bleiben, wie sie
sind. Mit `callBase` am Broker zählt die Adresse, die sich daraus ergibt.

- Der Dienst bekommt denselben Token wie der Broker. Nur Dienste eintragen, denen man ihn anvertraut.
- Wer einen Flow bearbeiten darf, ruft diese Dienste mit den Rechten des Servers auf.

## Was der MQTT-Broker erlauben muss

Die Anmeldung allein reicht für Katalog, Modelle und Ereignisse über SSE. Dienste, die nur über MQTT
erreichbar sind, stehen damit im Editor; aufrufen kann Flow sie erst, wenn der MQTT-Broker seinem
Zertifikat die Anfrage-Topics des Dienstes und die eigenen Antwort-Topics freigibt.
