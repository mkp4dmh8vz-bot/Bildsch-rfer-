# Lizenzen der verwendeten Komponenten

Der Bildschärfer selbst (HTML/JavaScript) wurde für dieses Repository erstellt.
Die KI-Modelle und die Laufzeitbibliothek stammen aus diesen Projekten
(vollständige Lizenztexte im Ordner [`lizenzen/`](lizenzen/)):

| Komponente | Datei(en) | Lizenz | Quelle |
|---|---|---|---|
| Real-ESRGAN x4plus, general v3, anime 6B (Hochskalierung) | `modelle/foto.onnx.*`, `schnell.onnx`, `grafik.onnx` | BSD-3-Clause, © 2021 Xintao Wang | https://github.com/xinntao/Real-ESRGAN |
| GFPGAN v1.4 (Gesichtsrestaurierung) | `modelle/gesicht_teil*.onnx`, `modelle/gesicht_linear.bin` | Apache License 2.0, © 2021 THL A29 Limited (Tencent) | https://github.com/TencentARC/GFPGAN |
| RetinaFace MobileNet-0.25 (Gesichtserkennung, Gewichte über facexlib) | `modelle/erkennung.onnx` | MIT, © 2019 biubug6 / © 2020 Xintao Wang | https://github.com/biubug6/Pytorch_Retinaface, https://github.com/xinntao/facexlib |
| ONNX Runtime Web 1.30.0 | `ort/` | MIT, © Microsoft Corporation | https://github.com/microsoft/onnxruntime |

## Änderungen an den Modellen
Die Original-Gewichte (PyTorch) wurden ins ONNX-Format umgewandelt, damit sie im Browser laufen:
- Real-ESRGAN: Gewichte als float16 gespeichert (Rechnung in float32), ausgegebene Bilder praktisch identisch (Abweichung ≤ 1/255).
- GFPGAN: Gewichte als int8 pro Ausgangskanal gespeichert (Rechnung in float32); die große lineare Schicht
  `final_linear` (8192×4096) als 4-Bit-Blockquantisierung (Blockgröße 32) in `gesicht_linear.bin` –
  diese eine Schicht rechnet die App selbst in JavaScript.
  Abweichung zum Original ca. 45–50 dB PSNR;
  feste statt zufälliger Rauschmuster (`randomize_noise=False`); Ein-/Ausgabe auf den Wertebereich 0…1 umgerechnet.
- RetinaFace: Farbumrechnung (RGB → BGR, Mittelwertabzug) in den Graph übernommen.
- GFPGAN ist in 33 Teilmodelle zerlegt, die nacheinander rechnen (gleiches Ergebnis, Abweichung < 0,0001) –
  so passt die Gesichts-KI in den Speicher eines iPhones.
- ONNX Runtime Web wird unverändert verwendet.
- Große Dateien sind in Teile (≤ 18 MB) zerlegt; die App setzt sie beim Laden wieder zusammen.
