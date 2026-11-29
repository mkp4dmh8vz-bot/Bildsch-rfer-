// Bildschärfer Web v2 – KI-Superresolution (Real-ESRGAN) + Gesichtsrestaurierung (GFPGAN) im Browser.
// Alles läuft lokal auf dem Gerät (WebGPU, sonst CPU): Fotos werden nicht hochgeladen.
import * as ort from './ort/ort.webgpu.min.mjs';

// Sicherheit: nie eingebettet in einer fremden Seite laufen (Schutz vor „Clickjacking“). GitHub Pages kann
// keinen Schutz-Header senden, und der Service-Worker greift in fremden Seiten nicht – darum hier direkt.
if (window.top !== window.self) {
  const a = document.createElement('a');
  a.href = location.href; a.target = '_blank'; a.rel = 'noopener noreferrer';
  a.textContent = 'Bildschärfer in eigenem Fenster öffnen';
  document.body.replaceChildren(a);
  throw new Error('Bildschärfer läuft nicht eingebettet in fremden Seiten.');
}

const lsGet = (k, d) => { try { return localStorage.getItem('bs_' + k) ?? d; } catch { return d; } };
const lsSet = (k, v) => { try { localStorage.setItem('bs_' + k, v); } catch { /* egal */ } };

// ---------- Plattform ----------
const IOS = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const MOBIL = IOS || /Android/i.test(navigator.userAgent);
const MAUS = matchMedia('(hover: hover) and (pointer: fine)').matches;

// ---------- Diagnoseprotokoll ----------
// Die letzten Schritte werden im Browser gespeichert; nach einem Absturz zeigt die App sie an.
function log(text) {
  try {
    const l = JSON.parse(localStorage.getItem('bs_log') || '[]');
    l.push(new Date().toLocaleTimeString('de-DE') + ' ' + text);
    localStorage.setItem('bs_log', JSON.stringify(l.slice(-40)));
  } catch { /* egal */ }
}
const logZeilen = () => { try { return JSON.parse(localStorage.getItem('bs_log') || '[]'); } catch { return []; } };

// ---------- Absturzerkennung ----------
// iOS beendet Webseiten bei Speichermangel hart (Seite lädt neu). Vor jedem schweren Schritt wird die
// Phase gespeichert; steht beim Start noch eine Phase da, ist der letzte Lauf abgestürzt -> Sparmodus.
const PHASEN = { foto: 'beim Öffnen des Fotos', 'sr-laden': 'beim Laden des KI-Modells', sr: 'beim Hochskalieren',
  anzeige: 'beim Anzeigen des Ergebnisses', 'gesicht-laden': 'beim Laden der Gesichts-KI',
  gesicht: 'bei der Gesichtsrestaurierung (Grafikchip)', 'gesicht-cpu': 'bei der Gesichtsrestaurierung (CPU)' };
// „Spur“: der genaue Rechenschritt (z. B. Gesicht 1 · Teil 7) – wird laufend überschrieben, nach einem Absturz protokolliert
const spur = text => lsSet('spur', text);
let absturzHinweis = '';
// Neue App-Version: Notbremsen der alten Version zurücksetzen (die Ursache kann behoben sein)
const APP_VERSION = '2.7.2';
if (lsGet('version', '') !== APP_VERSION) {
  lsSet('version', APP_VERSION);
  if (lsGet('gesicht_abstuerze', '0') !== '0') lsSet('gesichter', '1');
  for (const k of ['sparstufe', 'gesicht_cpu', 'gesicht_abstuerze', 'quelle_klein']) lsSet(k, '0');
  lsSet('phase', ''); lsSet('spur', '');
}
const ABSTURZ = lsGet('phase', '');
{
  const p = ABSTURZ;
  if (p) {
    lsSet('phase', '');
    log('ABSTURZ erkannt in Phase: ' + p + (lsGet('spur', '') ? ' · letzter Schritt: ' + lsGet('spur', '') : ''));
    lsSet('spur', '');
    if (p === 'foto') {
      lsSet('quelle_klein', '1');
      absturzHinweis = 'Fotos werden ab jetzt beim Öffnen stärker verkleinert (max. 6 Megapixel).';
    } else if (p === 'gesicht') {
      // Gesichts-KI auf dem Grafikchip abgestürzt -> nächstes Mal auf der CPU (langsamer, andere Rechenwege)
      lsSet('gesicht_abstuerze', String(+lsGet('gesicht_abstuerze', '0') + 1));
      lsSet('gesicht_cpu', '1');
      absturzHinweis = 'Die Gesichts-KI rechnet ab jetzt auf der CPU (langsamer, dafür ohne Grafikchip).';
    } else if (p.startsWith('gesicht')) {
      lsSet('gesicht_abstuerze', String(+lsGet('gesicht_abstuerze', '0') + 1));
      lsSet('gesichter', '0');
      absturzHinweis = 'Die Gesichtsrestaurierung wurde ausgeschaltet – das Hochskalieren funktioniert weiter.';
    } else {
      const s = Math.min(2, +lsGet('sparstufe', '0') + 1);
      lsSet('sparstufe', String(s));
      absturzHinweis = s >= 2 ? 'Sparmodus Stufe 2: kleinste Kacheln, Hochskalieren auf der CPU (langsamer), Ergebnis max. 8 Megapixel.'
        : 'Sparmodus Stufe 1: kleinere Kacheln, Ergebnis max. 8 Megapixel.';
    }
    absturzHinweis = `Der letzte Durchlauf ist ${PHASEN[p] || 'unterwegs'} abgestürzt. ` + absturzHinweis;
  }
}
const SPAR = +lsGet('sparstufe', '0');

ort.env.wasm.wasmPaths = new URL('./ort/', import.meta.url).href;
// iPhone/iPad: nur 1 Thread (kein gemeinsamer 4-GB-Speicher für Worker), sonst mehrere Kerne wenn isoliert
ort.env.wasm.numThreads = !IOS && self.crossOriginIsolated ? Math.max(1, Math.min(4, (navigator.hardwareConcurrency || 2) - 1)) : 1;
ort.env.logLevel = 'error';

const MAX_PIXEL = SPAR ? 8_000_000 : IOS ? 12_000_000 : 64_000_000;   // iOS: Speicher und Canvas-Grenze (16,7 MP)
const MAX_KANTE = 16_384;
// größere Fotos werden beim Öffnen verkleinert (iPhone nach Absturz beim Öffnen: 6 MP)
const MAX_QUELLE = IOS ? (lsGet('quelle_klein', '0') === '1' ? 6_000_000 : 12_000_000) : 24_000_000;

