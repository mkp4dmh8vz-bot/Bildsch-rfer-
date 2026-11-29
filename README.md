# Bildschärfer

**KI-Bildverbesserung direkt im Browser – für iPhone, iPad, Mac und PC.**
Fotos werden **nicht hochgeladen**: Die KI rechnet lokal auf dem Gerät (Grafikchip über WebGPU, sonst CPU).

👉 **App starten:** https://mkp4dmh8vz-bot.github.io/Bildsch-rfer-/

## Funktionen
- **Superresolution** mit Real-ESRGAN: 1×, 2×, 4×, 8×, 16× (ab 8× optional mit zweitem KI-Durchgang)
- **Gesichtsrestaurierung** mit GFPGAN v1.4 inkl. automatischer Gesichtserkennung – ideal für alte, unscharfe Porträts;
  bei Schwarzweiß- und Sepiafotos bleibt der Farbton erhalten
- Modelle: Foto (beste Qualität), Schnell, Grafik
- Feinschliff: Helligkeit, Kontrast, Farbsättigung, Nachschärfen, Drehen, Spiegeln
- Vorher/Nachher-Vergleich mit Zoom (Pinch, Mausrad)
- Sichern direkt in die Fotos-App (iPhone) oder als Download (PC/Mac), PNG oder JPEG
- Offline nutzbar, als App auf dem Home-Bildschirm (Safari → Teilen → „Zum Home-Bildschirm“)

## Grenzen
- Ergebnisgröße: iPhone/iPad max. ca. 12 Megapixel (Speicher von Safari), PC/Mac max. 64 Megapixel
- Die KI ergänzt **plausible** Details (z. B. Augen, Haut, Haare) – sie stellt verlorene Information nicht exakt wieder her.
  Für Beweis- oder Messbilder ungeeignet.
- Beim ersten Start werden die KI-Modelle geladen (Foto 34 MB, Gesichter 73 MB) und danach im Browser gespeichert.
- Rechenzeit: Das Modell „Foto“ braucht pro Megapixel Ausgangsfoto rund 36 Billionen Rechenschritte (4×).
  Auf einem MacBook/iPhone dauert ein großes Foto daher einige Minuten; „Schnell“ ist etwa 15× schneller.

## Technik
Statische Seite (GitHub Pages), [ONNX Runtime Web](https://onnxruntime.ai/) mit WebGPU-Backend,
Modelle im ONNX-Format. Details und Lizenzen: [LIZENZEN.md](LIZENZEN.md).

## Sicherheit
- Fotos verlassen das Gerät nicht; die Seite lädt nur eigene Dateien (strenge Content-Security-Policy,
  kein Datenversand an fremde Server, kein Einbetten in fremde Seiten).
- Alle KI-Modelle werden beim Download per SHA-256-Prüfsumme kontrolliert; ONNX Runtime ist unverändert
  aus dem offiziellen npm-Paket (onnxruntime-web 1.30.0).