// ---------- KI-Konstanten ----------
// Kachelgröße T (inkl. 16 px Überlappung je Seite). Größte Zwischenwerte im Modell: 64 Kanäle × (4T)² × 4 Byte
// -> T=256: 268 MB, T=128: 67 MB. Auf dem iPhone daher kleine Kacheln.
const T = SPAR >= 1 ? 96 : IOS ? 128 : 256;
const RAND = 16, KACHEL = T - 2 * RAND;
const S = 4;                                           // alle Hochskalierungsmodelle rechnen 4×
const MODELL_CACHE = 'bildschaerfer-modelle-v3';
// Grafikpuffer: ORT-Standard ('bucket') verwendet Puffer schon während eines Laufs wieder.
// Gemessen (300 Zwischenergebnisse, gleichzeitig ~9 MB): Standard +54 MB, 'lazyRelease' +545 MB, 'simple' +1269 MB.
// 'lazyRelease' (bis v2.4 auf dem iPhone) sammelte also alle Zwischenergebnisse eines Laufs an -> Absturz bei GFPGAN.
// iPhone/iPad: eigenes Grafikchip-Gerät OHNE Zusatzfunktionen (subgroups, shader-f16, timestamp-query) –
// ONNX Runtime nimmt dann nur die einfachsten, verbreitetsten Rechenwege. Alle KI-Sitzungen teilen dieses Gerät,
// und nach jedem Teil der Gesichts-KI wird gewartet, bis der Grafikchip fertig ist (nie mehrere Aufträge in der Schlange).
const EIGENES_GERAET = IOS;
let GERAET = null, gpuFehler = 0;
async function gpuGeraet() {
  if (GERAET) return GERAET;
  const a = await navigator.gpu.requestAdapter();
  if (!a) throw new Error('kein Grafikchip-Adapter');
  const lim = {};   // dieselben Grenzen, die ONNX Runtime selbst anfordert
  for (const k of ['maxBindGroups', 'maxComputeWorkgroupStorageSize', 'maxComputeWorkgroupsPerDimension',
    'maxStorageBufferBindingSize', 'maxBufferSize', 'maxComputeInvocationsPerWorkgroup', 'maxComputeWorkgroupSizeX',
    'maxComputeWorkgroupSizeY', 'maxComputeWorkgroupSizeZ', 'maxStorageBuffersPerShaderStage']) if (a.limits[k] !== undefined) lim[k] = a.limits[k];
  const g = await a.requestDevice({ requiredFeatures: [], requiredLimits: lim });
  g.lost.then(i => { log(`Grafikchip-Gerät verloren: ${i.reason || '?'} ${String(i.message || '').slice(0, 120)}`); if (GERAET === g) GERAET = null; });
  g.addEventListener('uncapturederror', e => { if (gpuFehler++ < 3) log('Grafikchip meldet: ' + String(e.error?.message || e.error).slice(0, 160)); });
  log('Eigenes Grafikchip-Gerät (ohne Zusatzfunktionen) angelegt');
  return (GERAET = g);
}
// Gesichts-KI-Teile: jedes Teil ist ein eigener kurzer Lauf – 'lazyRelease' gibt danach alles frei
async function gpuEp(gesichtsteil) {
  const ep = { name: 'webgpu' };
  if (EIGENES_GERAET) ep.device = await gpuGeraet();
  if (gesichtsteil && (IOS || SPAR)) ep.storageBufferCacheMode = 'lazyRelease';
  // iPhone/iPad: Gesichts-KI im NCHW-Format – ohne Umsortieren der Daten für jede Faltung.
  // Gemessen: Spitze Grafikspeicher 370 statt 530 MB, gleiches Ergebnis (etwas langsamer)
  if (gesichtsteil && IOS) ep.preferredLayout = 'NCHW';
  return ep;
}
const teile = (name, n) => Array.from({ length: n }, (_, i) => `modelle/${name}.onnx.teil${i}`);
const MODELLE = {
  foto: { teile: teile('foto', 2), bytes: 33_813_527, sha256: '77e54e6bf67ac9e23c96848f7bcd4890eadc3c40fe4a85be73d50737258f4c9e', gross: true, kachel: true,
    info: 'Real-ESRGAN x4plus · beste Qualität für Fotos · 34 MB, wird einmalig geladen' },
  schnell: { teile: ['modelle/schnell.onnx'], bytes: 2_451_153, sha256: 'ac0e370f797d99a600d2dd88884c5e3728a14f1afa50b788e5e5dab94c65887a', gross: true, kachel: true,
    info: 'Real-ESRGAN general v3 · viel schneller, weniger Detail · für 8×/16× ungeeignet' },
  grafik: { teile: ['modelle/grafik.onnx'], bytes: 9_046_507, sha256: 'e23276a533c612e7c9945a340a698ae2fa142a770b11e43f36ae945f658ec969', gross: true, kachel: true,
    info: 'Real-ESRGAN anime 6B · für Zeichnungen, Grafiken, Comics (ohne Gesichtsrestaurierung)' },
  erkennung: { teile: ['modelle/erkennung.onnx'], bytes: 1_737_359, sha256: '87d5d8222cd759fb9ef14a815f93168879ad229f88557514dca256a4d1ef236b', gross: false, kachel: false },
};
// Gesichts-KI (GFPGAN) als Kette: 33 Teilmodelle (je höchstens ~128 MB Rechenspeicher), nacheinander gerechnet;
// Zwischenergebnisse bleiben als Grafikpuffer. So entsteht nie der Speicherberg des Gesamtmodells.
// art 'linear': die große lineare Schicht (4096 -> 8192, 4-Bit) rechnet JavaScript selbst (kein Spezialbaustein,
//   kein Zusatzspeicher); art 'alias': reine Umbenennung (Reshape ohne Formänderung) – keine Kopie.
const GESICHT_TEILE = [
  { art: 'onnx', datei: 'modelle/gesicht_teil0.onnx', bytes: 1299, sha256: 'b447fe10fc122c22bb957a784463a6d2e77b865378bd2387d863ae758720c757', ein: ["input"], aus: ["/m/LeakyRelu_output_0"] },
  { art: 'onnx', datei: 'modelle/gesicht_teil1.onnx', bytes: 31145, sha256: 'ec63ee7213dc6b86bcd5fb0ab3c148c7dd5669e204441332cf48763b5bfb4ceb', ein: ["/m/LeakyRelu_output_0"], aus: ["/m/conv_body_down.0/LeakyRelu_1_output_0", "/m/conv_body_down.0/Resize_1_output_0"] },
  { art: 'onnx', datei: 'modelle/gesicht_teil2a.onnx', bytes: 17693665, sha256: '881fe71dec227dabed44a05d1be3878dd74ff7e855cc23562d3ab25b1947bb29', ein: ["/m/conv_body_down.0/LeakyRelu_1_output_0", "/m/conv_body_down.0/Resize_1_output_0"], aus: ["/m/Add_3_output_0", "/m/Reshape_output_0", "/m/condition_scale.0/condition_scale.0.2/Conv_output_0", "/m/condition_scale.1/condition_scale.1.2/Conv_output_0", "/m/condition_scale.2/condition_scale.2.2/Conv_output_0", "/m/condition_shift.0/condition_shift.0.2/Conv_output_0", "/m/condition_shift.1/condition_shift.1.2/Conv_output_0", "/m/condition_shift.2/condition_shift.2.2/Conv_output_0", "/m/conv_body_down.0/Add_output_0", "/m/conv_body_down.1/Add_output_0", "/m/conv_body_down.2/Add_output_0", "/m/conv_body_up.3/LeakyRelu_output_0"] },
  { art: 'linear', datei: 'modelle/gesicht_linear.bin', bytes: 21004288, sha256: 'b79050de371e382e5dd75d8f7b4ee98850136dcac477a4a37fd6316cd642a286', ein: ["/m/Reshape_output_0"], aus: ["/m/Reshape_1_output_0"] },
  { art: 'onnx', datei: 'modelle/gesicht_teil3.onnx', bytes: 3958052, sha256: 'd3d8ffc34428ce9f5f84e4ed33b0345dfc9f0b2bc142457d2247e39e5a4eab1b', ein: ["/m/Add_3_output_0", "/m/conv_body_down.2/Add_output_0", "/m/conv_body_up.3/LeakyRelu_output_0"], aus: ["/m/condition_scale.3/condition_scale.3.2/Conv_output_0", "/m/condition_shift.3/condition_shift.3.2/Conv_output_0", "/m/conv_body_up.4/Add_output_0"] },
  { art: 'onnx', datei: 'modelle/gesicht_teil4.onnx', bytes: 822993, sha256: '6e64cc483af99d3b513d9554b6a9f5d81b7a5050561c57486d4ed182c9f7ee93', ein: ["/m/conv_body_down.1/Add_output_0", "/m/conv_body_up.4/Add_output_0"], aus: ["/m/Add_5_output_0", "/m/condition_scale.4/condition_scale.4.2/Conv_output_0", "/m/condition_shift.4/condition_shift.4.2/Conv_output_0", "/m/conv_body_up.5/LeakyRelu_1_output_0"] },
  { art: 'onnx', datei: 'modelle/gesicht_teil5.onnx', bytes: 9812, sha256: 'f2c37e1ca7f3975a7dcacfc290ac499c707c4d00e2eabb87171d876f90561bcb', ein: ["/m/Add_5_output_0", "/m/conv_body_up.5/LeakyRelu_1_output_0"], aus: ["/m/conv_body_up.5/Add_output_0"] },
  { art: 'onnx', datei: 'modelle/gesicht_teil6.onnx', bytes: 153365, sha256: '9366b9d57fd83bdaabfcb6e8e419486464888b18b95ed7c5a151abd1d11a6177', ein: ["/m/conv_body_down.0/Add_output_0", "/m/conv_body_up.5/Add_output_0"], aus: ["/m/Add_6_output_0", "/m/condition_scale.5/condition_scale.5.2/Conv_output_0", "/m/condition_shift.5/condition_shift.5.2/Conv_output_0"] },
  { art: 'onnx', datei: 'modelle/gesicht_teil7.onnx', bytes: 38742, sha256: 'c1c04e04a029854a28b22acd65f418c80981d3c842a170844ef56f01fa723e3c', ein: ["/m/Add_6_output_0"], aus: ["/m/conv_body_up.6/Resize_output_0"] },
  { art: 'onnx', datei: 'modelle/gesicht_teil8.onnx', bytes: 19682, sha256: '82755ea62f4af975345177298592658ddb6b71ecbc4bc87ecbcf341600361843', ein: ["/m/conv_body_up.6/Resize_output_0"], aus: ["/m/conv_body_up.6/LeakyRelu_1_output_0"] },
  { art: 'onnx', datei: 'modelle/gesicht_teil9.onnx', bytes: 5032, sha256: '37ea6b18cc236fa104c8b1feb5ee66ece67a20ddcc537fccd28bd8e3ab230a38', ein: ["/m/Add_6_output_0"], aus: ["/m/conv_body_up.6/skip/Conv_output_0"] },
  { art: 'onnx', datei: 'modelle/gesicht_teil10.onnx', bytes: 13785202, sha256: 'ff1ba08146c25caff3bc5459b9c017ccd3aa42e80410487aece37d303590a5c7', ein: ["/m/Reshape_1_output_0", "/m/condition_scale.0/condition_scale.0.2/Conv_output_0", "/m/condition_scale.1/condition_scale.1.2/Conv_output_0", "/m/condition_shift.0/condition_shift.0.2/Conv_output_0", "/m/condition_shift.1/condition_shift.1.2/Conv_output_0", "/m/conv_body_up.6/LeakyRelu_1_output_0", "/m/conv_body_up.6/skip/Conv_output_0"], aus: ["/m/condition_scale.6/condition_scale.6.2/Conv_output_0", "/m/condition_shift.6/condition_shift.6.2/Conv_output_0", "/m/stylegan_decoder/style_convs.3/activate/LeakyRelu_output_0", "/m/stylegan_decoder/to_rgbs.0/Add_1_output_0"] },
  { art: 'onnx', datei: 'modelle/gesicht_teil11.onnx', bytes: 11109381, sha256: 'f3728c569c892093e398a4187db511b20a0bd59b1ecf2a92aa478528471d8c35', ein: ["/m/Reshape_1_output_0", "/m/condition_scale.2/condition_scale.2.2/Conv_output_0", "/m/condition_scale.3/condition_scale.3.2/Conv_output_0", "/m/condition_shift.2/condition_shift.2.2/Conv_output_0", "/m/condition_shift.3/condition_shift.3.2/Conv_output_0", "/m/stylegan_decoder/style_convs.3/activate/LeakyRelu_output_0", "/m/stylegan_decoder/to_rgbs.0/Add_1_output_0"], aus: ["/m/stylegan_decoder/style_convs.7/activate/LeakyRelu_output_0", "/m/stylegan_decoder/to_rgbs.2/Add_1_output_0"] },
  { art: 'onnx', datei: 'modelle/gesicht_teil12.onnx', bytes: 1747430, sha256: '87384e01e350f97cc83f0fbb01667606ebfdb03d74b1cc7c4df80ac09c0204ae', ein: ["/m/Reshape_1_output_0", "/m/stylegan_decoder/style_convs.7/activate/LeakyRelu_output_0", "/m/stylegan_decoder/to_rgbs.2/Add_1_output_0"], aus: ["/m/stylegan_decoder/style_convs.8/activate/LeakyRelu_output_0", "/m/stylegan_decoder/to_rgbs.3/Add_1_output_0"] },
  { art: 'onnx', datei: 'modelle/gesicht_teil13.onnx', bytes: 750083, sha256: '4a3c2b1dbb2bbae69a19fc43bbfe79a24be3ccc2f9cc87af042ffe0a2baf7c74', ein: ["/m/Reshape_1_output_0", "/m/condition_scale.4/condition_scale.4.2/Conv_output_0", "/m/condition_shift.4/condition_shift.4.2/Conv_output_0", "/m/stylegan_decoder/style_convs.8/activate/LeakyRelu_output_0"], aus: ["/m/stylegan_decoder/style_convs.9/activate/LeakyRelu_output_0"] },
  { art: 'onnx', datei: 'modelle/gesicht_teil14.onnx', bytes: 576019, sha256: '5c826fab4bc3dec0edf6d517215ae996d9a4302aae4f26b8fbc2be05ecc8ce0d', ein: ["/m/Reshape_1_output_0", "/m/stylegan_decoder/style_convs.9/activate/LeakyRelu_output_0", "/m/stylegan_decoder/to_rgbs.3/Add_1_output_0"], aus: ["/m/stylegan_decoder/style_convs.10/modulated_conv/Reshape_2_output_0", "/m/stylegan_decoder/style_convs.10/modulated_conv/Resize_output_0", "/m/stylegan_decoder/to_rgbs.4/Add_1_output_0"] },
  { art: 'onnx', datei: 'modelle/gesicht_teil15.onnx', bytes: 1193, sha256: '27a3944c57dc58594a2ea749ba6042b6156ddb50d2c52f79bc5f4d2d995d120c', ein: ["/m/stylegan_decoder/style_convs.10/modulated_conv/Reshape_2_output_0", "/m/stylegan_decoder/style_convs.10/modulated_conv/Resize_output_0"], aus: ["/m/stylegan_decoder/style_convs.10/modulated_conv/Conv_output_0"] },
  { art: 'onnx', datei: 'modelle/gesicht_teil16.onnx', bytes: 357504, sha256: '6963b6fd830d929018a0cc2c3935acc7c00b8af8703645584c6cd274a5dbd6ec', ein: ["/m/Reshape_1_output_0", "/m/condition_scale.5/condition_scale.5.2/Conv_output_0", "/m/condition_shift.5/condition_shift.5.2/Conv_output_0", "/m/stylegan_decoder/style_convs.10/modulated_conv/Conv_output_0"], aus: ["/m/stylegan_decoder/style_convs.11/activate/LeakyRelu_output_0"] },
  { art: 'onnx', datei: 'modelle/gesicht_teil17.onnx', bytes: 219256, sha256: '8b66a4ff31a99fb8abce6fff5cd932e587e106c3e5cfc2245ca0fc23e2ac61ab', ein: ["/m/Reshape_1_output_0", "/m/stylegan_decoder/style_convs.11/activate/LeakyRelu_output_0", "/m/stylegan_decoder/to_rgbs.4/Add_1_output_0"], aus: ["/m/stylegan_decoder/style_convs.12/modulated_conv/Reshape_2_output_0", "/m/stylegan_decoder/to_rgbs.5/Add_1_output_0"] },
  { art: 'onnx', datei: 'modelle/gesicht_teil18.onnx', bytes: 807, sha256: 'c616d7cce0cc1622c4f5adb0ea7e545649260cd867a323d4cb16bc38e457f538', ein: ["/m/stylegan_decoder/style_convs.11/activate/LeakyRelu_output_0"], aus: ["/m/stylegan_decoder/style_convs.12/modulated_conv/Resize_output_0"] },
  { art: 'alias', ein: ["/m/stylegan_decoder/style_convs.12/modulated_conv/Resize_output_0"], aus: ["/m/stylegan_decoder/style_convs.12/modulated_conv/Reshape_3_output_0"] },
  { art: 'onnx', datei: 'modelle/gesicht_teil20.onnx', bytes: 697, sha256: '3926f21a6944cd5fb5f503cf335f516fdf27db60240273ef8ce6a18ff06eb18a', ein: ["/m/stylegan_decoder/style_convs.12/modulated_conv/Reshape_2_output_0", "/m/stylegan_decoder/style_convs.12/modulated_conv/Reshape_3_output_0"], aus: ["/m/stylegan_decoder/style_convs.12/modulated_conv/Conv_output_0"] },
  { art: 'alias', ein: ["/m/stylegan_decoder/style_convs.12/modulated_conv/Conv_output_0"], aus: ["/m/stylegan_decoder/style_convs.12/modulated_conv/Reshape_4_output_0"] },
  { art: 'onnx', datei: 'modelle/gesicht_teil22.onnx', bytes: 574, sha256: '7b453b83cfa490cf6e636cec92b0cf43dba39e28664845bd2f4224c4c96ab2b3', ein: ["/m/stylegan_decoder/style_convs.12/modulated_conv/Reshape_4_output_0"], aus: ["/m/stylegan_decoder/style_convs.12/Mul_output_0"] },
  { art: 'onnx', datei: 'modelle/gesicht_teil23.onnx', bytes: 262729, sha256: '15b8e2b6834c56382aee9736f70e6145fd36f02918d9b0926516cbfb1712be88', ein: ["/m/stylegan_decoder/style_convs.12/Mul_output_0"], aus: ["/m/stylegan_decoder/style_convs.12/Add_output_0"] },
  { art: 'onnx', datei: 'modelle/gesicht_teil24.onnx', bytes: 702, sha256: 'c7e3205ac8f7cca8eec9d81bdfbbc5c4fbe732f92c52a40c7e3c08182b85def1', ein: ["/m/stylegan_decoder/style_convs.12/Add_output_0"], aus: ["/m/stylegan_decoder/style_convs.12/Add_1_output_0"] },
  { art: 'onnx', datei: 'modelle/gesicht_teil25.onnx', bytes: 416, sha256: 'd542dfe9a6fc2542294e7b88fc2bce971ab1b5da6d5459d42165987837b9e7d2', ein: ["/m/stylegan_decoder/style_convs.12/Add_1_output_0"], aus: ["/m/stylegan_decoder/style_convs.12/activate/LeakyRelu_output_0"] },
  { art: 'onnx', datei: 'modelle/gesicht_teil26.onnx', bytes: 1119, sha256: 'd2a2e64e7f321a03d1f9eeabc15553285b9fc5c82f17f7d1e60e5dc56c73759f', ein: ["/m/condition_scale.6/condition_scale.6.2/Conv_output_0", "/m/condition_shift.6/condition_shift.6.2/Conv_output_0", "/m/stylegan_decoder/style_convs.12/activate/LeakyRelu_output_0"], aus: ["/m/stylegan_decoder/Add_6_output_0", "/m/stylegan_decoder/Split_6_output_0"] },
  { art: 'onnx', datei: 'modelle/gesicht_teil27.onnx', bytes: 408, sha256: '8edcba505b8bf317ea7f53ea5a1ca88f694a473c2c330334a90f405c7e67c1bd', ein: ["/m/stylegan_decoder/Add_6_output_0", "/m/stylegan_decoder/Split_6_output_0"], aus: ["/m/stylegan_decoder/Concat_6_output_0"] },
  { art: 'onnx', datei: 'modelle/gesicht_teil28.onnx', bytes: 76787, sha256: '2ef8054d2b9a0fa52eb2e3ebfdd351c50b7419d548c5128bd85cce14e13d7896', ein: ["/m/Reshape_1_output_0", "/m/stylegan_decoder/Concat_6_output_0"], aus: ["/m/stylegan_decoder/style_convs.13/modulated_conv/Reshape_2_output_0", "/m/stylegan_decoder/style_convs.13/modulated_conv/Reshape_3_output_0"] },
  { art: 'onnx', datei: 'modelle/gesicht_teil29.onnx', bytes: 695, sha256: 'e1f4aa21d21af72dd58d5f749bc21fb6efbc8540744bc1e25b92bbb547a07d24', ein: ["/m/stylegan_decoder/style_convs.13/modulated_conv/Reshape_2_output_0", "/m/stylegan_decoder/style_convs.13/modulated_conv/Reshape_3_output_0"], aus: ["/m/stylegan_decoder/style_convs.13/modulated_conv/Conv_output_0"] },
  { art: 'alias', ein: ["/m/stylegan_decoder/style_convs.13/modulated_conv/Conv_output_0"], aus: ["/m/stylegan_decoder/style_convs.13/modulated_conv/Reshape_4_output_0"] },
  { art: 'onnx', datei: 'modelle/gesicht_teil31.onnx', bytes: 574, sha256: 'c2202461e9a2cd62c76636aa7e87a1351e6949ad983d70ea3bcdadc85baaefa1', ein: ["/m/stylegan_decoder/style_convs.13/modulated_conv/Reshape_4_output_0"], aus: ["/m/stylegan_decoder/style_convs.13/Mul_output_0"] },
  { art: 'onnx', datei: 'modelle/gesicht_teil32.onnx', bytes: 262729, sha256: '8c5b1edc3d4ed0aebbb717975608ce374c633f051b7dad3136d67d1d7aa5ba86', ein: ["/m/stylegan_decoder/style_convs.13/Mul_output_0"], aus: ["/m/stylegan_decoder/style_convs.13/Add_output_0"] },
  { art: 'onnx', datei: 'modelle/gesicht_teil33.onnx', bytes: 702, sha256: '6cc2e89cf6e40153022a95b766cc74ea7fabc885781844f4c71dee714ecebbb4', ein: ["/m/stylegan_decoder/style_convs.13/Add_output_0"], aus: ["/m/stylegan_decoder/style_convs.13/Add_1_output_0"] },
  { art: 'onnx', datei: 'modelle/gesicht_teil34.onnx', bytes: 35666, sha256: 'c9a205dc451d6967291d368a0c3f68e623a6241dc0434b73f02e4d0ec9c02a86', ein: ["/m/Reshape_1_output_0", "/m/stylegan_decoder/style_convs.13/Add_1_output_0"], aus: ["/m/stylegan_decoder/style_convs.13/activate/LeakyRelu_output_0", "/m/stylegan_decoder/to_rgbs.6/modulated_conv/Reshape_output_0"] },
  { art: 'onnx', datei: 'modelle/gesicht_teil35.onnx', bytes: 4550, sha256: 'c00b2f9a3aeb31128cb20dc6a02b8b6e8b1cb8478e213307ae8b92532b12649e', ein: ["/m/stylegan_decoder/style_convs.13/activate/LeakyRelu_output_0", "/m/stylegan_decoder/to_rgbs.5/Add_1_output_0", "/m/stylegan_decoder/to_rgbs.6/modulated_conv/Reshape_output_0"], aus: ["output"] },
];
GESICHT_TEILE.forEach((t, k) => {
  if (t.datei) MODELLE['gesicht' + k] = { teile: [t.datei], bytes: t.bytes, sha256: t.sha256, gross: false, kachel: false, gesichtsteil: true };
});
// FFHQ-Schablone (5 Punkte: Augen, Nase, Mundwinkel) für 512×512 – wie facexlib/GFPGAN
const VORLAGE = [[192.98138, 239.94708], [318.90277, 240.1936], [256.63416, 314.01935],
  [201.26117, 371.41043], [313.08905, 371.15118]];

// ---------- Hilfen ----------
const $ = id => document.getElementById(id);
const phase = p => lsSet('phase', p || '');
const neuCanvas = (w, h) => { const c = document.createElement('canvas'); c.width = w; c.height = h; return c; };
const freigeben = c => { if (c) { c.width = 0; c.height = 0; } };
const pause = () => new Promise(r => setTimeout(r, 0));
const mp = n => (n / 1e6).toLocaleString('de-DE', { maximumFractionDigits: 1 });
const dauerText = sek => sek < 90 ? `${Math.max(1, Math.ceil(sek))} s` : `${Math.round(sek / 60)} min`;
const ctx2d = c => c.getContext('2d', { willReadFrequently: true });
class Abbruch extends Error {}

function status(text, warn = false) {
  const el = $('status'); el.textContent = text; el.classList.toggle('warn', warn);
}

// ---------- Zustand ----------
const st = {
  quelle: $('cv-vorher'), geladen: false, name: 'bild', entsaettigt: false,
  ki: null, kiFaktor: 0, gesichter: null,
  modell: MODELLE[lsGet('modell', 'foto')]?.kachel ? lsGet('modell', 'foto') : 'foto',
  faktor: 4,
  mehrfach: lsGet('mehrfach', '1') === '1',
  format: lsGet('format', 'image/png'),
  laeuft: false, abbruch: false,
  basis: null, blur: null, ausgabe: null, export: null,
  gpu: null,
};
const sitzungen = {};

// ---------- Segment-Schalter ----------
function segment(id, wert, beiWechsel) {
  const el = $(id);
  const setze = v => { for (const b of el.children) b.classList.toggle('an', b.dataset.v === String(v)); };
  el.addEventListener('click', e => {
    const b = e.target.closest('button');
    if (!b || b.disabled || st.laeuft) return;
    setze(b.dataset.v); beiWechsel(b.dataset.v);
  });
  setze(wert);
  return setze;
}
segment('seg-modell', st.modell, v => { st.modell = v; lsSet('modell', v); $('modell-info').textContent = MODELLE[v].info; });
$('modell-info').textContent = MODELLE[st.modell].info;
const setzeFaktor = segment('seg-faktor', st.faktor, v => { st.faktor = +v; faktorGeaendert(); });
segment('seg-format', st.format, v => { st.format = v; lsSet('format', v); exportVerwerfen(); });
$('cb-mehrfach').checked = st.mehrfach;
$('cb-mehrfach').addEventListener('change', e => { st.mehrfach = e.target.checked; lsSet('mehrfach', st.mehrfach ? '1' : '0'); });
$('cb-gesichter').checked = lsGet('gesichter', '1') === '1';
$('gesicht-optionen').hidden = !$('cb-gesichter').checked;
$('cb-gesichter').addEventListener('change', e => {
  lsSet('gesichter', e.target.checked ? '1' : '0');
  $('gesicht-optionen').hidden = !e.target.checked;
  if (e.target.checked && st.ki && !st.gesichter) status('Für die Gesichtsrestaurierung bitte erneut „Bild verbessern“ tippen.', true);
  if (st.ki) basisNeu();
});
if (MAUS) { $('hilfe-touch').hidden = true; $('hilfe-maus').hidden = false; $('leer-pc').hidden = false; }

// ---------- Foto öffnen (Auswahl, Drag & Drop, Einfügen) ----------
$('b-oeffnen').onclick = $('b-oeffnen2').onclick = () => { if (!st.laeuft) $('datei').click(); };
$('datei').addEventListener('change', async e => {
  const f = e.target.files[0]; e.target.value = '';
  if (f) await neuesBild(f);
});
const bildDatei = liste => [...(liste || [])].find(f => f.type.startsWith('image/') || /\.(heic|heif)$/i.test(f.name));
document.addEventListener('dragover', e => { e.preventDefault(); $('viewer').classList.add('ziel'); });
document.addEventListener('dragleave', e => { if (!e.relatedTarget) $('viewer').classList.remove('ziel'); });
document.addEventListener('drop', e => {
  e.preventDefault(); $('viewer').classList.remove('ziel');
  const f = bildDatei(e.dataTransfer?.files);
  if (f) neuesBild(f);
});
window.addEventListener('paste', e => {
  const f = bildDatei(e.clipboardData?.files);
  if (f && !st.laeuft) { e.preventDefault(); neuesBild(f); }
});

// ---------- Frischer Speicher (iPhone/iPad) ----------
// Der Speicher der KI-Bibliothek (WebAssembly) kann nur wachsen, nie schrumpfen. Darum startet auf dem
// iPhone jeder weitere KI-Durchlauf in einer frisch geladenen Seite: Foto und Einstellungen im Cache
// ablegen (abgewartet, also sicher gespeichert), Seite mit ?weiter=… neu laden, automatisch weitermachen.
// Die Adresse wird vor der schweren Arbeit bereinigt und der Auftrag gelöscht – stürzt die Seite trotzdem
// ab, lädt Safari die bereinigte Adresse und es gibt keine Absturzschleife.
const AUFTRAG_CACHE = 'bildschaerfer-auftrag';
async function frischNeuladen(blob, name) {
  try {
    const c = await caches.open(AUFTRAG_CACHE);
    await c.put('auftrag-bild', new Response(blob, { headers: { 'Content-Type': blob.type || 'image/png' } }));
    await c.put('auftrag-info', new Response(JSON.stringify({ name, faktor: st.faktor, anteil: $('sl-anteil').value,
      gesicht: $('sl-gesicht').value, zeit: Date.now() }), { headers: { 'Content-Type': 'application/json' } }));
    log('Neuladen für frischen Speicher');
    location.replace(location.pathname + '?weiter=' + Date.now());
    return true;
  } catch (e) { log('Neuladen nicht möglich: ' + (e.message || e)); return false; }
}
async function auftragFortsetzen() {
  if (!new URLSearchParams(location.search).has('weiter')) {   // kein Auftrag: liegengebliebenes Foto löschen
    try { await caches.delete(AUFTRAG_CACHE); } catch { /* egal */ }
    return;
  }
  history.replaceState(null, '', location.pathname);   // bereinigen, bevor gerechnet wird
  let c, info, bildAntwort;
  try { c = await caches.open(AUFTRAG_CACHE); info = await c.match('auftrag-info'); bildAntwort = await c.match('auftrag-bild'); } catch { /* nichts */ }
  if (!info || !bildAntwort) { status('Das Foto konnte nach dem Neuladen nicht wiederhergestellt werden – bitte erneut wählen.', true); return; }
  const j = await info.json(), blob = await bildAntwort.blob();
  await c.delete('auftrag-info').catch(() => {}); await c.delete('auftrag-bild').catch(() => {});
  if (Date.now() - (j.zeit || 0) > 10 * 60_000) return;   // veraltet
  await bildLaden(new File([blob], j.name || 'bild.png', { type: blob.type || 'image/png' }));
  if (!st.geladen) return;
  for (const [id, v] of [['sl-anteil', j.anteil], ['sl-gesicht', j.gesicht]]) {
    if (v != null) { $(id).value = v; $('w-' + id.slice(3)).textContent = v + ' %'; }
  }
  const knopf = $('seg-faktor').querySelector(`[data-v="${j.faktor}"]`);
  if (knopf && !knopf.disabled) { st.faktor = +j.faktor; setzeFaktor(st.faktor); groesseAnzeigen(); }
  if (ABSTURZ) return;   // nach einem Absturz nichts automatisch starten
  status('Speicher ist frisch – der Durchlauf startet …'); await pause(); kiStarten();
}
async function neuesBild(datei) {   // ein neues Foto wird direkt geöffnet (altes vorher freigegeben)
  if (st.laeuft) return;
  await bildLaden(datei);
}

// Schwarzweiß-, Sepia- oder stark verblasstes Foto? Dort hängt die Farbe nur von der Helligkeit ab:
// mittlere Farbstreuung innerhalb von 16 Helligkeitsstufen (Farbfotos ≥ 10, S/W/Sepia ≤ 4, gemessen)
function entsaettigtPruefen(c) {
  const p = neuCanvas(128, 128), x = ctx2d(p);
  x.imageSmoothingEnabled = true; x.imageSmoothingQuality = 'high';
  x.drawImage(c, 0, 0, 128, 128);
  const d = x.getImageData(0, 0, 128, 128).data;
  freigeben(p);
  const n = new Float64Array(16), s1 = new Float64Array(32), s2 = new Float64Array(32);
  for (let i = 0; i < d.length; i += 4) {
    const R = d[i], G = d[i + 1], B = d[i + 2];
    const k = Math.min(15, (0.299 * R + 0.587 * G + 0.114 * B) / 16 | 0);
    const cb = -0.1687 * R - 0.3313 * G + 0.5 * B, cr = 0.5 * R - 0.4187 * G - 0.0813 * B;
    n[k]++; s1[k] += cb; s2[k] += cb * cb; s1[16 + k] += cr; s2[16 + k] += cr * cr;
  }
  let summe = 0, gesamt = 0;
  for (let k = 0; k < 16; k++) {
    if (n[k] < 8) continue;
    const sd = j => Math.sqrt(Math.max(0, s2[j] / n[k] - (s1[j] / n[k]) ** 2));
    summe += (sd(k) + sd(16 + k)) * n[k]; gesamt += n[k];
  }
  return gesamt > 0 && summe / gesamt < 6;
}

async function bildLaden(datei) {
  // Altes Foto samt Ergebnis zuerst freigeben – dann liegt nur das neue Foto im Speicher
  freigeben(st.ki); st.ki = null; st.kiFaktor = 0; st.gesichter = null;
  st.basis = st.blur = st.ausgabe = null; exportVerwerfen();
  cvN.width = 1; cvN.height = 1;
  phase('foto');
  log(`Foto öffnen: ${datei.type || 'Typ ?'}, ${mp(datei.size)} MB`);
  const url = URL.createObjectURL(datei);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    log(`Foto dekodiert: ${img.naturalWidth}×${img.naturalHeight} px`);
    let w = img.naturalWidth, h = img.naturalHeight, hinweis = '';
    if (w * h > MAX_QUELLE) {
      const f = Math.sqrt(MAX_QUELLE / (w * h));
      hinweis = ` – zum Rechnen verkleinert von ${w}×${h}`;
      w = Math.floor(w * f); h = Math.floor(h * f);
    }
    const c = st.quelle;
    c.width = w; c.height = h;
    const x = ctx2d(c);
    x.fillStyle = '#fff'; x.fillRect(0, 0, w, h);   // Transparenz -> weiß
    x.imageSmoothingEnabled = true; x.imageSmoothingQuality = 'high';
    x.drawImage(img, 0, 0, w, h);
    img.src = '';
    st.geladen = true;
    st.entsaettigt = entsaettigtPruefen(c);
    st.name = (datei.name || 'bild').replace(/\.[^.]+$/, '') || 'bild';
    const lang = Math.max(w, h);
    st.faktor = lang <= 700 ? 8 : lang <= 1200 ? 4 : lang <= 3000 ? 2 : 1;
    faktorKnoepfe();
    $('leer').hidden = true;
    bedienbar();
    basisNeu(true);
    log(`Foto bereit: ${w}×${h} px${st.entsaettigt ? ', S/W/Sepia' : ''}, Vorschlag ${st.faktor}×`);
    status(`${w}×${h} px${hinweis}${st.entsaettigt ? ' · Schwarzweiß/Sepia erkannt' : ''} – jetzt „Bild verbessern“ tippen.`);
  } catch (err) {
    log('Foto-Fehler: ' + (err.message || err));
    const heic = /\.(heic|heif)$/i.test(datei.name) && !IOS;
    status(heic ? 'HEIC-Fotos kann nur Safari öffnen – bitte am PC als JPEG exportieren oder Safari nutzen.'
      : 'Dieses Bild kann nicht geöffnet werden: ' + (err.message || err), true);
    if (st.geladen) basisNeu(true);   // vorheriges Foto wieder anzeigen
  } finally {
    URL.revokeObjectURL(url);
    phase('');
  }
}

function faktorKnoepfe() {
  if (!st.geladen) return;
  const w = st.quelle.width, h = st.quelle.height;
  let bester = 1;
  for (const b of $('seg-faktor').children) {
    const f = +b.dataset.v, zuGross = w * h * f * f > MAX_PIXEL || Math.max(w, h) * f > MAX_KANTE;
    b.disabled = zuGross;
    b.title = zuGross ? `Zu groß für diesen Browser (max. ${mp(MAX_PIXEL)} Megapixel)` : '';
    if (!zuGross) bester = f;
  }
  if ($('seg-faktor').querySelector(`[data-v="${st.faktor}"]`).disabled) st.faktor = bester;
  setzeFaktor(st.faktor);
  groesseAnzeigen();
}

function groesseAnzeigen() {
  if (!st.geladen) { $('groesse').textContent = ''; return; }
  const w = st.quelle.width, h = st.quelle.height, f = st.faktor;
  $('groesse').textContent = `${w}×${h} → ${w * f}×${h * f} px (${mp(w * h * f * f)} MP)`;
}

function faktorGeaendert() {
  groesseAnzeigen();
  if (st.ki) {
    const sollKi = st.mehrfach ? st.faktor : Math.min(st.faktor, S);
    if (sollKi > st.kiFaktor) {
      status(`Hinweis: KI-Ergebnis ist ${st.kiFaktor}× – für echte ${st.faktor}× bitte erneut „Bild verbessern“ (jetzt nur klassisch vergrößert).`, true);
    }
    basisNeu();
  }
}

// ---------- KI: Modelle laden ----------
// Modell laden: Teile direkt in einen vorab angelegten Puffer streamen (keine Zwischenkopien –
// wichtig fürs iPhone). Beim ersten Mal parallel in den Browser-Cache schreiben.
// Sicherheit: Frisch aus dem Netz geladene Modelle werden per SHA-256 gegen die hier hinterlegte
// Prüfsumme geprüft (beschädigte oder veränderte Dateien werden verworfen, nicht benutzt).
const sha256hex = async bytes => [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))]
  .map(b => b.toString(16).padStart(2, '0')).join('');
async function modellBytes(key, fortschritt, zweiterVersuch = false) {
  const m = MODELLE[key];
  let cache = null;
  try { cache = await caches.open(MODELL_CACHE); } catch { /* privat / nicht verfügbar */ }
  const ges = new Uint8Array(m.bytes); let pos = 0, ausNetz = false;
  for (const url of m.teile) {
    let antwort = cache && await cache.match(url), speichern = null;
    if (!antwort) {
      ausNetz = true;
      antwort = await fetch(url);
      if (!antwort.ok) throw new Error(`Modell-Download fehlgeschlagen (${antwort.status}): ${url}`);
      if (cache) speichern = cache.put(url, antwort.clone()).catch(() => { /* Speicher voll */ });
    }
    const leser = antwort.body.getReader();
    for (;;) {
      const { done, value } = await leser.read();
      if (done) break;
      if (st.abbruch) { leser.cancel(); throw new Abbruch(); }
      if (pos + value.length > ges.length) { pos = -1; leser.cancel(); break; }
      ges.set(value, pos); pos += value.length; fortschritt(pos, m.bytes);
    }
    if (speichern) await speichern;
    if (pos < 0) break;
  }
  if (pos !== ges.length) {   // beschädigter Cache-Eintrag: löschen und einmal neu laden
    if (cache) for (const url of m.teile) await cache.delete(url).catch(() => {});
    if (!zweiterVersuch) return modellBytes(key, fortschritt, true);
    throw new Error('Modelldatei unvollständig – bitte Internetverbindung prüfen und erneut versuchen.');
  }
  if (ausNetz && m.sha256 && await sha256hex(ges) !== m.sha256) {   // Download beschädigt oder verändert
    log(`Prüfsumme falsch: ${key}`);
    if (cache) for (const url of m.teile) await cache.delete(url).catch(() => {});
    if (!zweiterVersuch) return modellBytes(key, fortschritt, true);
    throw new Error('Modelldatei fehlerhaft (Prüfsumme stimmt nicht) – bitte später erneut versuchen.');
  }
  return ges;
}

function geraetAnzeigen(gpu) {
  const kerne = ort.env.wasm.numThreads;
  const modus = SPAR ? ` · Sparmodus Stufe ${SPAR}` : IOS ? ' · speicherschonend' : '';
  $('geraet').innerHTML = (gpu ? 'KI-Rechner: <b>Grafikchip (WebGPU)</b>'
    : `KI-Rechner: CPU (${kerne} ${kerne === 1 ? 'Kern' : 'Kerne'}) – deutlich langsamer${SPAR >= 2 ? '' : ', WebGPU nicht verfügbar'}`) + modus;
}

async function sitzung(key, fortschritt = () => {}, nurCpu = key === 'erkennung') {
  if (sitzungen[key] && !(nurCpu && sitzungen[key].geraet !== 'CPU')) return sitzungen[key];
  if (sitzungen[key]) { try { await sitzungen[key].s.release(); } catch { /* egal */ } delete sitzungen[key]; }
  if (MODELLE[key].gross) {                     // Speicher sparen: nur ein großes Modell gleichzeitig
    for (const k of Object.keys(sitzungen)) {
      if (!MODELLE[k].gross) continue;
      try { await sitzungen[k].s.release(); } catch { /* egal */ }
      delete sitzungen[k];
    }
  }
  let bytes = await modellBytes(key, fortschritt);
  await pause();
  // int8-Gewichte beim Laden auf float32 entpacken (auf dem iPhone bewährt). iPhone/iPad: keine
  // CPU-Speicherreserve (Arena) – freigegebener Speicher steht so dem nächsten Modell wieder zur Verfügung.
  const entpacken = { graphOptimizationLevel: 'all', enableCpuMemArena: !IOS, extra: { session: { disable_quant_qdq: '1' } } };
  // Gesichts-KI-Teile: int8-Gewichte NICHT aufblähen (Grafikspeicher beim Laden 122 statt 406 MB, gemessen);
  // Ausgaben bleiben als Grafikpuffer für das nächste Teil (kein Umweg über die Webseite)
  const istTeil = !!MODELLE[key].gesichtsteil;
  const teilOpt = { graphOptimizationLevel: 'all', enableCpuMemArena: !IOS };
  const optGpu = istTeil ? { ...teilOpt, preferredOutputLocation: 'gpu-buffer' } : entpacken;
  const optCpu = istTeil ? teilOpt : entpacken;
  const fix = MODELLE[key].kachel ? { freeDimensionOverrides: { h: T, w: T } } : {};
  if (SPAR >= 2 && MODELLE[key].kachel) nurCpu = true;   // Sparstufe 2: Hochskalieren auf der CPU
  let s = null, gpu = false;
  const t0 = performance.now();
  if (!nurCpu && st.gpu !== false && navigator.gpu) {
    try {   // ORT kopiert die Bytes selbst – keine eigene Kopie nötig
      s = await ort.InferenceSession.create(bytes, { ...optGpu, ...fix, executionProviders: [await gpuEp(istTeil)] });
      gpu = true;
    } catch (e) {
      console.warn('WebGPU nicht nutzbar, nehme CPU:', e);
      log(`Grafikchip-Sitzung ${key} fehlgeschlagen: ${String(e.message || e).slice(0, 140)}`);
      // Gesichts-KI: kein stilles Mischen von Grafikchip und CPU – der Aufrufer entscheidet
      if (istTeil) throw new Error('Gesichts-KI auf dem Grafikchip nicht nutzbar: ' + String(e.message || e).slice(0, 100));
    }
  }
  if (!s) s = await ort.InferenceSession.create(bytes, { ...optCpu, ...fix, executionProviders: ['wasm'] });
  bytes = null;
  if (!istTeil) log(`Modell ${key} geladen: ${gpu ? 'Grafikchip' : 'CPU'}, ${Math.round(performance.now() - t0)} ms`);
  if (MODELLE[key].kachel) { st.gpu = gpu; geraetAnzeigen(gpu); }
  return (sitzungen[key] = { s, geraet: gpu ? 'Grafikchip' : 'CPU' });
}

// ---------- KI: Hochskalieren ----------
// Ein Durchgang: quelle (Canvas) -> neues Canvas zw×zh. Kacheln werden direkt in Zielgröße eingesetzt.
async function durchgang(quelle, zw, zh, sitz, tick) {
  const w = quelle.width, h = quelle.height;
  const px = ctx2d(quelle).getImageData(0, 0, w, h).data;
  const ziel = neuCanvas(zw, zh), zctx = ziel.getContext('2d');
  zctx.imageSmoothingEnabled = true; zctx.imageSmoothingQuality = 'high';
  const rx = zw / w, ry = zh / h;
  const OT = T * S, op = OT * OT, ebene = T * T;
  const kachelC = neuCanvas(KACHEL * S, KACHEL * S), kctx = kachelC.getContext('2d');
  const eingabe = new Float32Array(3 * ebene);

  for (let y = 0; y < h; y += KACHEL) {
    for (let x = 0; x < w; x += KACHEL) {
      if (st.abbruch) throw new Abbruch();
      const cw = Math.min(KACHEL, w - x), ch = Math.min(KACHEL, h - y);
      // Eingabe T×T mit Überlappung; außerhalb des Bildes wird der Rand wiederholt
      for (let ty = 0; ty < T; ty++) {
        const zeile = Math.min(h - 1, Math.max(0, y - RAND + ty)) * w;
        for (let tx = 0; tx < T; tx++) {
          const i = (zeile + Math.min(w - 1, Math.max(0, x - RAND + tx))) * 4, o = ty * T + tx;
          eingabe[o] = px[i] / 255; eingabe[ebene + o] = px[i + 1] / 255; eingabe[2 * ebene + o] = px[i + 2] / 255;
        }
      }
      const erg = await sitz.s.run({ input: new ort.Tensor('float32', eingabe, [1, 3, T, T]) });
      const d = erg.output.data;
      const ow = cw * S, oh = ch * S, o0 = RAND * S;   // nur den Kern (ohne Überlappung) übernehmen
      const bild = kctx.createImageData(ow, oh), b = bild.data;
      for (let yy = 0; yy < oh; yy++) {
        const zeile = (o0 + yy) * OT + o0;
        let j = yy * ow * 4;
        for (let xx = 0; xx < ow; xx++, j += 4) {
          const k = zeile + xx;
          b[j] = d[k] * 255; b[j + 1] = d[op + k] * 255; b[j + 2] = d[2 * op + k] * 255; b[j + 3] = 255;
        }
      }
      erg.output.dispose?.();
      const dx = Math.round(x * rx), dy = Math.round(y * ry);
      const dw = Math.round((x + cw) * rx) - dx, dh = Math.round((y + ch) * ry) - dy;
      if (dw === ow && dh === oh) zctx.putImageData(bild, dx, dy);
      else { kctx.putImageData(bild, 0, 0); zctx.drawImage(kachelC, 0, 0, ow, oh, dx, dy, dw, dh); }
      tick();
      await pause();
    }
  }
  freigeben(kachelC);
  return ziel;
}

// ---------- KI: Gesichter ----------
let MASKE = null;
function maske512() {   // weiche Kante: Quadrat 26 px eingerückt, Gauß σ=8 (wie facexlib bei 512 px)
  if (MASKE) return MASKE;
  const N = 512, r = 26, sig = 8, R = 25;
  const m = new Float32Array(N * N), t = new Float32Array(N * N), k = new Float32Array(2 * R + 1);
  for (let y = r; y < N - r; y++) for (let x = r; x < N - r; x++) m[y * N + x] = 1;
  let s = 0; for (let i = -R; i <= R; i++) { k[i + R] = Math.exp(-i * i / (2 * sig * sig)); s += k[i + R]; }
  for (let i = 0; i < k.length; i++) k[i] /= s;
  for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
    let v = 0; for (let i = -R; i <= R; i++) { const xx = x + i; if (xx >= 0 && xx < N) v += m[y * N + xx] * k[i + R]; }
    t[y * N + x] = v;
  }
  MASKE = new Uint8ClampedArray(N * N);
  for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
    let v = 0; for (let i = -R; i <= R; i++) { const yy = y + i; if (yy >= 0 && yy < N) v += t[yy * N + x] * k[i + R]; }
    MASKE[y * N + x] = v * 255;
  }
  return MASKE;
}

function ueberlappung(a, b) {
  const iw = Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0])), ih = Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]));
  const s = iw * ih;
  return s / ((a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - s);
}

// RetinaFace: Eingabe auf ~1024 px (lange Seite), Ausgabe Gesichter mit 5 Merkmalspunkten in Quellkoordinaten
async function gesichterFinden(quelle, sitz) {
  const w = quelle.width, h = quelle.height;
  const ds = Math.min(1024 / Math.max(w, h), 3);
  const dw = Math.max(32, Math.round(w * ds)), dh = Math.max(32, Math.round(h * ds));
  const pw = Math.ceil(dw / 32) * 32, ph = Math.ceil(dh / 32) * 32;
  const c = neuCanvas(pw, ph), x = ctx2d(c);
  x.fillStyle = '#000'; x.fillRect(0, 0, pw, ph);
  x.imageSmoothingEnabled = true; x.imageSmoothingQuality = 'high';
  x.drawImage(quelle, 0, 0, dw, dh);
  const px = x.getImageData(0, 0, pw, ph).data; freigeben(c);
  const n = pw * ph, inp = new Float32Array(3 * n);
  for (let i = 0, j = 0; i < n; i++, j += 4) { inp[i] = px[j] / 255; inp[n + i] = px[j + 1] / 255; inp[2 * n + i] = px[j + 2] / 255; }
  const r = await sitz.s.run({ input: new ort.Tensor('float32', inp, [1, 3, ph, pw]) });
  const loc = r.loc.data, conf = r.conf.data, lmk = r.landm.data;
  const kand = []; let idx = 0;
  for (const [step, groessen] of [[8, [16, 32]], [16, [64, 128]], [32, [256, 512]]]) {
    const fh = Math.ceil(ph / step), fw = Math.ceil(pw / step);
    for (let i = 0; i < fh; i++) for (let j = 0; j < fw; j++) for (const g of groessen) {
      if (conf[idx] > 0.8) {
        const pcx = (j + 0.5) * step / pw, pcy = (i + 0.5) * step / ph, psx = g / pw, psy = g / ph, l = idx * 4;
        const cx = pcx + loc[l] * 0.1 * psx, cy = pcy + loc[l + 1] * 0.1 * psy;
        const bw = psx * Math.exp(loc[l + 2] * 0.2), bh = psy * Math.exp(loc[l + 3] * 0.2);
        const lm = [];
        for (let k = 0; k < 5; k++) lm.push([(pcx + lmk[idx * 10 + 2 * k] * 0.1 * psx) * pw / ds, (pcy + lmk[idx * 10 + 2 * k + 1] * 0.1 * psy) * ph / ds]);
        kand.push({ box: [(cx - bw / 2) * pw / ds, (cy - bh / 2) * ph / ds, (cx + bw / 2) * pw / ds, (cy + bh / 2) * ph / ds], score: conf[idx], lm });
      }
      idx++;
    }
  }
  for (const t of Object.values(r)) t.dispose?.();
  if (idx !== conf.length) console.warn('RetinaFace: Ankerzahl passt nicht', idx, conf.length);
  kand.sort((a, b) => b.score - a.score);
  const behalten = [];
  for (const k of kand) if (behalten.every(b => ueberlappung(b.box, k.box) <= 0.4)) behalten.push(k);
  return behalten.filter(k => Math.hypot(k.lm[0][0] - k.lm[1][0], k.lm[0][1] - k.lm[1][1]) >= 5);
}

function aehnlichkeit(p, q) {   // kleinste Quadrate: q ≈ [[a,-b],[b,a]]·p + t
  let pmx = 0, pmy = 0, qmx = 0, qmy = 0;
  for (let i = 0; i < 5; i++) { pmx += p[i][0] / 5; pmy += p[i][1] / 5; qmx += q[i][0] / 5; qmy += q[i][1] / 5; }
  let n = 0, sa = 0, sb = 0;
  for (let i = 0; i < 5; i++) {
    const px = p[i][0] - pmx, py = p[i][1] - pmy, qx = q[i][0] - qmx, qy = q[i][1] - qmy;
    n += px * px + py * py; sa += px * qx + py * qy; sb += px * qy - py * qx;
  }
  const a = sa / n, b = sb / n;
  return { a, b, tx: qmx - (a * pmx - b * pmy), ty: qmy - (b * pmx + a * pmy) };
}

// Gesichts-KI-Teile einmal in den Browser-Speicher laden (nur Download, noch keine Sitzungen)
async function gesichtTeileBereitstellen(fortschritt) {
  let cache = null;
  try { cache = await caches.open(MODELL_CACHE); } catch { /* kein Cache */ }
  const fehlen = [];
  for (let k = 0; k < GESICHT_TEILE.length; k++) {
    if (GESICHT_TEILE[k].datei && (!cache || !(await cache.match(GESICHT_TEILE[k].datei)))) fehlen.push(k);
  }
  const gesamt = fehlen.reduce((s, k) => s + GESICHT_TEILE[k].bytes, 0);
  let schon = 0;
  for (const k of fehlen) {   // lädt und legt im Cache ab; die Bytes selbst werden hier nicht gebraucht
    await modellBytes('gesicht' + k, a => fortschritt(schon + a, gesamt));
    schon += GESICHT_TEILE[k].bytes;
  }
}
async function gesichtSitzungenFreigeben() {
  for (let k = 0; k < GESICHT_TEILE.length; k++) await sitzungFreigeben('gesicht' + k);
  LINEAR = null;
}

// Große lineare Schicht (final_linear, 4096 -> 8192) in JavaScript: 4-Bit-Blöcke zu je 32 Werten,
// Wert = (q - 8) · Skala, dazu der Bias. Gleiche Gewichte wie zuvor im Modell (Abweichung ~1e-6), ~30 ms.
let LINEAR = null;
async function linearGewichte(k) {
  if (!LINEAR) {
    const b = await modellBytes('gesicht' + k, () => {});
    const nS = 8192 * 128;
    LINEAR = { S: new Float32Array(b.buffer, 0, nS), bias: new Float32Array(b.buffer, nS * 4, 8192), B: new Uint8Array(b.buffer, nS * 4 + 8192 * 4) };
  }
  return LINEAR;
}
function linearRechnen(x, { S, bias, B }) {
  const y = new Float32Array(8192);
  for (let n = 0; n < 8192; n++) {
    let acc = 0;
    const sb = n * 128, bb = n * 2048;
    for (let blk = 0; blk < 128; blk++) {
      let s = 0;
      const xo = blk * 32, bo = bb + blk * 16;
      for (let j = 0; j < 16; j++) {
        const v = B[bo + j];
        s += x[xo + 2 * j] * ((v & 15) - 8) + x[xo + 2 * j + 1] * ((v >> 4) - 8);
      }
      acc += s * S[sb + blk];
    }
    y[n] = acc + bias[n];
  }
  return y;
}

// Ein Gesicht durch die Kette rechnen. iPhone/iPad/CPU: „gleitendes Fenster“ – jedes Teil wird erst bei Bedarf
// geöffnet und geschlossen, sobald seine Ergebnisse verbraucht sind (ORT gibt die Grafikpuffer einer Sitzung
// erst beim Schließen frei; so sind nie mehr als 2–3 Teile gleichzeitig im Speicher).
// PC/Mac mit Grafikchip: Sitzungen bleiben für alle Gesichter offen (deutlich schneller).
async function gfpganLauf(eingabe, nurCpu, meldung = () => {}, wer = 'Gesicht') {
  const fenster = IOS || SPAR || nurCpu;
  const letzte = {};
  GESICHT_TEILE.forEach((t, k) => t.ein.forEach(n => { letzte[n] = k; }));
  const offen = new Array(GESICHT_TEILE.length).fill(0);
  const werte = { input: new ort.Tensor('float32', eingabe, [1, 3, 512, 512]) }, besitzer = { input: -1 };
  const warten = EIGENES_GERAET && !nurCpu ? await gpuGeraet() : null;
  const n = GESICHT_TEILE.length;
  const verbraucht = async name => {   // letzter Verbrauch eines Zwischenwerts: freigeben, ggf. Sitzung schließen
    werte[name].dispose?.(); delete werte[name];
    const j = besitzer[name]; delete besitzer[name];
    if (j >= 0 && --offen[j] === 0 && fenster) await sitzungFreigeben('gesicht' + j);
  };
  let ok = false;
  try {
    for (let k = 0; k < n; k++) {
      if (st.abbruch) throw new Abbruch();
      const t = GESICHT_TEILE[k];
      if (t.art === 'alias') {   // Umbenennen ohne Kopie (Form bleibt gleich)
        const [e] = t.ein, [a] = t.aus;
        werte[a] = werte[e]; besitzer[a] = besitzer[e]; delete werte[e]; delete besitzer[e];
        continue;
      }
      if (t.art === 'linear') {
        spur(`${wer} · Schritt ${k + 1}/${n} (lineare Schicht)`);
        const x = await werte[t.ein[0]].getData();
        werte[t.aus[0]] = new ort.Tensor('float32', linearRechnen(x, await linearGewichte(k)), [1, 16, 512]);
        besitzer[t.aus[0]] = -1;
      } else {
        spur(`${wer} · Schritt ${k + 1}/${n} laden`);
        const sz = await sitzung('gesicht' + k, () => {}, nurCpu);
        const feeds = {};
        for (const name of t.ein) feeds[name] = werte[name];
        spur(`${wer} · Schritt ${k + 1}/${n} rechnen`);
        const res = await sz.s.run(feeds);
        if (warten) await warten.queue.onSubmittedWorkDone();   // Grafikchip fertig, bevor es weitergeht
        for (const name of t.aus) { werte[name] = res[name]; besitzer[name] = k; offen[k]++; }
      }
      for (const name of t.ein) if (letzte[name] === k && name !== 'input') await verbraucht(name);
      if (t.art === 'onnx' && offen[k] === 0 && fenster) await sitzungFreigeben('gesicht' + k);
      meldung(k + 1, n);
    }
    spur(`${wer} · Ergebnis holen`);
    const d = await werte.output.getData();   // vom Grafikchip holen (Kopie)
    ok = true;
    return d;
  } finally {
    for (const [name, t] of Object.entries(werte)) if (name !== 'input') t.dispose?.();
    if (fenster || !ok) await gesichtSitzungenFreigeben();
  }
}

async function gesichtRestaurieren(quelle, f, nurCpu, meldung, wer) {
  const M = aehnlichkeit(f.lm, VORLAGE);
  const c = neuCanvas(512, 512), x = ctx2d(c);
  x.fillStyle = 'rgb(135,133,132)'; x.fillRect(0, 0, 512, 512);   // Rand wie facexlib
  x.imageSmoothingEnabled = true; x.imageSmoothingQuality = 'high';
  x.setTransform(M.a, M.b, -M.b, M.a, M.tx, M.ty);
  x.drawImage(quelle, 0, 0);
  x.setTransform(1, 0, 0, 1, 0, 0);
  const px = x.getImageData(0, 0, 512, 512).data, n = 512 * 512, inp = new Float32Array(3 * n);
  for (let i = 0, j = 0; i < n; i++, j += 4) { inp[i] = px[j] / 255; inp[n + i] = px[j + 1] / 255; inp[2 * n + i] = px[j + 2] / 255; }
  const d = await gfpganLauf(inp, nurCpu, meldung, wer);
  const bild = x.createImageData(512, 512), b = bild.data, m = maske512();
  for (let i = 0, j = 0; i < n; i++, j += 4) {
    let R = d[i] * 255, G = d[n + i] * 255, B = d[2 * n + i] * 255;
    if (st.entsaettigt) {   // Helligkeit von der KI, Farbton vom Original (Schwarzweiß/Sepia bleibt erhalten)
      const Y = 0.299 * R + 0.587 * G + 0.114 * B;
      const cb = -0.168736 * px[j] - 0.331264 * px[j + 1] + 0.5 * px[j + 2];
      const cr = 0.5 * px[j] - 0.418688 * px[j + 1] - 0.081312 * px[j + 2];
      R = Y + 1.402 * cr; G = Y - 0.344136 * cb - 0.714136 * cr; B = Y + 1.772 * cb;
    }
    b[j] = R; b[j + 1] = G; b[j + 2] = B; b[j + 3] = m[i];
  }
  x.putImageData(bild, 0, 0);
  const D = M.a * M.a + M.b * M.b;   // Umkehrabbildung Gesicht -> Quelle (Canvas-Matrix a,b,c,d,e,f)
  const G = [M.a / D, -M.b / D, M.b / D, M.a / D, -(M.a * M.tx + M.b * M.ty) / D, (M.b * M.tx - M.a * M.ty) / D];
  return { canvas: c, G };
}

// ---------- KI: Ablauf ----------
let wachSperre = null;
async function wachHalten(an) {
  try {
    if (an && 'wakeLock' in navigator) wachSperre = await navigator.wakeLock.request('screen');
    else if (!an && wachSperre) { await wachSperre.release(); wachSperre = null; }
  } catch { /* nicht unterstützt */ }
}

$('b-ki').onclick = kiStarten;
$('b-abbruch').onclick = () => { st.abbruch = true; status('Wird abgebrochen …'); };

async function kiStarten() {
  if (!st.geladen || st.laeuft) return;
  if (IOS && st.laufGemacht) {   // weiterer Durchlauf: erst Speicher frisch machen, dann geht es automatisch weiter
    status('Speicher wird frisch gemacht – gleich geht es automatisch weiter …');
    const blob = await new Promise(r => st.quelle.toBlob(r, 'image/png'));
    if (blob && await frischNeuladen(blob, st.name + '.png')) return;
  }
  const w = st.quelle.width, h = st.quelle.height, F = st.faktor;
  let n = 1;
  while (st.mehrfach && S ** n < F) n++;
  const zielF = n === 1 ? Math.min(F, S) : F;
  const eingaben = [[w, h]];
  for (let i = 1; i < n; i++) {
    const t = zielF / S ** (n - i);
    eingaben.push([Math.max(1, Math.round(w * t)), Math.max(1, Math.round(h * t))]);
  }
  const kacheln = eingaben.reduce((s, [a, b]) => s + Math.ceil(a / KACHEL) * Math.ceil(b / KACHEL), 0);
  const aufwand = kacheln * (T / 256) ** 2;   // in „großen Kacheln“ gerechnet, unabhängig von der Kachelgröße
  const grenze = st.gpu === false || SPAR >= 2 ? 60 : 400;
  // gemessenes Tempo dieses Geräts (vom letzten Lauf mit gleichem Modell und gleicher Kachelgröße)
  const tempo = +lsGet(`tempo_${st.modell}_${T}_${st.gpu === false || SPAR >= 2 ? 'CPU' : 'Grafikchip'}`, '0');
  const schaetzung = tempo * kacheln / 1000;
  const lang = tempo ? schaetzung > 240 : aufwand > grenze;
  if (lang && !confirm(`Das sind ${kacheln} Rechenschritte${tempo ? ` – auf diesem Gerät ca. ${dauerText(schaetzung)} (ohne Gesichter)` : ' und kann mehrere Minuten dauern'}.\nTipp: kleinere Vergrößerung oder Modell „Schnell“.\n\nTrotzdem starten?`)) return;
  const mitGesichtern = $('cb-gesichter').checked && st.modell !== 'grafik';

  st.laeuft = true; st.abbruch = false; st.laufGemacht = true; bedienbar();
  log(`Start: ${st.modell}, ${F}× (KI ${zielF}×, ${n} Durchg.), Gesichter ${mitGesichtern ? 'an' : 'aus'}, Kachel ${T}, ${kacheln} Kacheln, Foto ${w}×${h}${tempo ? `, geschätzt ${dauerText(schaetzung)}` : ''}`);
  $('lauf').classList.add('an');
  const balken = $('fortschritt');
  const laden = name => (a, b) => { balken.max = b; balken.value = a; status(`Lade ${name} (einmalig): ${mp(a)} von ${mp(b)} MB …`); };
  await wachHalten(true);
  // Speicher vor den schweren Schritten freigeben: altes Ergebnis, Zwischenpuffer und die große
  // Ergebnisanzeige (zeigt währenddessen das Original)
  freigeben(st.ki); st.ki = null; st.gesichter = null;
  st.basis = st.blur = st.ausgabe = null; exportVerwerfen();
  { const altW = cvN.width; cvN.width = w; cvN.height = h; ctx2d(cvN).drawImage(st.quelle, 0, 0); ansichtGroesse(altW, false); }
  const t0 = performance.now();
  try {
    // 1) Gesichter zuerst – dann ist noch am wenigsten Speicher belegt (sie hängen nur vom Original ab)
    let anzahl = 0;
    if (mitGesichtern) {
      phase('gesicht-laden');
      status('Suche Gesichter …');
      spur('Gesichtserkennung');
      const gefunden = await gesichterFinden(st.quelle, await sitzung('erkennung'));
      log(`Gesichtserkennung: ${gefunden.length} gefunden`);
      if (IOS || SPAR) await sitzungFreigeben('erkennung');   // ca. 100 MB sofort wieder frei
      if (gefunden.length) {
        await gesichtTeileBereitstellen(laden('Gesichts-KI'));
        // Grafikchip, außer nach einem Absturz dort (dann CPU: langsamer, aber ohne Grafikchip-Rechenwege)
        let nurCpu = lsGet('gesicht_cpu', '0') === '1' || st.gpu === false || SPAR >= 2;
        phase(nurCpu ? 'gesicht-cpu' : 'gesicht');
        log(`Gesichts-KI bereit (${GESICHT_TEILE.length} Schritte, ${nurCpu ? 'CPU' : 'Grafikchip'}${EIGENES_GERAET && !nurCpu ? ', eigenes Gerät, Warten je Teil' : ''})`);
        const liste = [];
        for (let i = 0; i < gefunden.length; i++) {
          if (st.abbruch) throw new Abbruch();
          const tg = performance.now();
          const wer = `Gesicht ${i + 1}/${gefunden.length}${nurCpu ? ' (CPU)' : ''}`;
          const meldung = (k, n) => {
            balken.max = gefunden.length * n; balken.value = i * n + k;
            if (k % 6 === 0 || k === n) status(`Restauriere Gesicht ${i + 1} von ${gefunden.length} (${Math.round(k / n * 100)} %)${nurCpu ? ' – CPU, bitte etwas Geduld' : ''} …`);
          };
          status(`Restauriere Gesicht ${i + 1} von ${gefunden.length} …`);
          try {
            liste.push(await gesichtRestaurieren(st.quelle, gefunden[i], nurCpu, meldung, wer));
          } catch (e) {
            if (e instanceof Abbruch) throw e;
            console.warn('Gesichts-KI fehlgeschlagen:', e);
            log(`Gesichts-KI-Fehler (${nurCpu ? 'CPU' : 'Grafikchip'}): ` + String(e.message || e).slice(0, 140));
            if (nurCpu) {   // auch die CPU ging nicht: ohne (weitere) Gesichter weiter hochskalieren
              status('Gesichtsrestaurierung gerade nicht möglich – es wird nur hochskaliert …', true);
              break;
            }
            status('Grafikchip-Fehler – Gesichts-KI wechselt auf die CPU …');
            nurCpu = true; phase('gesicht-cpu');
            if (IOS) lsSet('gesicht_cpu', '1');   // iPhone/iPad: auch bei den nächsten Läufen gleich die CPU
            try {
              liste.push(await gesichtRestaurieren(st.quelle, gefunden[i], nurCpu, meldung, wer + ' (CPU)'));
            } catch (e2) {
              if (e2 instanceof Abbruch) throw e2;
              log('Gesichts-KI-Fehler (CPU): ' + String(e2.message || e2).slice(0, 140));
              status('Gesichtsrestaurierung gerade nicht möglich – es wird nur hochskaliert …', true);
              break;
            }
          }
          log(`Gesicht ${i + 1} von ${gefunden.length} fertig (${Math.round(performance.now() - tg)} ms, ${nurCpu ? 'CPU' : 'Grafikchip'})`);
          await pause();
        }
        st.gesichter = liste; anzahl = liste.length;
        await gesichtSitzungenFreigeben();   // Gesichts-KI aus dem Speicher, bevor hochskaliert wird
      }
      if (IOS || SPAR) await sitzungenFreigeben();
    }

    // 2) Hochskalieren
    phase('sr-laden');
    spur('KI-Modell laden');
    const sitz = await sitzung(st.modell, laden('KI-Modell'));
    phase('sr');
    log(`KI-Modell bereit (${sitz.geraet})`);
    balken.max = kacheln; balken.value = 0;
    let fertig = 0, gemeldet = 0; const tk = performance.now();
    let bild = st.quelle;
    spur(`Hochskalieren Kachel 1/${kacheln}`);
    for (let i = 0; i < n; i++) {
      const [zw, zh] = i === n - 1 ? [w * zielF, h * zielF] : eingaben[i + 1];
      const vorher = bild;
      bild = await durchgang(bild, zw, zh, sitz, () => {
        fertig++; balken.value = fertig;
        if (fertig < kacheln) spur(`Hochskalieren Kachel ${fertig + 1}/${kacheln}`);
        const proz = Math.floor(fertig / kacheln * 4) * 25;
        if (proz > gemeldet) { gemeldet = proz; log(`Hochskalieren ${proz} %`); }
        const rest = (performance.now() - tk) / fertig * (kacheln - fertig) / 1000;
        status(`${n > 1 ? `Durchgang ${i + 1}/${n} · ` : ''}Hochskalieren ${Math.round(fertig / kacheln * 100)} % · noch ca. ${dauerText(rest)} – Bildschirm anlassen`);
      });
      if (vorher !== st.quelle) freigeben(vorher);
    }
    st.ki = bild; st.kiFaktor = zielF;
    {   // Tempo merken: daraus schätzt die App beim nächsten Mal die Dauer
      const msK = (performance.now() - tk) / Math.max(1, kacheln);
      log(`Hochskalieren fertig: ${((performance.now() - tk) / 1000).toFixed(1)} s, ${Math.round(msK)} ms je Kachel (${sitz.geraet})`);
      lsSet(`tempo_${st.modell}_${T}_${sitz.geraet}`, String(Math.round(msK)));
    }

    // iPhone/iPad: KI-Speicher (Grafikchip) sofort freigeben, bevor das große Ergebnisbild aufgebaut wird
    if (IOS || SPAR) await sitzungenFreigeben();
    phase('anzeige');
    log(`Ergebnis wird angezeigt (${w * st.faktor}×${h * st.faktor} px)`);
    basisNeu();
    const sek = ((performance.now() - t0) / 1000).toFixed(1);
    log(`Fertig in ${sek} s`);
    const gText = mitGesichtern ? (anzahl ? ` · ${anzahl} ${anzahl === 1 ? 'Gesicht' : 'Gesichter'} restauriert` : ' · keine Gesichter gefunden') : '';
    status(`Fertig in ${sek} s${gText}. Griff ziehen zum Vergleichen, hineinzoomen für Details.`);
  } catch (e) {
    log(e instanceof Abbruch ? 'Abgebrochen' : 'Fehler: ' + (e.message || e));
    if (e instanceof Abbruch) status('Abgebrochen.');
    else { console.error(e); status('Fehler: ' + (e.message || e) + ' – Tipp: kleinere Vergrößerung oder Modell „Schnell“.', true); }
    if (IOS || SPAR) await sitzungenFreigeben();
  } finally {
    phase(''); spur('');
    st.laeuft = false; st.abbruch = false;
    $('lauf').classList.remove('an');
    bedienbar(); wachHalten(false);
  }
}

async function sitzungFreigeben(key) {
  if (!sitzungen[key]) return;
  try { await sitzungen[key].s.release(); } catch { /* egal */ }
  delete sitzungen[key];
}

async function sitzungenFreigeben() {
  for (const k of Object.keys(sitzungen)) {
    try { await sitzungen[k].s.release(); } catch { /* egal */ }
    delete sitzungen[k];
  }
}

function bedienbar() {
  const da = st.geladen;
  $('b-ki').disabled = !da || st.laeuft;
  $('b-sichern').disabled = !da || st.laeuft;
  $('b-oeffnen').disabled = st.laeuft;
  for (const id of ['b-links', 'b-rechts', 'b-spiegeln']) $(id).disabled = !da || st.laeuft;
}

// ---------- Bearbeitungskette ----------
// Basis = KI-Ergebnis in Zielgröße, gemischt mit klassischer Vergrößerung, darüber restaurierte Gesichter
function basisNeu(neu = false) {
  if (!st.geladen) return;
  const c = $('cv-nachher');
  const altW = c.width;
  let W = st.quelle.width, H = st.quelle.height;
  if (st.ki) { W *= st.faktor; H *= st.faktor; }
  if (c.width !== W || c.height !== H) { c.width = W; c.height = H; }
  const x = ctx2d(c);
  x.setTransform(1, 0, 0, 1, 0, 0);
  x.imageSmoothingEnabled = true; x.imageSmoothingQuality = 'high';
  x.globalAlpha = 1;
  if (st.ki) {
    x.drawImage(st.ki, 0, 0, W, H);
    const a = +$('sl-anteil').value / 100;
    if (a < 1) { x.globalAlpha = 1 - a; x.drawImage(st.quelle, 0, 0, W, H); x.globalAlpha = 1; }
    const staerke = +$('sl-gesicht').value / 100;
    if (st.gesichter && $('cb-gesichter').checked && staerke > 0) {
      const U = W / st.quelle.width;
      x.globalAlpha = staerke;
      for (const g of st.gesichter) {
        const G = g.G;
        x.setTransform(U * G[0], U * G[1], U * G[2], U * G[3], U * G[4], U * G[5]);
        x.drawImage(g.canvas, 0, 0);
      }
      x.setTransform(1, 0, 0, 1, 0, 0); x.globalAlpha = 1;
    }
  } else {
    x.drawImage(st.quelle, 0, 0);
  }
  st.basis = x.getImageData(0, 0, W, H);
  st.blur = null; st.ausgabe = null;
  exportVerwerfen();
  feinschliff();
  ansichtGroesse(altW, neu);
}

function weichzeichnen(src, W, H) {   // Binomialfilter 5×5 (≈ Gauß σ=1), getrennt
  const tmp = new Uint16Array(src.length), dst = new Uint8ClampedArray(src.length);
  for (let y = 0; y < H; y++) {
    const r = y * W;
    for (let x = 0; x < W; x++) {
      const i = (r + x) * 4, a0 = (r + Math.max(0, x - 2)) * 4, a1 = (r + Math.max(0, x - 1)) * 4;
      const a3 = (r + Math.min(W - 1, x + 1)) * 4, a4 = (r + Math.min(W - 1, x + 2)) * 4;
      for (let k = 0; k < 3; k++) tmp[i + k] = src[a0 + k] + 4 * src[a1 + k] + 6 * src[i + k] + 4 * src[a3 + k] + src[a4 + k];
    }
  }
  for (let y = 0; y < H; y++) {
    const y0 = Math.max(0, y - 2) * W, y1 = Math.max(0, y - 1) * W, y3 = Math.min(H - 1, y + 1) * W, y4 = Math.min(H - 1, y + 2) * W;
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4;
      for (let k = 0; k < 3; k++) {
        dst[i + k] = (tmp[(y0 + x) * 4 + k] + 4 * tmp[(y1 + x) * 4 + k] + 6 * tmp[i + k] + 4 * tmp[(y3 + x) * 4 + k] + tmp[(y4 + x) * 4 + k]) / 256;
      }
    }
  }
  return dst;
}

function feinschliff() {
  if (!st.basis) return;
  const x = $('cv-nachher').getContext('2d');
  const hell = +$('sl-hell').value, kon = +$('sl-kontrast').value, sat = +$('sl-saett').value, sch = +$('sl-schaerfe').value;
  if (!hell && !kon && !sat && !sch) { x.putImageData(st.basis, 0, 0); return; }
  const { width: W, height: H, data: b } = st.basis;
  if (sch && !st.blur) st.blur = weichzeichnen(b, W, H);
  if (!st.ausgabe) st.ausgabe = new ImageData(W, H);
  const o = st.ausgabe.data, bl = st.blur;
  const f = 2 ** (kon / 100), lut = new Uint8ClampedArray(256);
  for (let i = 0; i < 256; i++) lut[i] = (i - 128) * f + 128 + hell * 1.28;
  const s = 1 + sat / 100, a = sch / 100 * 1.5;
  for (let i = 0; i < b.length; i += 4) {
    let r = b[i], g = b[i + 1], c = b[i + 2];
    if (a) {
      r += a * (r - bl[i]); g += a * (g - bl[i + 1]); c += a * (c - bl[i + 2]);
      r = r < 0 ? 0 : r > 255 ? 255 : r; g = g < 0 ? 0 : g > 255 ? 255 : g; c = c < 0 ? 0 : c > 255 ? 255 : c;
    }
    r = lut[r | 0]; g = lut[g | 0]; c = lut[c | 0];
    if (s !== 1) {
      const yv = 0.299 * r + 0.587 * g + 0.114 * c;
      r = yv + (r - yv) * s; g = yv + (g - yv) * s; c = yv + (c - yv) * s;
    }
    o[i] = r; o[i + 1] = g; o[i + 2] = c; o[i + 3] = 255;
  }
  x.putImageData(st.ausgabe, 0, 0);
}

let rafGeplant = false;
function bald(fn) {
  if (rafGeplant) return;
  rafGeplant = true;
  requestAnimationFrame(() => { rafGeplant = false; fn(); });
}
const regler = { 'sl-hell': '', 'sl-kontrast': '', 'sl-saett': '', 'sl-schaerfe': '', 'sl-anteil': ' %', 'sl-gesicht': ' %' };
for (const [id, einheit] of Object.entries(regler)) {
  const el = $(id), wert = $('w-' + id.slice(3));
  const zeige = () => { wert.textContent = el.value + einheit; };
  el.addEventListener('input', () => {
    zeige(); exportVerwerfen();
    if (id === 'sl-anteil' || id === 'sl-gesicht') bald(() => basisNeu()); else bald(feinschliff);
  });
  el.addEventListener('dblclick', () => { el.value = einheit ? 100 : 0; el.dispatchEvent(new Event('input')); });
  zeige();
}
$('b-reset').onclick = () => {
  for (const id of ['sl-hell', 'sl-kontrast', 'sl-saett', 'sl-schaerfe']) { $(id).value = 0; $('w-' + id.slice(3)).textContent = '0'; }
  exportVerwerfen(); feinschliff();
};

// Drehen/Spiegeln: Canvas neu zeichnen; Gesichts-Matrizen mitdrehen
const verketten = (P, Q) => [P[0] * Q[0] + P[2] * Q[1], P[1] * Q[0] + P[3] * Q[1], P[0] * Q[2] + P[2] * Q[3],
  P[1] * Q[2] + P[3] * Q[3], P[0] * Q[4] + P[2] * Q[5] + P[4], P[1] * Q[4] + P[3] * Q[5] + P[5]];
function drehMatrix(art, w, h) {
  return art === 'rechts' ? [0, 1, -1, 0, h, 0] : art === 'links' ? [0, -1, 1, 0, 0, w] : [-1, 0, 0, 1, w, 0];
}
function gedreht(c, art) {
  const w = c.width, h = c.height, quer = art !== 'spiegeln';
  const n = neuCanvas(quer ? h : w, quer ? w : h), x = n.getContext('2d');
  x.setTransform(...drehMatrix(art, w, h));
  x.drawImage(c, 0, 0);
  return n;
}
for (const [id, art] of [['b-links', 'links'], ['b-rechts', 'rechts'], ['b-spiegeln', 'spiegeln']]) {
  $(id).onclick = () => {
    if (!st.geladen || st.laeuft) return;
    const w = st.quelle.width, h = st.quelle.height;
    const n = gedreht(st.quelle, art);
    st.quelle.width = n.width; st.quelle.height = n.height;
    ctx2d(st.quelle).drawImage(n, 0, 0); freigeben(n);
    if (st.ki) { const k = gedreht(st.ki, art); freigeben(st.ki); st.ki = k; }
    if (st.gesichter) { const R = drehMatrix(art, w, h); for (const g of st.gesichter) g.G = verketten(R, g.G); }
    faktorKnoepfe(); basisNeu(true);
  };
}

// ---------- Ansicht: Zoom, Verschieben, Vorher/Nachher ----------
const viewer = $('viewer'), cvV = $('cv-vorher'), cvN = $('cv-nachher');
const av = { z: 1, ox: 0, oy: 0, fit: true, split: 0.5, vergleich: true };

function ansichtZeichnen() {
  if (!st.geladen) return;
  const W = cvN.width, H = cvN.height, vw = viewer.clientWidth;
  for (const c of [cvV, cvN]) {
    c.style.width = W + 'px'; c.style.height = H + 'px';
    c.style.transform = `translate(${av.ox}px, ${av.oy}px) scale(${av.z})`;
  }
  const sx = av.split * vw;
  $('clip').style.clipPath = av.vergleich ? `inset(0 0 0 ${sx}px)` : 'none';
  cvV.style.visibility = av.vergleich ? 'visible' : 'hidden';
  $('linie').hidden = !av.vergleich; $('linie').style.left = sx + 'px';
  $('tag-vorher').hidden = $('tag-nachher').hidden = !av.vergleich;
  $('zoominfo').hidden = false;
  $('zoominfo').textContent = Math.round(av.z * devicePixelRatio * 100) + ' %';
}

function einpassen() {
  if (!st.geladen) return;
  const vw = viewer.clientWidth, vh = viewer.clientHeight, W = cvN.width, H = cvN.height;
  av.z = Math.min(vw / W, vh / H) * 0.98;
  av.ox = (vw - W * av.z) / 2; av.oy = (vh - H * av.z) / 2; av.fit = true;
  ansichtZeichnen();
}

function zoomUm(px, py, zNeu) {
  zNeu = Math.min(Math.max(zNeu, 0.01), 40);
  av.ox = px - (px - av.ox) * zNeu / av.z; av.oy = py - (py - av.oy) * zNeu / av.z;
  av.z = zNeu; av.fit = false;
  ansichtZeichnen();
}

function ansichtGroesse(altW, neu) {
  if (neu || av.fit || !altW) { einpassen(); return; }
  if (altW !== cvN.width) av.z *= altW / cvN.width;   // gleicher Bildausschnitt bleibt sichtbar
  ansichtZeichnen();
}

$('b-fit').onclick = einpassen;
$('b-100').onclick = () => zoomUm(viewer.clientWidth / 2, viewer.clientHeight / 2, 1 / devicePixelRatio);
$('cb-vergleich').addEventListener('change', e => { av.vergleich = e.target.checked; ansichtZeichnen(); });
addEventListener('resize', () => (av.fit ? einpassen() : ansichtZeichnen()));
document.addEventListener('gesturestart', e => e.preventDefault());

const zeiger = new Map();
let modus = null, pinch = null, letzterTipp = { t: 0, x: 0, y: 0 }, bewegt = 0;
const pos = e => { const r = viewer.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };

viewer.addEventListener('pointerdown', e => {
  if (!st.geladen) return;
  viewer.setPointerCapture(e.pointerId);
  const p = pos(e);
  zeiger.set(e.pointerId, p);
  if (zeiger.size === 1) {
    bewegt = 0;
    modus = av.vergleich && Math.abs(p.x - av.split * viewer.clientWidth) < 24 ? 'split' : 'pan';
  } else if (zeiger.size === 2) {
    const [a, b] = [...zeiger.values()];
    modus = 'pinch';
    pinch = { d: Math.hypot(a.x - b.x, a.y - b.y) || 1, m: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, z: av.z, ox: av.ox, oy: av.oy };
  }
});
viewer.addEventListener('pointermove', e => {
  if (!zeiger.has(e.pointerId)) {
    if (st.geladen && MAUS) viewer.style.cursor = av.vergleich && Math.abs(pos(e).x - av.split * viewer.clientWidth) < 24 ? 'ew-resize' : 'grab';
    return;
  }
  const p = pos(e), alt = zeiger.get(e.pointerId);
  zeiger.set(e.pointerId, p);
  bewegt += Math.abs(p.x - alt.x) + Math.abs(p.y - alt.y);
  if (modus === 'split') {
    av.split = Math.min(Math.max(p.x / viewer.clientWidth, 0), 1); ansichtZeichnen();
  } else if (modus === 'pan' && zeiger.size === 1) {
    av.ox += p.x - alt.x; av.oy += p.y - alt.y; av.fit = false; ansichtZeichnen();
  } else if (modus === 'pinch' && zeiger.size >= 2) {
    const [a, b] = [...zeiger.values()];
    const d = Math.hypot(a.x - b.x, a.y - b.y) || 1, m = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
    const z = Math.min(Math.max(pinch.z * d / pinch.d, 0.01), 40);
    av.ox = m.x - (pinch.m.x - pinch.ox) * z / pinch.z; av.oy = m.y - (pinch.m.y - pinch.oy) * z / pinch.z;
    av.z = z; av.fit = false; ansichtZeichnen();
  }
});
const loslassen = e => {
  if (!zeiger.has(e.pointerId)) return;
  const p = zeiger.get(e.pointerId);
  zeiger.delete(e.pointerId);
  if (zeiger.size === 1) modus = 'pan';
  if (zeiger.size === 0) {
    if (modus !== 'pinch' && bewegt < 10) {   // Doppeltippen/-klick: Einpassen <-> 100 %
      const jetzt = performance.now();
      if (jetzt - letzterTipp.t < 320 && Math.hypot(p.x - letzterTipp.x, p.y - letzterTipp.y) < 30) {
        if (av.fit) zoomUm(p.x, p.y, 1 / devicePixelRatio); else einpassen();
        letzterTipp.t = 0;
      } else letzterTipp = { t: jetzt, x: p.x, y: p.y };
    }
    modus = null;
  }
};
viewer.addEventListener('pointerup', loslassen);
viewer.addEventListener('pointercancel', loslassen);
viewer.addEventListener('wheel', e => {
  if (!st.geladen) return;
  e.preventDefault();
  const p = pos(e);
  zoomUm(p.x, p.y, av.z * Math.pow(1.0015, -e.deltaY));
}, { passive: false });

// ---------- Sichern / Teilen ----------
function exportVerwerfen() { st.export = null; $('teilen').classList.remove('an'); }

$('b-sichern').onclick = async () => {
  if (!st.geladen || st.laeuft) return;
  $('b-sichern').disabled = true;
  status('Datei wird erstellt …');
  try {
    const typ = st.format;
    const blob = await new Promise((ok, fehler) =>
      cvN.toBlob(b => (b ? ok(b) : fehler(new Error('Export fehlgeschlagen'))), typ, 0.95));
    const endung = typ === 'image/png' ? 'png' : 'jpg';
    const name = `${st.name}_${st.ki ? `KI_${st.faktor}x` : 'bearbeitet'}.${endung}`;
    st.export = new File([blob], name, { type: typ });
    const teilbar = MOBIL && !!(navigator.canShare && navigator.canShare({ files: [st.export] }));
    $('b-teilen').hidden = !teilbar;
    $('b-download').classList.toggle('primaer', !teilbar);
    $('teilen').classList.add('an');
    status(`${name} ist bereit (${cvN.width}×${cvN.height} px, ${mp(blob.size)} MB). ${teilbar ? '„In Fotos sichern“ tippen, dann „Bild sichern“ wählen.' : '„Herunterladen“ klicken.'}`);
  } catch (e) {
    status('Fehler beim Sichern: ' + e.message, true);
  } finally {
    $('b-sichern').disabled = false;
  }
};
$('b-teilen').onclick = async () => {
  if (!st.export) return;
  try { await navigator.share({ files: [st.export] }); }
  catch (e) { if (e.name !== 'AbortError') status('Teilen nicht möglich: ' + e.message + ' – nutze „Herunterladen“.', true); }
};
$('b-download').onclick = () => {
  if (!st.export) return;
  const a = document.createElement('a');
  a.href = URL.createObjectURL(st.export); a.download = st.export.name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
};

// ---------- Start ----------
bedienbar();
(async () => {
  let gpu = false, a = null;
  try { a = navigator.gpu && await navigator.gpu.requestAdapter(); gpu = !!a; } catch { /* nein */ }
  if (!gpu || SPAR >= 2) st.gpu = false;
  geraetAnzeigen(gpu && SPAR < 2);
  const mb = v => Math.round(v / 2 ** 20);
  const os = ((navigator.userAgent.match(/OS (\d+[_\d]*) like/) || [])[1] || '').replace(/_/g, '.');
  const kurz = { 'shader-f16': 'f16', subgroups: 'subgroups', 'timestamp-query': 'zeit' };
  const merkmale = gpu ? [...a.features].map(f => kurz[f]).filter(Boolean).join('+') || 'keine' : '';
  const chip = gpu && a.info ? [a.info.vendor, a.info.architecture].filter(Boolean).join(' ') : '';
  log(`Start v${APP_VERSION} · ${IOS ? 'iOS ' + os : 'PC/Mac'} · Kachel ${T} · Sparstufe ${SPAR} · Gesichter ${lsGet('gesicht_cpu', '0') === '1' ? 'CPU' : 'Grafikchip'} · WebGPU ${gpu
    ? `ja (${chip ? chip + ', ' : ''}${merkmale}, Puffer max ${mb(a.limits.maxBufferSize)} MB, Bindung max ${mb(a.limits.maxStorageBufferBindingSize)} MB)`
    : 'nein'} · ${ort.env.wasm.numThreads} CPU-Thread${ort.env.wasm.numThreads === 1 ? '' : 's'}`);
})();
if (absturzHinweis) status(absturzHinweis, true);
// Diagnose: nach einem Absturz automatisch zeigen, sonst über den Link in der Fußzeile
function diagnoseZeigen(offen) {
  $('diagnose-text').textContent = logZeilen().slice(-16).join('\n') || '(noch keine Einträge)';
  $('diagnose').hidden = false; $('diagnose').open = offen;
}
if (ABSTURZ) { diagnoseZeigen(true); setTimeout(() => $('status').scrollIntoView({ block: 'start' }), 300); }
$('l-diagnose').onclick = e => { e.preventDefault(); diagnoseZeigen(true); $('diagnose').scrollIntoView({ behavior: 'smooth' }); };
if (SPAR || lsGet('gesicht_cpu', '0') === '1' || lsGet('gesicht_abstuerze', '0') !== '0') $('b-spar').hidden = false;
$('b-spar').onclick = () => {
  for (const k of ['sparstufe', 'gesicht_cpu', 'gesicht_abstuerze']) lsSet(k, '0');
  lsSet('gesichter', '1');
  location.reload();
};
try {   // nicht mehr benutzte Dateien der Gesichts-KI (bis v2.6) aus dem Speicher löschen
  caches.open(MODELL_CACHE).then(c => {
    for (let i = 0; i < 5; i++) c.delete(`modelle/gesicht.onnx.teil${i}`);
    for (const i of [2, 19, 21, 30]) c.delete(`modelle/gesicht_teil${i}.onnx`);
  }).catch(() => {});
} catch { /* egal */ }
try {   // Modelle älterer App-Versionen aus dem Speicher löschen
  caches.keys().then(ks => ks.filter(k => k.startsWith('bildschaerfer-modelle-') && k !== MODELL_CACHE)
    .forEach(k => caches.delete(k))).catch(() => {});
} catch { /* egal */ }
try { navigator.storage?.persist?.(); } catch { /* egal */ }
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js').catch(() => { /* egal */ });
  // PC/Mac, Erstbesuch: sobald der Service-Worker die Seite übernimmt, einmal neu laden –
  // dann ist die Seite „cross-origin isolated“ und die CPU-Rechnung nutzt mehrere Kerne (iPhone: nicht nötig).
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    let schon = false;
    try { schon = sessionStorage.getItem('bs_neu') === '1'; sessionStorage.setItem('bs_neu', '1'); } catch { schon = true; }
    if (!IOS && !self.crossOriginIsolated && !st.geladen && !schon) location.reload();
  });
}
window.addEventListener('unhandledrejection', e => status('Fehler: ' + (e.reason?.message || e.reason), true));
auftragFortsetzen();   // nach „frischem Speicher“-Neuladen: Foto wieder öffnen, ggf. Durchlauf starten
