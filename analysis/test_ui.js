/* Integrationstest für die neuen Funktionen (ohne Browser):
 *  - nur Fahrzeuge mit realTime=true werden gezeichnet
 *  - Klick-Popup holt Fahrtdetails und listet kommende Halte
 *  - Sprachumschaltung EN/DE übersetzt Oberfläche und Popup
 * Läuft gegen die echte API, mit gestubbtem DOM/deck/map. */
const fs = require('fs');
const vm = require('vm');
const path = require('path');
const { canvas2d, installGl, Path2D } = require('./gl_stub');

const DOCS = path.join(__dirname, '..', 'docs');
const META = JSON.parse(fs.readFileSync(path.join(DOCS, 'data', 'meta.json'), 'utf8'));


// Strip HTML comments, script/style blocks and tags to plain text with a
// single-pass character scanner (nested markup cannot reassemble into a tag).
function stripTags(value) {
  const html = String(value == null ? '' : value);
  const lower = html.toLowerCase();
  let out = '', i = 0;
  while (i < html.length) {
    const lt = html.indexOf('<', i);
    if (lt === -1) { out += html.slice(i); break; }
    out += html.slice(i, lt);
    if (html.startsWith('<!--', lt)) {
      const end = html.indexOf('-->', lt + 4);
      i = end === -1 ? html.length : end + 3;
      continue;
    }
    const gt = html.indexOf('>', lt + 1);
    if (gt === -1) { out += html.slice(lt); break; }
    const inside = html.slice(lt + 1, gt);
    const m = /^\s*(\/?)\s*([a-zA-Z0-9-]+)/.exec(inside);
    const closing = !!m && m[1] === '/';
    const name = m && m[2] ? m[2].toLowerCase() : '';
    if (!closing && (name === 'script' || name === 'style' || name === 'noscript')) {
      const closeStart = lower.indexOf('</' + name, gt + 1);
      if (closeStart === -1) { i = html.length; continue; }
      const closeEnd = html.indexOf('>', closeStart + 2 + name.length);
      i = closeEnd === -1 ? html.length : closeEnd + 1;
      continue;
    }
    i = gt + 1;
  }
  return out;
}

const cap = { layers: null };
let newEls = 0;
const els = {};
function el(id) {
  if (els[id]) return els[id];
  const o = {
    id, textContent: '', innerHTML: '', hidden: false, style: {}, dataset: {},
    clientWidth: 900, clientHeight: 46, width: 0, height: 0,
    children: [],
    appendChild(c) {
      if (c.parentNode && c.parentNode.children) {          // wie im DOM: verschieben, nicht duplizieren
        const i = c.parentNode.children.indexOf(c);
        if (i >= 0) c.parentNode.children.splice(i, 1);
      }
      c.parentNode = o; o.children.push(c); return c;
    },
    remove() { const p = o.parentNode; if (p) { const i = p.children.indexOf(o); if (i >= 0) p.children.splice(i, 1); } o.removed = true; },
    classList: { _s: new Set(),
      toggle(c, on) { on ? this._s.add(c) : this._s.delete(c); },
      add(c) { this._s.add(c); }, remove(c) { this._s.delete(c); },
      contains(c) { return this._s.has(c); } },
    querySelector(sel) { return el(id + sel); },
    querySelectorAll() { return []; },        // live.js verdrahtet Klick-Ziele in den Popup-Zeilen
    getContext() { return canvas2d(o); },     // Pillen werden mit Canvas 2D gerastert
  };
  // className und classList hängen zusammen — genau wie im echten DOM, sonst prüfen Tests ins Leere.
  let cn = '';
  Object.defineProperty(o, 'className', {
    get: () => Array.from(o.classList._s).join(' ') || cn,
    set: v => { cn = String(v == null ? '' : v); o.classList._s = new Set(cn.split(/\s+/).filter(Boolean)); },
  });
  els[id] = o;
  return o;
}


const hex = h => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16));
const fmt = s => { s = ((s % 86400) + 86400) % 86400; return String(Math.floor(s / 3600)).padStart(2, '0') + ':' + String(Math.floor(s % 3600 / 60)).padStart(2, '0'); };
const shortStop = n => String(n).replace(/^Darmstadt[- ]/, '');
const MODE_RGB = { tram: [255, 107, 107], bus: [46, 196, 182], rail: [199, 125, 255] };
class Layer { constructor(p) { Object.assign(this, p); } }

const store = {};
const net = { calls: [], hold: null, mapTrips: null };   // zählt echte Abrufe; hold = Promise, auf das /trip-Antworten warten
const realFetch = (url, opts) => fetch(url, { ...(opts || {}), headers: { ...((opts && opts.headers) || {}), 'User-Agent': 'hermes-darmstadt-ui-test/1.0' } });
const sandbox = {
  console, Math, JSON, Date, Number, String, Array, Object, Map, Set, parseInt, parseFloat, isNaN, isFinite,
  setTimeout, clearTimeout, setInterval, clearInterval, Promise, Float64Array, Error, Uint16Array, CustomEvent: class {},
  Path2D,
  navigator: { language: 'en-GB' },
  localStorage: { getItem: k => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); } },
  fetch: async (url, opts) => {
    net.calls.push(url);
    if (url.includes('tripId=__nolegs__')) return { ok: true, status: 200, json: async () => ({ legs: [] }) };
    if (url.includes('tripId=__xss__')) return { ok: true, status: 200, json: async () => ({ legs: [{ tripId: '__xss__',
      agencyName: '<img src=x onerror=alert(1)>', from: { name: '<b>A</b>' }, to: { name: 'Z\"><script>x</script>' },
      startTime: new Date(Date.now() + 60000).toISOString(), endTime: new Date(Date.now() + 600000).toISOString(),
      scheduledStartTime: 'garbage', intermediateStops: [{ name: '<svg onload=1>', departure: new Date(Date.now() + 120000).toISOString() }] }] }) };
    // Betreiberkarte: die Fahrt derselben Linie aus dem offenen Strom (Fixture, kein Netz)
    if (url.includes('/api/v1/map/trips')) {
      if (!net.mapTrips) return realFetch(url, opts);
      return { ok: true, status: 200, json: async () => net.mapTrips };
    }
    if (url.includes('tripId=__optrip1__')) return { ok: true, status: 200, json: async () => ({ legs: [
      { tripId: '__optrip1__', routeShortName: '4E', headsign: 'Reinheim (Odw.) Bahnhof',
        from: { name: 'Darmstadt Luisenplatz', lat: 49.8728, lon: 8.6512 },
        to: { name: 'Reinheim Bahnhof', lat: 49.8262, lon: 8.8359 },
        startTime: new Date(Date.now() + 60000).toISOString(), endTime: new Date(Date.now() + 900000).toISOString(),
        scheduledStartTime: new Date(Date.now() + 60000).toISOString(),
        intermediateStops: [
          { name: 'Darmstadt Schloss', lat: 49.8745, lon: 8.6567, departure: new Date(Date.now() + 120000).toISOString() },
          { name: 'Darmstadt Böllenfalltor', lat: 49.8555, lon: 8.6809, departure: new Date(Date.now() + 300000).toISOString() }] }] }) };
    if (net.hold && url.includes('/api/v1/trip?')) await net.hold;
    return realFetch(url, opts);
  },
  document: {
    getElementById: el, addEventListener() {}, hidden: false, documentElement: { lang: '' }, title: '',
    querySelectorAll: () => [], createElement: tag => el('new-' + tag + '-' + (++newEls)),
  },
  deck: { PathLayer: Layer, ScatterplotLayer: Layer, TextLayer: Layer },
};
sandbox.window = sandbox;
sandbox.devicePixelRatio = 1;
sandbox.matchMedia = () => ({ matches: false });      // Touch-Verhalten
sandbox.dispatchEvent = () => {};

vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(path.join(DOCS, 'i18n.js'), 'utf8'), sandbox);
vm.runInContext(fs.readFileSync(path.join(DOCS, 'live.js'), 'utf8'), sandbox);

const mapHandlers = {};
const easeCalls = [];
const containerListeners = {};
const mapContainer = {
  clientWidth: 1280, clientHeight: 800,
  addEventListener: (ev, fn) => { (containerListeners[ev] = containerListeners[ev] || []).push(fn); },
};
let mapZoom = 14;
const map = {
  getBounds: () => ({ getWest: () => 8.63, getSouth: () => 49.86, getEast: () => 8.68, getNorth: () => 49.89 }),
  getZoom: () => mapZoom, on(ev, fn) { mapHandlers[ev] = fn; },
  getContainer: () => mapContainer,
  // lineare Näherung um Darmstadt, damit die Popup-Platzierung nachrechenbar ist
  project: ([lon, lat]) => ({ x: 640 + (lon - 8.652) * 9000, y: 400 - (lat - 49.872) * 9000 }),
  easeTo: opts => { easeCalls.push(opts); },
  isMoving: () => false,
};
// Quellen, Ebenen, Bilder und Trefferabfrage wie MapLibre (die Pillen sind Kartenebenen)
const gl = installGl(map);
const overlay = { setProps(p) { cap.layers = p.layers; cap.props = p; if (p.onClick) cap.onClick = p.onClick; } };
const state = { modes: { tram: true, bus: true, rail: true }, selLine: null, selAt: 0 };
let hideCalls = 0;                          // zählt, ob die Karte auf dem Telefon das Panel wegschickt

sandbox.I18N.init();
sandbox.DarmstadtLive.attach({ map, overlay, deck: sandbox.deck, META, state, hex, fmt, shortStop, MODE_RGB, selectLine: () => {},
  hidePanel: () => { hideCalls++; } });

const wait = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  let fails = 0;
  const L = sandbox.DarmstadtLive, X = L._test;
  const check = (name, cond, extra) => { console.log(`  ${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? ' — ' + extra : ''}`); if (!cond) fails++; };

  sandbox.DarmstadtLive.setOn(true);
  for (let i = 0; i < 60 && !sandbox.DarmstadtLive.info().lastOk; i++) await wait(500);

  const info = sandbox.DarmstadtLive.info();
  console.log('\n=== Fahrzeuge ===');
  console.log(`  Anzahl: ${info.count} | Fehler: ${info.lastErr}`);
  check('Fahrzeuge vorhanden', info.count > 0);

  sandbox.DarmstadtLive.render(true);
  const heads = L._test.markers();
  console.log(`  Ebenen: ${cap.layers.map(l => l.id).join(' + ')} | Punkte: ${heads.length}`);
  check('jedes Fahrzeug hat realTime', heads.every(d => d.v.realTime === true));
  check('keine ungültigen Koordinaten', heads.every(d => isFinite(d.pos[0]) && isFinite(d.pos[1])));
  check('jedes Fahrzeug bringt Restgeometrie mit', heads.every(d => Array.isArray(d.rest)));
  {
    // Echte Daten: jedes gezeichnete Fahrzeug ist genau ein Feature, jede Linie hat ihren Bildsatz.
    const fs0 = gl.features(L._test.CANVAS.VEHICLE_SOURCE);
    const ls0 = [...new Set(fs0.map(f => f.properties.label))];
    const miss0 = ls0.filter(l => !['pill-', 'pills-', 'pillf-'].every(pre => gl.images.has(pre + l)));
    console.log(`  Canvas: ${fs0.length} Features, ${ls0.length} Linien, ${gl.images.size} Bilder, ohne Bildsatz ${miss0.length}`);
    check('echte Fahrzeuge: ein Feature je Fahrzeug, mit Bildsatz je Linie',
      fs0.length === heads.length && fs0.length > 0 && miss0.length === 0 &&
      fs0.every(f => f.properties.pillimg === 'pill-' + f.properties.label && gl.images.has(f.properties.pillimg)));
  }

  // Diese Prüfungen zitieren englische Wortlaute, also Englisch hier ausdrücklich setzen: seit
  // 2026-10-15 ist Deutsch die Vorgabe der Seite.
  sandbox.I18N.set('en');
  sandbox.DarmstadtLive.setLang();
  console.log('\n=== Popup (Klick auf ein Fahrzeug) ===');
  const v = heads[0].v;
  console.log(`  Fahrzeug: Linie ${v.lineName} | Verspätung ${v.delayMin} min | tripId ${v.tripId}`);
  await sandbox.DarmstadtLive.openPopup(v);
  const pi = sandbox.DarmstadtLive.info();
  const html = el('popup').innerHTML;
  check('Popup ist geöffnet', pi.popupOpen === true);
  check('Popup listet kommende Halte', (pi.popupStops || 0) > 0, `${pi.popupStops} Halte`);
  check('Popup nennt die Linie', html.includes(String(v.lineName)));
  check('Popup nennt Verspätungsstatus', /class="pop-delay (late|ontime|early|unknown)">(Delayed|On time|Early|Delay unknown)/.test(html));
  check('Popup weist die Ableitung aus (kein GPS)', html.includes(sandbox.I18N.t('popup.positionNote')));
  const stopMatches = html.match(/class="st-name"/g);
  console.log(`  Haltezeilen im Popup: ${stopMatches ? stopMatches.length : 0}`);

  console.log('\n=== Verspätungsstatus im Popup (explizites Wort) ===');
  const lateV = heads.map(d => d.v).find(x => x.delayMin >= 1);
  const okV = heads.map(d => d.v).find(x => x.delayMin === 0);
  const earlyV = heads.map(d => d.v).find(x => x.delayMin <= -1);
  for (const [label, cand, wantWord, wantCls] of [
    ['verspätet', lateV, /Delayed/, 'late'],
    ['pünktlich', okV, /On time/, 'ontime'],
    ['verfrüht', earlyV, /Early/, 'early'],
  ]) {
    if (!cand) { console.log(`  (kein ${label}es Fahrzeug in der Liste — übersprungen)`); continue; }
    await sandbox.DarmstadtLive.openPopup(cand);
    const m = el('popup').innerHTML.match(/class="pop-delay ([a-z]+)">([^<]*)</);
    console.log(`  ${label.padEnd(11)} Verspätung=${String(cand.delayMin).padStart(3)} min  Klasse=${m[1]}  Text="${m[2]}"`);
    check(`${label}: Statuswort und Klassenfarbe`, !!m && wantWord.test(m[2]) && m[1] === wantCls);
  }
  console.log('\n=== Popup sitzt am Fahrzeug (nächste 3 Halte, Uhrzeiten) ===');
  {
    sandbox.matchMedia = () => ({ matches: true });     // Desktop: Popup folgt dem Punkt
    const pv = heads.map(d => d.v)[0];
    await sandbox.DarmstadtLive.openPopup(pv);
    const p = el('popup');
    const left = parseFloat(p.style.left), top = parseFloat(p.style.top);
    console.log(`  Position: left=${p.style.left} top=${p.style.top} (Fenster 1280x800)`);
    check('Popup ist am Punkt platziert statt in einer festen Ecke',
      Number.isFinite(left) && Number.isFinite(top) && left > 0 && top > 0 && left < 1280 && top < 800);
    const rows = (p.innerHTML.match(/class="st-name"/g) || []).length;
    console.log(`  Haltezeilen im Popup: ${rows}`);
    check('Popup listet die kommenden Halte (Karte zeigt bis 25)', rows >= 1 && rows <= 25);
    // Deterministisch: die Karte zeigt ALLE kommenden Halte, die Kurzform bleibt bei drei (Wunsch 2026-10-15)
    const now0 = Date.now(), manyLeg = {
      from: { name: 'A', lat: 1, lon: 1 }, to: { name: 'Z', lat: 2, lon: 2 },
      startTime: new Date(now0 + 60000).toISOString(), endTime: new Date(now0 + 40 * 60000).toISOString(),
      intermediateStops: Array.from({ length: 12 }, (_, i) => ({ name: 'S' + i, lat: 1 + i / 100, lon: 1 + i / 100,
        departure: new Date(now0 + (i + 2) * 60000).toISOString() })) };
    check('Karte listet alle kommenden Halte (nicht nur drei)',
      sandbox.DarmstadtLive._test.nextStops(manyLeg, 25).length === 14,
      `${sandbox.DarmstadtLive._test.nextStops(manyLeg, 25).length} Halte`);
    check('Kurzform bleibt bei drei Halten', sandbox.DarmstadtLive._test.nextStops(manyLeg).length === 3);
    check('Obergrenze der Karte ist 25 Halte', sandbox.DarmstadtLive._test.CARD_STOPS === 25);
    check('Popup nennt die Uhrzeiten der Halte', /class="st-clock"/.test(p.innerHTML));
    check('Popup nennt Status und Verspätung als Wort', /On time|Delayed|Early/.test(p.innerHTML));
    sandbox.DarmstadtLive.render(true);          // Marken neu aufbauen, damit die Hervorhebung sitzt
    const focusF = L._test.canvasFeatures().vehicles.find(f => f.properties.focus);
    const focusImg = focusF && gl.images.get(focusF.properties.pillimg);
    const focusOps = (focusImg && focusImg.data.ops) || [];
    check('das angetippte Fahrzeug ist an seiner Marke hervorgehoben (Akzentrand)',
      !!focusF && focusF.properties.key === String(pv.tripId) &&
      focusF.properties.pillimg === 'pillf-' + String(pv.lineName) && !!focusImg &&
      focusOps.some(o => o.op === 'stroke' && o.strokeStyle === '#fff') &&
      focusOps.some(o => o.op === 'fill' && o.fillStyle === '#ffd166'),
      focusF ? `${focusF.properties.pillimg}, weißer Rand + Akzent` : 'keine Marke hervorgehoben');

    console.log('\n=== Kamera folgt dem Fahrzeug, gibt nach 2 s frei ===');
    easeCalls.length = 0;
    L._test.tapVehicle(pv);
    const zoom = easeCalls.length ? Math.max(...easeCalls.map(c => c.zoom || 0)) : 0;
    console.log(`  easeTo beim Klick: ${easeCalls.length} Aufruf(e), Zoom ${zoom}`);
    check('Klick zoomt auf das Fahrzeug', easeCalls.length > 0 && zoom >= 14.8);
    await wait(300);
    sandbox.DarmstadtLive.render(true);
    const during = easeCalls.length;
    check('Kamera begleitet den Punkt weiter', during > 1, `${during} Aufrufe`);
    await wait(2100);
    sandbox.DarmstadtLive.render(true);
    const after = easeCalls.length;
    sandbox.DarmstadtLive.render(true);
    check('nach 2 s ist die Kamera wieder frei', easeCalls.length === after, `${easeCalls.length - after} Nachläufer`);
    L._test.tapVehicle(pv);
    const nb = easeCalls.length;
    (containerListeners.wheel || []).forEach(f => f({}));
    sandbox.DarmstadtLive.render(true);
    check('eigene Geste beendet das Begleiten sofort', easeCalls.length === nb, `${easeCalls.length - nb} Aufrufe nach dem Rad`);

    // Touch-Gerät: das Popup bleibt Bottom-Sheet, es wird nicht am Punkt verschoben
    sandbox.matchMedia = () => ({ matches: false });
    await sandbox.DarmstadtLive.openPopup(pv);
    const pt = el('popup');
    check('auf Touch bleibt das Popup im Bottom-Sheet (keine Inline-Position)',
      !pt.style.left && !pt.style.top, `${pt.style.left || '-'}/${pt.style.top || '-'}`);
    // Auf dem Telefon wird nicht mitgefahren (Wunsch des Betreibers), am Rechner schon
    sandbox.DarmstadtLive._test.resetFollow();
    L._test.tapVehicle(pv);
    const phoneFollow = sandbox.DarmstadtLive._test.following();
    const phoneEase = easeCalls[easeCalls.length - 1];
    sandbox.matchMedia = () => ({ matches: true });
    sandbox.DarmstadtLive._test.resetFollow();
    L._test.tapVehicle(pv);
    const pcFollow = sandbox.DarmstadtLive._test.following();
    console.log(`  Begleiten: Telefon ${phoneFollow} (Versatz ${JSON.stringify(phoneEase && phoneEase.offset)}) | Rechner ${pcFollow}`);
    check('auf dem Telefon wird das Fahrzeug NICHT begleitet', phoneFollow === false);
    check('am Rechner wird es weiterhin begleitet', pcFollow === true);
    check('auf dem Telefon wird der Bus beim Klick einmal gezeigt — und zwar über dem Sheet',
      !!phoneEase && phoneEase.center && phoneEase.offset && phoneEase.offset[1] < 0,
      `offset ${JSON.stringify(phoneEase && phoneEase.offset)}`);
    sandbox.DarmstadtLive._test.resetFollow();
    sandbox.DarmstadtLive.closePopup();                 // sonst erbt der Haltestellen-Test nur dessen Halte
    sandbox.matchMedia = () => ({ matches: true });     // Popup wird später erneut geöffnet (Sprachprüfung)
  }

  console.log('\n=== Haltestellen aus dem Feed (echte Positionen, Klick bewegt die Kamera) ===');
  {
    sandbox.DarmstadtLive.render(true);
    const sts = L._test.stops();
    console.log(`  Halte im Ausschnitt: ${sts.length} (Modul meldet ${sandbox.DarmstadtLive.info().stops})`);
    if (!sts.length) {
      // Dünner Feed: in diesem Ausschnitt kommen gerade keine Haltestellen. Die Phase wird
      // ausdrücklich übersprungen — vorher lief sie in einen TypeError (Zugriff auf ein fehlendes
      // Ziel) und sah wie ein Codefehler aus, obwohl nur der Feed leer war.
      console.log('  übersprungen: der Feed liefert gerade keine Haltestellen in diesem Ausschnitt');
      check('Haltestellen-Phase bei leerem Feed sauber übersprungen', true);
      await sandbox.DarmstadtLive.closePopup();
      await sandbox.DarmstadtLive.openPopup(heads.map(d => d.v)[0]);
    } else {
    const stopF = gl.features(L._test.CANVAS.STOP_SOURCE);
    check('Haltestellen liegen als Daten vor und als Features in der Haltestellen-Quelle',
      sts.length > 0 && stopF.length > 0 && stopF.every(f => f.properties.kind === 'stop'),
      `${stopF.length} Features`);
    check('Halte haben echte Koordinaten und eine stopId',
      sts.length > 0 && sts.every(s => Number.isFinite(s.lat) && Number.isFinite(s.lon) && !!s.stopId));
    check('Halte liegen im Darmstadt-Ausschnitt (keine Fantasiekoordinaten)',
      sts.length > 0 && sts.every(s => s.lat > 49.6 && s.lat < 50.2 && s.lon > 8.3 && s.lon < 9.0));
    // Antippbar = die Trefferabfrage an der Stelle des Halts liefert genau diesen Halt.
    const hitOk = stopF.slice(0, 10).filter(f => {
      const pt = map.project(f.geometry.coordinates);
      const hits = map.queryRenderedFeatures([pt.x, pt.y], { layers: [L._test.CANVAS.STOP_LABELS, L._test.CANVAS.STOP_CIRCLES] });
      // 11px neben dem Punkt trifft nur noch das unsichtbare Tippziel (26px), nicht der 13px-Kreis
      const near = map.queryRenderedFeatures([pt.x + 11, pt.y], { layers: [L._test.CANVAS.STOP_HIT] });
      return hits.some(h => h.properties.key === f.properties.key) && near.some(h => h.properties.key === f.properties.key);
    }).length;
    check('Halte sind als Marken antippbar (Kreis mit Buchstabe)',
      stopF.length > 0 && stopF.every(f => String(f.properties.mark).length === 1) && hitOk === Math.min(10, stopF.length),
      `${stopF.length} Marken, ${hitOk} getroffen`);

    let found = null, deps = null;
    for (const cand of sts.slice(0, 6)) {                 // erster Halt mit gemeldeten Abfahrten
      easeCalls.length = 0;
      await sandbox.DarmstadtLive.openStation(cand);
      const n = sandbox.DarmstadtLive.info().popupDepartures;
      if (typeof n === 'number' && n > 0) { found = cand; deps = n; break; }
    }
    const target = found || sts[0];
    if (!found) { easeCalls.length = 0; await sandbox.DarmstadtLive.openStation(target); }
    const inf = sandbox.DarmstadtLive.info();
    console.log(`  Halt "${target.name}": Kamera-Zoom ${easeCalls.length ? easeCalls[0].zoom : '-'} | Abfahrten ${inf.popupDepartures}`);
    check('Klick auf einen Halt bewegt die Kamera genau dorthin',
      easeCalls.length > 0 && Array.isArray(easeCalls[0].center) &&
      Math.abs(easeCalls[0].center[0] - target.lon) < 1e-9 && Math.abs(easeCalls[0].center[1] - target.lat) < 1e-9);
    check('Popup ist als Haltestelle geöffnet', inf.popupKind === 'station' && inf.popupOpen === true);
    check('Haltestellenkarte listet Abfahrten', typeof inf.popupDepartures === 'number' && inf.popupDepartures >= 1,
      `popupDepartures=${inf.popupDepartures}`);
    const sh = el('popup').innerHTML;
    check('Karte nennt Halt, Abfahrtsüberschrift und Linienbadge',
      /class="st-line"/.test(sh) && sh.includes(sandbox.I18N.t('station.departures')));
    check('Karte nennt Uhrzeiten der Abfahrten', /class="st-clock"/.test(sh));
    check('Karte weist die Quelle der Positionen aus', sh.includes(sandbox.I18N.t('station.mapNote')));
    // Für die folgende Sprachprüfung eine Fahrzeugkarte geöffnet lassen (dort steht "Nächste Halte")
    await sandbox.DarmstadtLive.openPopup(heads.map(d => d.v)[0]);
    }
  }

  console.log('\n=== Halt in der Fahrzeugkarte anklicken -> dorthin springen ===');
  {
    await sandbox.DarmstadtLive.openPopup(heads.map(d => d.v)[0]);
    const list = sandbox.DarmstadtLive._test.popupStopList();
    const withCoords = list.find(s => s.lat !== null && s.lon !== null);
    console.log(`  Halte in der Karte: ${list.length}, davon mit Koordinaten: ${list.filter(s => s.lat !== null && s.lon !== null).length}`);
    check('Halte der Fahrzeugkarte bringen Koordinaten und Kennung mit', !!withCoords && !!withCoords.stopId);
    if (withCoords) {
      easeCalls.length = 0;
      sandbox.DarmstadtLive._test.goToStop(list.indexOf(withCoords));
      const inf = sandbox.DarmstadtLive.info();
      console.log(`  Sprung zu "${withCoords.full}": Kamera ${easeCalls.length ? JSON.stringify(easeCalls[0].center) : '-'} | Art ${inf.popupKind} | Abfahrten ${inf.popupDepartures}`);
      check('Klick auf einen Halt springt genau dorthin',
        easeCalls.length > 0 && Math.abs(easeCalls[0].center[0] - withCoords.lon) < 1e-9 && Math.abs(easeCalls[0].center[1] - withCoords.lat) < 1e-9);
      check('und zwar ohne Kamera-Animation (sofort)', easeCalls.length > 0 && easeCalls[0].duration === 0);
      check('und öffnet die Haltestellenkarte', inf.popupKind === 'station');
    }
    sandbox.DarmstadtLive.closePopup();
    await sandbox.DarmstadtLive.openPopup(heads.map(d => d.v)[0]);   // für die Sprachprüfung offen lassen
  }

  // Gezeichnete Halte = Haltemarken im DOM (die Karte selbst zeichnet nur Linien).
  const shownStopsNow = () => gl.features(L._test.CANVAS.STOP_SOURCE)
    .map(f => ({ name: f.properties.mark, focus: f.properties.focus === true }));

  console.log('\n=== Linie wählen -> nur diese Linie auf der Karte ===');
  {
    const byLine = new Map();
    for (const d of heads) if (d.v.lineIdx >= 0) byLine.set(d.v.lineIdx, (byLine.get(d.v.lineIdx) || 0) + 1);
    const pick = [...byLine.entries()].sort((a, b) => b[1] - a[1])[0];
    check('mindestens eine Linie mit Fahrzeugen vorhanden', !!pick);
    if (pick) {
      const [lineIdx, before] = pick;
      state.selLine = lineIdx; state.selAt = Date.now();   // wie ein Klick auf den Chip im Panel
      sandbox.DarmstadtLive.closePopup();
      sandbox.DarmstadtLive.render(true);
      const shown = L._test.markers();
      const st = shownStopsNow();
      console.log(`  Linie ${META.lines[lineIdx].name}: ${before} Fahrzeuge vorher, ${shown.length} gezeichnet, Halte ${st.length}`);
      check('nur Fahrzeuge der gewählten Linie werden gezeichnet', shown.length > 0 && shown.every(d => d.v.lineIdx === lineIdx));
      const lineF = gl.features(L._test.CANVAS.VEHICLE_SOURCE);
      check('… und genau diese liegen in der Fahrzeug-Quelle', lineF.length === shown.length &&
        lineF.every(f => shown.some(d => String(d.v.tripId) === f.properties.key)), `${lineF.length} Features`);
      check('und keine Haltestellen (kein Rauschen)', st.length === 0);

      await sandbox.DarmstadtLive.openPopup(shown[0].v);
      sandbox.DarmstadtLive.render(true);
      const st2 = shownStopsNow();
      console.log(`  Fahrzeug markiert: nur dessen Halte (${st2.length}), alle als Fokus: ${st2.every(s => s.focus === true)}`);
      check('markiertes Fahrzeug zeigt nur seine eigenen Halte', st2.length > 0 && st2.every(s => s.focus === true));

      sandbox.DarmstadtLive.closePopup(); state.selLine = null;
      sandbox.DarmstadtLive.render(true);
      const st3 = shownStopsNow();
      check('ohne Auswahl erscheinen wieder alle Halte', st3.length > 0 && !st3.some(s => s.focus));

      // Nach 10 s ohne Interaktion dürfen die Halte zurückkommen (Ruheuhr in state.selAt)
      state.selLine = lineIdx; state.selAt = Date.now();
      sandbox.DarmstadtLive.render(true);
      const stHidden = shownStopsNow().length;
      sandbox.DarmstadtLive._test.setRelaxAt(Date.now() - sandbox.DarmstadtLive._test.RELAX_MS - 1000);
      sandbox.DarmstadtLive.render(true);
      const stBack = shownStopsNow().length;
      console.log(`  Ruheuhr: Halte sofort ${stHidden} -> nach 10 s ${stBack}`);
      check('sofort nach der Linienwahl keine Halte', stHidden === 0);
      check('nach 10 s ohne Interaktion kommen die Halte zurück', stBack > 0);
      state.selLine = null;
      sandbox.DarmstadtLive.render(true);
      await sandbox.DarmstadtLive.openPopup(heads.map(d => d.v)[0]);   // für die Sprachprüfung offen lassen
    }
  }

  console.log('\n=== Verbindungslinie, ziehbare Karte, Telefon-Schublade ===');
  {
    const t = sandbox.DarmstadtLive._test;
    check('Verbindungslinie rechnet von Ecke zu Punkt',
      t.leaderD({ x: 10, y: 20 }, { x: 30, y: 40 }) === 'M 10.0 20.0 L 30.0 40.0');

    // bevorzugt rechts über dem Punkt; am rechten Rand links daneben, oben kein Platz -> darunter
    const right = t.layoutPopup({ x: 100, y: 400 }, 300, 200, 1280, 800, 8);
    const leftEdge = t.layoutPopup({ x: 1270, y: 400 }, 300, 200, 1280, 800, 8);
    const topEdge = t.layoutPopup({ x: 600, y: 5 }, 300, 200, 1280, 800, 8);
    console.log(`  Karte: rechts ${JSON.stringify(right)} | Rand rechts ${JSON.stringify(leftEdge)} | am oberen Rand ${JSON.stringify(topEdge)}`);
    check('Karte sitzt rechts über dem Punkt', right.x === 118 && right.y === 188);
    check('am rechten Rand wechselt sie nach links', leftEdge.x + 300 <= 1272 && leftEdge.x < 1270 - 100);
    check('am oberen Rand rutscht sie unter den Punkt', topEdge.y === 23);
    check('Karte bleibt im Bild (>= 8px Rand)',
      [right, leftEdge, topEdge].every(p => p.x >= 8 && p.y >= 8 && p.x + 300 <= 1272 && p.y + 200 <= 792));

    // Vom Nutzer gezogene Karte: gleicher Punkt, aber um den Versatz verschoben
    await sandbox.DarmstadtLive.openPopup(heads.map(d => d.v)[0]);
    const el = sandbox.DarmstadtLive._test;
    el.setDrag(null); sandbox.DarmstadtLive.render(true);
    const baseL = parseFloat(sandbox.document.getElementById('popup').style.left);
    const baseT = parseFloat(sandbox.document.getElementById('popup').style.top);
    el.setDrag({ dx: -80, dy: 45 }); sandbox.DarmstadtLive.render(true);
    const dragL = parseFloat(sandbox.document.getElementById('popup').style.left);
    const dragT = parseFloat(sandbox.document.getElementById('popup').style.top);
    console.log(`  Versatz: vorher (${baseL},${baseT}) -> gezogen (${dragL},${dragT})`);
    check('gezogene Karte wandert genau um den Versatz (und bleibt am Punkt)',
      Math.abs((dragL - baseL) + 80) < 1.5 && Math.abs((dragT - baseT) - 45) < 1.5);

    // Weit über den Rand gezogen: die Karte muss im Bild bleiben (sie war oben nicht mehr greifbar)
    el.setDrag({ dx: 0, dy: -5000 }); sandbox.DarmstadtLive.render(true);
    const clampTop = parseFloat(sandbox.document.getElementById('popup').style.top);
    el.setDrag({ dx: 5000, dy: 5000 }); sandbox.DarmstadtLive.render(true);
    const clampBox = sandbox.document.getElementById('popup').style;
    console.log(`  Begrenzung: oben ${clampTop} | rechts/unten ${clampBox.left}/${clampBox.top}`);
    check('gezogene Karte bleibt im Bild (oberer Rand)', clampTop >= 8, `top ${clampTop}`);
    check('gezogene Karte bleibt im Bild (rechter/unterer Rand)',
      parseFloat(clampBox.left) <= 1280 - 240 - 8 && parseFloat(clampBox.top) <= 800 - 132 - 8,
      `${clampBox.left}/${clampBox.top}`);
    el.setDrag(null);

    // Tippen auf die Karte schließt auf dem Telefon das Panel
    const before = hideCalls;
    check('deck.gl bekommt kein onClick (sonst schlösse sein Leer-Tipp die eben geöffnete Karte)',
      !!cap.props && cap.props.onClick === null);
    check('die Karte hat einen Klick-Handler für die Marken-Ebenen', typeof mapHandlers.click === 'function');
    mapHandlers.click({ point: { x: -5000, y: -5000 } });     // Tipp ins Leere, über den Klick der Karte
    check('Tipp auf die Karte schließt das Panel (Telefon-Haken wird gerufen)', hideCalls === before + 1);
    check('und startet die 10-s-Ruheuhr neu', typeof state.selAt === 'number' && state.selAt > 0);
    sandbox.DarmstadtLive.closePopup();
    await sandbox.DarmstadtLive.openPopup(heads.map(d => d.v)[0]);   // für die Sprachprüfung offen lassen
  }

  console.log('\n=== Sprachumschaltung ===');
  sandbox.I18N.set('en');                     // Vergleichsbasis: englische Wortlaute
  sandbox.DarmstadtLive.setLang();
  const enTitle = el('livestat').innerHTML;
  sandbox.I18N.set('de');
  sandbox.DarmstadtLive.setLang();
  const deTitle = el('livestat').innerHTML;
  console.log(`  EN: ${stripTags(enTitle)}`);
  console.log(`  DE: ${stripTags(deTitle)}`);
  check('livestat ist deutsch', /Fahrzeuge unterwegs/.test(deTitle));
  check('livestat war englisch', /vehicles en route/.test(enTitle));
  console.log(`  Popup-Text (de): ${stripTags(el('popup').innerHTML).replace(/\s+/g, ' ').trim().slice(0, 130)}`);
  check('Popup wurde übersetzt', el('popup').innerHTML.includes('Nächste Halte'));
  check('Sprachwahl gespeichert', store['darmstadt-live-lang'] === 'de');
  check('Dokumentensprache gesetzt', sandbox.document.documentElement.lang === 'de');

  sandbox.DarmstadtLive.closePopup();
  check('Popup schließt', sandbox.DarmstadtLive.info().popupOpen === false);
  check('Popup-Timer nach dem Schließen gestoppt', sandbox.DarmstadtLive.info().popupTimer === false);
  sandbox.I18N.set('en');

  const iso = ms => new Date(Date.now() + ms).toISOString();
  const enc = pts => {                      // Google-Polyline-Kodierung (lat, lon)
    let out = '', pl = 0, pn = 0;
    const e = v => { v = v < 0 ? ~(v << 1) : v << 1; let s = ''; while (v >= 0x20) { s += String.fromCharCode((0x20 | (v & 0x1f)) + 63); v >>= 5; } return s + String.fromCharCode(v + 63); };
    for (const [lat, lon] of pts) { const a = Math.round(lat * 1e5), b = Math.round(lon * 1e5); out += e(a - pl) + e(b - pn); pl = a; pn = b; }
    return out;
  };
  const POLY = enc([[49.872, 8.650], [49.873, 8.655], [49.874, 8.660]]);
  const rec = o => Object.assign({ mode: 'TRAM', realTime: true, polyline: POLY, departure: iso(-30000), arrival: iso(60000),
    scheduledDeparture: iso(-90000), from: { name: 'Darmstadt Schloss', stopId: 's1' }, to: { name: 'Darmstadt Luisenplatz' },
    trips: [{ tripId: 't-' + Math.random(), routeShortName: '4' }] }, o);

  console.log('\n=== Nur Echtzeit (synthetische Datensätze) ===');
  const rt = X.buildVehicles([rec({ realTime: false }), rec({ realTime: 'true' }), rec({ realTime: undefined }), rec({})]);
  check('realTime=false/"true"/fehlend werden verworfen, nur realTime===true bleibt', rt.length === 1 && rt[0].realTime === true, `${rt.length} gebaut`);

  console.log('\n=== Fehlerhafte API-Datensätze ===');
  let built, threw = null;
  try {
    built = X.buildVehicles([null, 7, 'x', {}, rec({ trips: null }), rec({ trips: 'nope' }), rec({ polyline: 12345 }),
      rec({ departure: 'kaputt' }), rec({ arrival: 'kaputt' }), rec({ polyline: '@@' }),
      rec({ scheduledDeparture: 'kaputt', trips: [{ tripId: 'badsched', routeShortName: 5 }] }),
      rec({ routeColor: 'zz<x>z', trips: [{ tripId: 'badcolor' }] }), rec({ from: null, to: null, trips: [{ tripId: 'nostops' }] })]);
  } catch (e) { threw = e; }
  check('fehlerhafte Datensätze werfen keine Ausnahme', !threw, threw && threw.message);
  built = built || [];
  console.log(`  gebaut: ${built.map(v => v.tripId.slice(0, 10) + ':' + v.delayMin).join(', ')}`);
  const bs = built.find(v => v.tripId === 'badsched');
  check('ungültige Sollzeit -> Verspätung unbekannt (nicht NaN, nicht "On time")',
    bs && bs.delayMin === null && X.delayText(bs.delayMin) === 'Delay unknown' && X.delayClass(bs.delayMin) === 'unknown');
  check('Liniennummer als Zahl wird zu Text', bs && bs.lineName === '5');
  const at = X.vehiclesAt.call ? (X.setVehicles(built), X.vehiclesAt(Date.now())) : [];
  check('keine NaN-Positionen aus fehlerhaften Datensätzen', at.length > 0 && at.every(c => isFinite(c.pos[0]) && isFinite(c.pos[1])), `${at.length} Positionen`);
  const bc = built.find(v => v.tripId === 'badcolor');
  sandbox.DarmstadtLive.render(true);
  const mks = L._test.markers();
  check('ungültige routeColor ergibt keine kaputte Marke (weißes Pill, Position endlich)',
    !!bc && mks.length > 0 && mks.every(d => isFinite(d.pos[0]) && isFinite(d.pos[1])));
  const ns = built.find(v => v.tripId === 'nostops');
  check('fehlende from/to-Halte: leere Namen statt "undefined"', ns && ns.fromName === '' && ns.dest === '');
  check('Statistik zählt unbekannte Verspätung nicht als pünktlich', !/NaN/.test(el('livestat').innerHTML));

  console.log('\n=== Statuswort für alle Fälle (synthetisch, unabhängig von der aktuellen Lage) ===');
  for (const [d, word, cls] of [[3, 'Delayed · +3 min', 'late'], [0, 'On time', 'ontime'], [-2, 'Early · −2 min', 'early'], [null, 'Delay unknown', 'unknown']]) {
    console.log(`  delay=${String(d).padStart(4)} -> "${X.delayText(d)}" / ${X.delayClass(d)}`);
    check(`Statuswort für ${d}`, X.delayText(d) === word && X.delayClass(d) === cls);
  }

  console.log('\n=== Veraltete Positionen ===');
  const old = X.buildVehicles([rec({ trips: [{ tripId: 'old' }] })])[0];
  old.dep = Date.now() - 300000; old.arr = Date.now() - 120000;    // Abschnitt seit 2 min vorbei, kein neuer Abruf
  X.setVehicles([old]);
  check('Fahrzeug mit längst beendetem Abschnitt wird nicht mehr gezeichnet', X.vehiclesAt(Date.now()).length === 0);

  console.log('\n=== HTML-Escaping (XSS aus API-Texten) ===');
  const evil = X.buildVehicles([rec({ to: { name: '<img src=x onerror=alert(1)>' }, from: { name: '"><script>alert(2)</script>' },
    trips: [{ tripId: '__xss__', routeShortName: '<b onmouseover=alert(3)>9</b>', headsign: '<iframe src=//x>' }] })])[0];
  check('esc() maskiert & < > " \'', X.esc(`&<>"'`) === '&amp;&lt;&gt;&quot;&#39;');
  await L.openPopup(evil);
  const ph = el('popup').innerHTML;
  const rawTags = ph.match(/<(img|script|iframe|svg|b onmouseover)[^>]*>/gi);
  check('Popup enthält keine API-HTML-Tags', !rawTags, rawTags && rawTags.join(' '));
  check('Popup zeigt die API-Texte maskiert an', ph.includes('&lt;img src=x onerror=alert(1)&gt;') && ph.includes('&lt;svg onload=1&gt;'));
  sandbox.matchMedia = () => ({ matches: true });   // Maus: Tooltip
  cap.layers = null; X.setVehicles([evil]); L.render(true);
  const tipEl = el('tip'); tipEl.innerHTML = '';
  const ov = { setProps(p) { cap.layers = p.layers; cap.hover = p.onHover; } };
  sandbox.DarmstadtLive.attach({ map, overlay: ov, deck: sandbox.deck, META, state, hex, fmt, shortStop, MODE_RGB, selectLine: () => {} });
  L.render(true);
  cap.hover({ object: { v: evil }, x: 1, y: 1 });
  check('Hover-Tooltip maskiert API-Texte', !/<(img|iframe|b onmouseover)/i.test(tipEl.innerHTML) && tipEl.innerHTML.includes('&lt;b onmouseover'));
  sandbox.matchMedia = () => ({ matches: false });
  check('Touch: kein Hover-Tooltip', (cap.hover({ object: { v: evil }, x: 1, y: 1 }), tipEl.style.display === 'none'));
  L.closePopup();

  console.log('\n=== Popup: Fahrt ohne Abschnitte / fehlgeschlagene Abfrage ===');
  const nolegs = Object.assign({}, evil, { tripId: '__nolegs__', lineName: '4' });
  await L.openPopup(nolegs);
  check('keine legs -> eigene Meldung statt leerer Haltliste', L.info().popupError === 'noLegs' && el('popup').innerHTML.includes('No stop list was returned'));
  const bogus = Object.assign({}, evil, { tripId: 'bogus-trip-id', lineName: '4' });
  await L.openPopup(bogus);
  const be = L.info().popupError;
  console.log(`  Abfrage mit ungültiger tripId -> Fehler: ${be}`);
  check('fehlgeschlagene Abfrage zeigt "Trip details unavailable" (HTTP-Fehler oder Netzfehler)',
    !!be && el('popup').innerHTML.includes('Trip details unavailable'));
  L.closePopup();

  console.log('\n=== Popup: Wettlauf und Timer ===');
  const realV = heads.map(d => d.v);
  let release; net.hold = new Promise(r => { release = r; });
  const p1 = L.openPopup(realV[0]);
  L.closePopup();                            // schließen, solange die Abfrage noch läuft
  release(); await p1; net.hold = null;
  check('nach Schließen während der Abfrage bleibt das Popup zu', L.info().popupOpen === false);
  check('… und es wird kein Auffrisch-Timer gesetzt', L.info().popupTimer === false);
  check('… und der Inhalt bleibt leer', el('popup').innerHTML === '');
  if (realV.length >= 2) {
    let r2; net.hold = new Promise(r => { r2 = r; });
    const pa = L.openPopup(realV[0]);
    const pb = L.openPopup(realV[1]);       // zweites Fahrzeug, bevor das erste antwortet
    r2(); await Promise.all([pa, pb]); net.hold = null;
    const html2 = el('popup').innerHTML;
    check('schneller Wechsel: Popup zeigt das zuletzt angetippte Fahrzeug',
      html2.includes('>' + X.esc(realV[1].lineName) + '<') && L.info().popupOpen, `Linie ${realV[1].lineName}`);
    check('… mit genau einem Auffrisch-Timer', L.info().popupTimer === true);
    const before = net.calls.length;
    sandbox.I18N.set('de'); L.setLang();
    check('Sprachwechsel übersetzt das Popup ohne neuen Abruf', net.calls.length === before && el('popup').innerHTML.includes('Nächste Halte'));
    sandbox.I18N.set('en'); L.setLang();
    L.closePopup();
  } else console.log('  (weniger als 2 Live-Fahrzeuge — Wechseltest übersprungen, ausdrücklich nicht bestanden gewertet)'), check('mind. 2 Live-Fahrzeuge für den Wechseltest', false);

  console.log('\n=== Abruf aus, wenn der Modus aus ist ===');
  L.setOn(false);
  const n0 = net.calls.length;
  await L.refresh();
  if (mapHandlers.moveend) mapHandlers.moveend();
  await wait(1000);
  check('setOn(false): kein Poll-Intervall mehr', L.info().polling === false && L.info().active === false);
  check('setOn(false): weder refresh() noch Kartenbewegung rufen die API ab', net.calls.length === n0, `${net.calls.length - n0} Abrufe`);
  L.setOn(true);
  await wait(50);
  check('setOn(true): Abruf läuft wieder', net.calls.length > n0 && L.info().polling === true);
  L.setOn(false);

  console.log('\n=== Suche und Favoriten (search.js) ===');
  vm.runInContext(fs.readFileSync(path.join(DOCS, 'search.js'), 'utf8'), sandbox);
  const SE = sandbox.DarmstadtSearch;
  check('Suchmodul wird bereitgestellt', !!SE && typeof SE.matchStations === 'function' && typeof SE.load === 'function');
  check('Normalisierung: Umlaute, ß, Groß-/Kleinschreibung, Leerraum',
    SE.norm('Hauptbahnhof') === SE.norm('hauptbahnhof') && SE.norm('Groß-Gerau') === 'gross-gerau' &&
    SE.norm('  Mehr   fach ') === 'mehr fach' && SE.norm('  ') === '' && SE.norm(null) === '');
  const pool = [
    { name: 'Darmstadt Hauptbahnhof', lon: 8.66, lat: 49.87 },
    { name: 'Darmstadt Hauptbahnhof', lon: 8.66, lat: 49.87 },
    { name: 'Langen Hauptbahnhof', lon: 8.6, lat: 49.97 },
    { name: 'Darmstadt Schloss', lon: 8.65, lat: 49.87 },
    { name: 'Hauptbahnhof Nord', lon: 8.7, lat: 49.9 },
    { name: 'Bahnhofstraße', lon: 8.64, lat: 49.88 },
  ];
  const found = SE.matchStations('HAUPT', pool, 7).map(s => s.name);
  console.log(`  Treffer für "HAUPT": ${found.join(' | ')}`);
  check('Suche trifft unabhängig von Schreibweise', found.length === 3);
  check('Namensanfang vor Wortanfang vor Treffern mitten im Namen',
    found.join('|') === 'Hauptbahnhof Nord|Darmstadt Hauptbahnhof|Langen Hauptbahnhof');
  const ranked = SE.matchStations('bahnhof', pool, 9).map(s => s.name);
  console.log(`  Treffer für "bahnhof": ${ranked.join(' | ')}`);
  check('Namensanfang steht vor Treffern mitten im Namen',
    ranked[0] === 'Bahnhofstraße' && ranked.slice(1).every(n => SE.norm(n).indexOf('bahnhof') > 0));
  check('Duplikate werden entfernt', SE.matchStations('haupt', pool, 9).filter(s => s.name === 'Darmstadt Hauptbahnhof').length === 1);
  // Ein Halt, mehrere Bahnsteige: der Feed liefert je Steig einen Eintrag plus den Halt der Station.
  // Für die Trefferliste zählt der Name — sonst stünde der Hauptbahnhof siebenmal da.
  const platforms = [
    { name: 'Darmstadt Hauptbahnhof', lon: 8.6631, lat: 49.8726 },                       // unser Bestand, ohne Kennung
    { name: 'Darmstadt Hauptbahnhof', lon: 8.6632, lat: 49.8727, stopId: 'de-DELFI_de:06411:9071:1:1' },
    { name: 'Darmstadt Hauptbahnhof', lon: 8.6633, lat: 49.8728, stopId: 'de-DELFI_de:06411:9071:2:2' },
    { name: 'Darmstadt Hauptbahnhof', lon: 8.6634, lat: 49.8729, stopId: 'de-DELFI_de:06411:9071:3:3' },
    { name: 'Darmstadt Hauptbahnhof', lon: 8.6635, lat: 49.8730, stopId: 'de-DELFI_de:06411:9071:4:4' },
    { name: 'Darmstadt Hauptbahnhof', lon: 8.6636, lat: 49.8731, stopId: 'de-DELFI_de:06411:9071:5:5' },
    { name: 'Darmstadt Hauptbahnhof', lon: 8.6637, lat: 49.8732, stopId: 'de-DELFI_de:06411:9071' },   // Halt der Station
  ];
  const hbf = SE.matchStations('darmstadt hauptbahnhof', platforms, 7);
  check('derselbe Halt erscheint nur einmal, egal wie viele Steige der Feed meldet',
    hbf.length === 1, `${hbf.length} Treffer`);
  check('überlebt der Eintrag mit Halt-Kennung (Abfahrten brauchen sie)', !!(hbf[0] && hbf[0].stopId));
  check('Stationshalt schlägt Steighalt', hbf[0].stopId === 'de-DELFI_de:06411:9071');
  check('nur Steige vorhanden: ein Treffer mit Kennung',
    SE.matchStations('darmstadt hauptbahnhof', platforms.slice(1, 4), 7).length === 1 &&
    !!SE.matchStations('darmstadt hauptbahnhof', platforms.slice(1, 4), 7)[0].stopId);
  const hbfMixed = SE.matchStations('hauptbahnhof', platforms.slice(0, 2), 7);
  check('unser Eintrag ohne Kennung verliert gegen den Feed-Halt',
    hbfMixed.length === 1 && hbfMixed[0].stopId === 'de-DELFI_de:06411:9071:1:1');
  check('Trefferzahl ist begrenzt', SE.matchStations('haupt', pool, 1).length === 1 && SE.matchStations('a', pool, 2).length === 2);
  check('leere Suche und Nullwerte liefern nichts', SE.matchStations('   ', pool, 7).length === 0 && SE.matchStations(null, null, 7).length === 0);

  delete store[SE.KEY];
  let fav = SE.load();
  check('Favoriten starten leer', fav.stations.length === 0 && fav.lines.length === 0);
  const one = { name: 'Darmstadt Schloss', lat: 49.87, lon: 8.65, stopId: 'st1' };
  fav = SE.toggleStation(fav, one); SE.save(fav);
  check('gemerkter Halt steht im Speicher', SE.load().stations.length === 1 && SE.load().stations[0].stopId === 'st1');
  fav = SE.toggleStation(fav, { name: 'Darmstadt Schloss', lat: 1, lon: 2, stopId: 'st1' });
  check('derselbe Halt wird nicht doppelt gemerkt (gleiche Kennung, andere Werte)', fav.stations.length === 0);
  fav = SE.toggleStation(fav, { name: 'Darmstadt Schloss', lat: 49.87, lon: 8.65 });
  fav = SE.toggleStation(fav, { name: 'Darmstadt Schloss', lat: 49.87, lon: 8.65 });
  check('ohne Kennung wird über den Namen entdoppelt', fav.stations.length === 0);
  fav = SE.toggleLine(fav, 4);
  check('Linie merken und wieder entfernen', SE.hasLine(fav, 4) === 0 && SE.toggleLine(fav, 4).lines.length === 0);
  fav = SE.toggleLine(SE.toggleLine(fav, 7), 2); SE.save(fav);
  check('mehrere Linien überleben das Neuladen', SE.load().lines.join(',') === '4,7,2');
  store[SE.KEY] = '{kaputt';
  check('kaputter Speicherinhalt legt die Seite nicht lahm', SE.load().stations.length === 0 && SE.load().lines.length === 0);
  store[SE.KEY] = JSON.stringify({ stations: [{ name: 'X' }], lines: [3, -1, 'a', null] });
  check('unerwartete Werte werden aussortiert', SE.load().stations.length === 1 && SE.load().lines.join(',') === '3');

  console.log('\n=== Stern in der Haltestellenkarte ===');
  const tapped = [];
  sandbox.DarmstadtLive.attach({ map, overlay, deck: sandbox.deck, META, state, hex, fmt, shortStop, MODE_RGB,
    selectLine: () => {}, hidePanel: () => {},
    fav: { has: s => !!s && /Hauptbahnhof/.test(s.name), toggle: s => tapped.push(s.name) } });
  await sandbox.DarmstadtLive.openStation({ name: 'Darmstadt Hauptbahnhof', lat: 49.872, lon: 8.652 }, true);
  await wait(60);
  const cardHtml = el('popup').innerHTML;
  check('Haltestellenkarte zeigt den Merken-Stern', /class="pop-star/.test(cardHtml));
  check('Stern zeigt den gemerkten Zustand', /class="pop-star on"/.test(cardHtml));
  const starEl = el('popup').querySelector('.pop-star');
  check('Stern ist verdrahtet', typeof starEl.onclick === 'function');
  if (typeof starEl.onclick === 'function') starEl.onclick();
  check('Tippen auf den Stern meldet den Halt an die Favoritenlogik', tapped.length === 1 && /Hauptbahnhof/.test(tapped[0]));

  console.log('\n=== Telefon: Panel schließt beim Auswählen, Fahrzeug statt Linie ===');
  // live.js bittet bei jeder Auswahl um das Schließen; ob es passiert, entscheidet index.html anhand
  // der Layout-Abfrage. Der Haken hier spiegelt genau diese Entscheidung.
  const DRAWER = '(max-width: 700px), (hover: none) and (pointer: coarse)';
  const touchNow = () => !!sandbox.matchMedia(DRAWER).matches;
  const lineCalls = [];
  L.attach({ map, overlay, deck: sandbox.deck, META, state, hex, fmt, shortStop, MODE_RGB,
    selectLine: li => lineCalls.push(li), hidePanel: () => { if (touchNow()) hideCalls++; } });
  sandbox.matchMedia = q => ({ matches: q === DRAWER });         // Telefon
  hideCalls = 0; lineCalls.length = 0;
  state.selLine = 1;                                             // eine Linie ist gerade gewählt
  L._test.tapVehicle({ tripId: 'Z1', lineName: '3', mode: 'tram' });
  check('Fahrzeug antippen schließt auf dem Telefon das Panel', hideCalls === 1, `${hideCalls}`);
  check('Fahrzeug antippen hebt die Linienauswahl auf (nicht die Linie fokussieren)',
    lineCalls.length === 1 && lineCalls[0] === null, JSON.stringify(lineCalls));
  state.selLine = null;
  sandbox.matchMedia = () => ({ matches: false });                // Rechner
  hideCalls = 0;
  L._test.tapVehicle({ tripId: 'Z2', lineName: '3', mode: 'tram' });
  check('auf dem Rechner bleibt das Panel stehen', hideCalls === 0, `${hideCalls}`);
  L.closePopup();

  console.log('\n=== Marken: GPU-Pillen (Kartenebenen statt DOM) ===');
  L.setOn(false);
  L.render(true);
  const C = L._test.CANVAS;
  const drawn = L._test.markers();
  const feats = gl.features(C.VEHICLE_SOURCE);
  // Kein einziges Marken-Element im DOM: weder in #markers noch irgendwo sonst als .mk/.stopmk.
  const domMarks = Object.values(els).filter(n => n && n.classList && !n.removed &&
    (n.classList.contains('mk') || n.classList.contains('stopmk')));
  console.log(`  Features: ${feats.length}, gezeichnete Fahrzeuge: ${drawn.length}, DOM-Marken: ${domMarks.length}, #markers-Kinder: ${el('markers').children.length}`);
  check('keine Fahrzeug- oder Haltemarke im DOM', domMarks.length === 0 && el('markers').children.length === 0);
  check('Ebenen und Quellen liegen in der Karte (Quelle, Tippziel, Pillen, Halte)',
    !!map.getSource(C.VEHICLE_SOURCE) && !!map.getSource(C.STOP_SOURCE) &&
    map.getLayer(C.VEHICLE_PILLS).type === 'symbol' && map.getLayer(C.VEHICLE_HIT).type === 'circle' &&
    !!map.getLayer(C.STOP_CIRCLES) && !!map.getLayer(C.STOP_LABELS) &&
    JSON.stringify(map.getLayer(C.VEHICLE_PILLS).layout['icon-image']) === '["get","pillimg"]');
  check('für jedes gezeichnete Fahrzeug gibt es genau ein Feature', feats.length === drawn.length && drawn.length > 0,
    `${feats.length}/${drawn.length}`);
  check('jedes Feature trägt label, mode, source und pillimg',
    feats.every(f => f.properties.kind === 'vehicle' && typeof f.properties.label === 'string' && f.properties.label.length > 0 &&
      ['tram', 'bus', 'rail'].includes(f.properties.mode) && ['open', 'operator'].includes(f.properties.source) &&
      f.properties.pillimg === 'pill-' + f.properties.label));
  const labels = [...new Set(feats.map(f => f.properties.label))];
  const missing = labels.filter(l => !['pill-', 'pills-', 'pillf-'].every(pre => gl.images.has(pre + l)));
  console.log(`  Linien: ${labels.length}, Bilder: ${gl.images.size}, ohne Bildsatz: ${JSON.stringify(missing)}`);
  check('für jede Linie liegen alle drei Bilder vor (normal, kompakt, Fokus)', labels.length > 0 && missing.length === 0);
  check('Bilder sind ImageData mit pixelRatio 2 (kein <canvas>)',
    [...gl.images.values()].every(im => im.pixelRatio === 2 && im.data.data && im.data.data.length === im.data.width * im.data.height * 4));
  // Die Liniennummer steht roh im Bild — es gibt kein HTML mehr, in das ein API-Text gelangen könnte.
  const textOf = l => ((gl.images.get('pill-' + l) || { data: { ops: [] } }).data.ops.find(o => o.op === 'text') || {}).text;
  check('jede Pille zeigt ihre Liniennummer als Text', labels.every(l => textOf(l) === l),
    labels.slice(0, 6).map(l => `${l}=${textOf(l)}`).join(' '));
  check('Pillenfarbe = Verkehrsart', feats.every(f => {
    const im = gl.images.get(f.properties.pillimg);
    const want = { tram: '#ff6b6b', bus: '#2ec4b6', rail: '#c77dff' }[f.properties.mode];
    return im && im.data.ops.some(o => o.op === 'fill' && o.fillStyle === want);
  }));
  // Die drei Verkehrsarten haben drei verschiedene Sinnbilder (direkt am Bauer geprüft, ohne Daten).
  const iconOf = mode => (L._test.makeVehiclePill('3', mode, false, false, false).ops.find(o => o.op === 'fill' && o.path) || {}).path;
  const icons = ['tram', 'bus', 'rail'].map(iconOf);
  check('jede Verkehrsart hat ihr eigenes Sinnbild', icons.every(Boolean) && new Set(icons).size === 3);
  const small = L._test.makeVehiclePill('S6', 'rail', false, true, false), big = L._test.makeVehiclePill('S6', 'rail', false, false, false);
  const foc = L._test.makeVehiclePill('S6', 'rail', false, false, true), opP = L._test.makeVehiclePill('S6', 'rail', true, false, false);
  console.log(`  Bildgrößen S6: kompakt ${small.width}x${small.height}, normal ${big.width}x${big.height}, Fokus ${foc.width}x${foc.height}`);
  check('kompakte Pille ist kleiner als die normale, Fokus größer (Ring)',
    small.width < big.width && small.height < big.height && foc.width > big.width && foc.height > big.height);
  check('Betreiber-Pille trägt den grünen GPS-Punkt, die offene nicht',
    opP.ops.some(o => o.fillStyle === '#78dca0') && !big.ops.some(o => o.fillStyle === '#78dca0'));

  console.log('\n=== Zoom-14-Umschaltung über pillimg ===');
  {
    mapZoom = 13; L.render(true);
    const lo = gl.features(C.VEHICLE_SOURCE);
    mapZoom = 15; L.render(true);
    const hi = gl.features(C.VEHICLE_SOURCE);
    mapZoom = 14;
    console.log(`  z13: ${lo.filter(f => /^pills-/.test(f.properties.pillimg)).length}/${lo.length} kompakt | z15: ${hi.filter(f => /^pill-/.test(f.properties.pillimg)).length}/${hi.length} normal`);
    check('unter z14 tragen alle Features das kompakte Bild', lo.length > 0 && lo.every(f => f.properties.pillimg === 'pills-' + f.properties.label));
    check('ab z14 wieder das normale Bild', hi.length > 0 && hi.every(f => f.properties.pillimg === 'pill-' + f.properties.label));
  }

  console.log('\n=== Tipp auf eine Pille öffnet genau dieses Fahrzeug ===');
  {
    L.render(true);
    const f = gl.features(C.VEHICLE_SOURCE)[0];
    const pt = map.project(f.geometry.coordinates);
    const hits = map.queryRenderedFeatures([pt.x, pt.y], { layers: [C.VEHICLE_PILLS] });
    check('queryRenderedFeatures auf der Pillenebene trifft die Pille', hits.some(h => h.properties.key === f.properties.key),
      `${hits.length} Treffer`);
    hideCalls = 0;
    sandbox.matchMedia = () => ({ matches: true });             // Telefon-Layout: Panel geht weg
    mapHandlers.click({ point: { x: pt.x, y: pt.y } });         // echter Klickweg der Karte
    const inf = L.info();
    const focusNow = gl.features(C.VEHICLE_SOURCE);
    L.render(true);
    const after = gl.features(C.VEHICLE_SOURCE);
    console.log(`  getippt: Linie ${f.properties.label} (${f.properties.key}) | Karte ${inf.popupKind} | danach ${after.length} Feature(s)`);
    check('der Tipp öffnet die Fahrzeugkarte und schickt das Panel weg', inf.popupOpen && inf.popupKind === 'vehicle' && hideCalls === 1);
    check('die Karte zeigt das angetippte Fahrzeug (isoliert, Fokusbild)',
      after.length === 1 && after[0].properties.key === f.properties.key && after[0].properties.pillimg === 'pillf-' + f.properties.label);
    mapZoom = 13; L.render(true);
    check('der Fokus behält unter z14 die volle Größe', gl.features(C.VEHICLE_SOURCE)[0].properties.pillimg === 'pillf-' + f.properties.label);
    mapZoom = 14;
    await wait(1500);
    // Der Liniename kommt aus der API und steht escaped in der Karte (hier oft der XSS-Datensatz von oben).
    const escL = String(f.properties.label).replace(/[&<>"']/g,
      c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    check('die Karte nennt die angetippte Linie (escaped)', el('popup').innerHTML.includes(escL) &&
      (escL === String(f.properties.label) || !el('popup').innerHTML.includes(String(f.properties.label))), escL);
    void focusNow;
    L.closePopup(); L._test.resetFollow();
  }

  console.log('\n=== Haltestellen: Kreis mit H/S, Sprachwechsel ohne Neuladen, Linienlänge ===');
  const mPerLon3 = 111320 * Math.cos(49.87 * Math.PI / 180), n3 = Date.now();
  L._test.setVehicles([{ tripId: 'B1', mode: 'tram', running: true, lineName: '3', headsign: 'X',
    dest: 'Darmstadt X', fromName: 'Y', dep: n3 - 60000, arr: n3 + 600000, delayMin: 0,
    realTime: true, routeColor: '', path: [[8.6600, 49.8700], [8.6700, 49.8700]],
    cd: [0, 0.01 * mPerLon3], total: 0.01 * mPerLon3, lineIdx: 0 }]);
  if (mapHandlers.moveend) mapHandlers.moveend();
  L.render(true);
  const stopTexts = () => gl.features(C.STOP_SOURCE).map(f => f.properties.mark);
  check('Haltestellen sind Kreise mit einem Buchstaben', stopTexts().length > 0 && map.getLayer(C.STOP_CIRCLES).type === 'circle');
  sandbox.I18N.set('en');
  L.setLang();
  check('englisch: „H" im Kreis (Haltestelle, nicht „S" für S-Bahn)', stopTexts().length > 0 && stopTexts().every(t => t === 'H'));
  sandbox.I18N.set('de');
  L.setLang();                                            // Sprachwechsel im laufenden Betrieb
  check('deutsch: „H" im Kreis — ohne Neuladen', stopTexts().length > 0 && stopTexts().every(t => t === 'H'));
  sandbox.I18N.set('en');
  L.setLang();
  check('zurück auf englisch: wieder „H"', stopTexts().length > 0 && stopTexts().every(t => t === 'H'));
  check('Linienlänge = alle Halte der Fahrt (auch die schon durchfahrenen)',
    JSON.stringify(L._test.tripChain({ from: { lat: 1, lon: 1 }, intermediateStops: [{ lat: 2, lon: 2 }, { lat: 3, lon: 3 }], to: { lat: 4, lon: 4 } })) ===
    JSON.stringify([[1, 1], [2, 2], [3, 3], [4, 4]]));
  check('ohne Koordinaten oder ohne Fahrt entsteht keine Linie',
    L._test.tripChain({ from: { name: 'x' }, to: { name: 'y' } }) === null &&
    L._test.tripChain({ error: 'noLegs' }) === null && L._test.tripChain({ operator: true }) === null);
  L.setOn(true);
  await L.refresh();
  await wait(600);
  L.render(true);
  const chainV = L._test.markers()[0].v;
  await L.openPopup(chainV);                               // echte Fahrt -> Halte mit Koordinaten
  await wait(400);
  const chain = L._test.chain();
  if (!chain.length) console.log(`  (kein Linienverlauf; Karte: ${(el('popup').innerHTML || '').replace(/<[^>]+>/g, ' ').slice(0, 120)})`);
  check('Klick auf eine Marke zeichnet die Linie in ihrer Länge', chain.length === 1 && chain[0].length >= 2,
    chain.length ? `${chain[0].length} Stützpunkte` : 'keine Linie');
  L.render(true);
  check('Linie liegt als eigene Ebene in der Linienfarbe',
    !!cap.layers.find(l => l.id === 'live-line-chain') &&
    typeof cap.layers.find(l => l.id === 'live-line-chain').getColor === 'function' &&
    cap.layers.find(l => l.id === 'live-line-chain').getColor().length === 4);
  L.closePopup();
  check('nach dem Schließen ist die Linie wieder weg',
    (L.render(true), !cap.layers.some(l => l.id === 'live-line-chain')));

  console.log('\n=== Haltestellenpunkte am Knotenpunkt ===');
  const hbfRaw = [];
  for (let i = 0; i < 15; i++) hbfRaw.push({ name: 'Darmstadt Hauptbahnhof', lat: 49.8725 + i * 0.00012, lon: 8.6296 + i * 0.00012, stopId: `de-DELFI_de:06411:4734:${i}:${i}` });
  hbfRaw.push({ name: 'Darmstadt Hauptbahnhof', lat: 49.8725, lon: 8.6296, stopId: 'de-DELFI_de:06411:4734' });  // Halt der Station
  hbfRaw.push({ name: 'Hauptbahnhof', lat: 49.44, lon: 8.44, stopId: 'de-DELFI_de:06422:9999' });                  // anderer Ort
  const dd = L._test.dedupeStops(hbfRaw);
  console.log(`  roh ${hbfRaw.length} -> Karte ${dd.length}`);
  check('Knotenpunkt: ein Punkt je Halt statt ein Punkt je Steig', dd.length === 2, `${dd.length}`);
  const hbfDot = dd.find(d => d.name === 'Darmstadt Hauptbahnhof');
  check('der Stationshalt gewinnt (ganzes Abfahrtsbrett)', hbfDot && hbfDot.stopId === 'de-DELFI_de:06411:4734');
  check('gleichnamiger Halt in einem anderen Ort bleibt erhalten', dd.some(d => d.name === 'Hauptbahnhof'));

  console.log('\n=== Halt von außerhalb der Ansicht (Suche/Favorit) ===');
  if (mapHandlers.moveend) mapHandlers.moveend();
  const geoBefore = net.calls.filter(u => u.includes('/api/v1/geocode')).length;
  const stBefore = net.calls.filter(u => u.includes('/api/v1/stoptimes')).length;
  await sandbox.DarmstadtLive.openStation({ name: 'Langen (Hessen) Bahnhof', lat: 49.9931, lon: 8.6587 }, true);
  await wait(3000);
  check('Halt außerhalb des Ausschnitts wird per Namen nachgeschlagen',
    net.calls.filter(u => u.includes('/api/v1/geocode')).length > geoBefore);
  check('… und die Abfahrten kommen trotzdem',
    net.calls.filter(u => u.includes('/api/v1/stoptimes')).length > stBefore,
    `${net.calls.filter(u => u.includes('/api/v1/stoptimes')).length - stBefore} Abrufe`);

  console.log('\n=== EN/DE-Abdeckung ===');
  require('./test_i18n').run(check);

  console.log('\n=== Statische Prüfungen: CSS, Kontrast, Icons ===');
  // ---------- Hybridbetrieb: EINE QUELLE JE LINIE (synthetische Daten, kein Netz) ----------
  const NOW = Date.now();
  const openVeh = (mode, line, lon, lat) => ({ tripId: 'open:' + line + lon, source: 'open',
    mode, lineName: line, lon, lat, dep: NOW, arr: NOW + 600000 });
  const posOf = v => [v.lon, v.lat];
  const opVeh = (line, lon, lat) => X.opModel({ mode: 'bus', line, lat, lon, at: NOW,
    vehicleId: 'v' + line, bearing: 90, dest: 'Reinheim' });
  const HB = [8.6512, 49.8728];              // Darmstadt
  const OFFENBACH = [8.76, 50.10];           // ~35 km weg, dieselbe Linie 4

  // Seit 2026-10-15 ist die Betreiberfassung der STANDARD der Hauptseite; die schlanke Fassung hängt am
  // ausdrücklichen ?hybrid=0 (die Opt-out-Seite prüft die Verhaltenssuite).
  // activateHybridCopy() wird hier NICHT aufgerufen: diese Sandbox hat kein documentElement, und der
  // Aufruf würde genau daran scheitern. Stattdessen der Nachweis am Quelltext plus der Schalter.
  check('the main page runs the operator view by default',
    X.HYBRID_ON === true && L.HYBRID_ON === true && typeof X.activateHybridCopy === 'function' &&
    /isOp\(v\)|source === 'operator'/.test(require('fs').readFileSync(
      require('path').join(__dirname, '..', 'docs', 'live.js'), 'utf8')));

  // Echte Sperre statt Tautologie: ein Spion-Modul darf bei ausgeschaltetem Hybridbetrieb weder
  // gefragt noch gestartet werden, und im ganzen Lauf geht kein Abruf an den Betreiber.
  {
    let spy = 0;
    const prevMod = sandbox.window.DarmstadtOperator;
    sandbox.window.DarmstadtOperator = { start() { spy++; }, stop() { spy++; }, tick() { spy++; },
      health() { spy++; return { on: true, lastOk: NOW, lastErr: null, startedAt: NOW, calls: 1, stale: false }; },
      vehicles() { spy++; return [{ mode: 'bus', line: '4', lat: HB[1], lon: HB[0], at: NOW, vehicleId: 's' }]; } };
    X.reselect();
    const leaked = X.drawn().some(v => v.source === 'operator');
    sandbox.window.DarmstadtOperator = prevMod;
    X.reselect();
    check('the default operator view consults the operator module',
      spy > 0 && (leaked || !net.calls.length || net.calls.some(u => /ivanto/.test(String(u)))),
      'spy calls ' + spy + ', operator vehicles drawn: ' + leaked);
    check('the opt-out switch is wired in both entry points',
      /hybrid=0/.test(require('fs').readFileSync(require('path').join(__dirname, '..', 'docs', 'live.js'), 'utf8')) &&
      /hybrid=0/.test(require('fs').readFileSync(require('path').join(__dirname, '..', 'docs', 'index.html'), 'utf8')));
  }

  check('SEV alias: operator BUS 4 belongs to open BUS 4E (and 8 to 8E)',
    X.opKey('bus', '4') === X.lineKey('bus', '4E') && X.opKey('bus', '8') === X.lineKey('bus', '8E') &&
    X.OP_ALIAS['bus|4'] === 'bus|4e');

  const r1 = X.selectSources([openVeh('bus', '4E', ...HB)], [opVeh('4', ...HB)],
    { now: NOW, posOf, health: { lastOk: NOW, lastErr: null, startedAt: NOW - 1000 } });
  check('one source per line: the derived dot of a covered line is dropped, one dot remains',
    r1.list.length === 1 && r1.list[0].source === 'operator' && r1.counts.suppressed === 1 &&
    r1.counts.operator === 1 && r1.fallback === false);

  const r2 = X.selectSources([openVeh('bus', '4E', ...OFFENBACH)], [opVeh('4', ...HB)],
    { now: NOW, posOf, health: { lastOk: NOW, lastErr: null, startedAt: NOW - 1000 } });
  check('the scope gate leaves the same line 35 km away alone (Offenbach keeps its dots)',
    r2.list.length === 2 && r2.counts.suppressed === 0 &&
    r2.list.filter(v => v.source === 'open').length === 1);

  const holdStart = { now: NOW - 300000, posOf, health: { lastOk: NOW - 300000, lastErr: null, startedAt: NOW - 600000 } };
  const r3a = X.selectSources([openVeh('bus', '4E', ...HB)], [opVeh('4', ...HB)], holdStart);
  const r3b = X.selectSources([openVeh('bus', '4E', ...HB)], [],                    // ein Abruf ohne die Linie
    { now: NOW, posOf, health: { lastOk: NOW, lastErr: null, startedAt: NOW - 600000 }, seen: r3a.seen });
  check('coverage holds over a poll the operator misses (line stays covered)',
    r3b.counts.suppressed === 1 && r3b.counts.covered === 1);
  const r3c = X.selectSources([openVeh('bus', '4E', ...HB)], [],
    { now: NOW + X.OP_HOLD_MS + 1000, posOf, health: { lastOk: NOW, lastErr: null, startedAt: NOW },
      seen: r3b.seen });
  check('coverage expires after the hold time', r3c.counts.suppressed === 0 && r3c.counts.covered === 0);

  const r4 = X.selectSources([openVeh('bus', '4E', ...HB)], [opVeh('4', ...HB)],
    { now: NOW, posOf, health: { lastOk: NOW - X.OP_STALE_MS - 1, lastErr: null, startedAt: NOW - 600000 } });
  check('a stale operator feed falls back globally (everything from the open feed, flag set)',
    r4.fallback === true && r4.list.length === 1 && r4.list[0].source === 'open' &&
    r4.counts.operator === 0 && r4.counts.suppressed === 0);

  const r5 = X.selectSources([openVeh('bus', '4E', ...HB)], [opVeh('4', ...HB)], { now: NOW, posOf });
  check('without the operator module nothing changes (no banner, nothing suppressed)',
    r5.fallback === false && r5.list.length === 1 && r5.counts.operator === 0);

  const m = X.opModel({ mode: 'bus', line: '4', lat: 49.87, lon: 8.65, at: NOW, vehicleId: 'vx' });
  // ---------- GPS-Punkte: Abspielen des gefahrenen Wegs (encodedPath) wie in der Betreiber-App ----------
  // Früher: Gerade zwischen zwei Meldungen -> an einer Ecke quer durch die Häuser (Linie DG). Jetzt:
  // Sekundenschritte entlang des dekodierten Pfads, Anteil = Schritt / 20 s, am Ende genau die Meldung.
  const near = (p, lon, lat, eps) => !!p && Math.abs(p[0] - lon) < (eps || 1e-9) && Math.abs(p[1] - lat) < (eps || 1e-9);
  const encP = pts => {                     // Google-Polyline-Kodierung (lat, lon), Genauigkeit 1e5
    let out = '', pl = 0, pn = 0;
    const e = v => { v = v < 0 ? ~(v << 1) : v << 1; let r = ''; while (v >= 0x20) { r += String.fromCharCode((0x20 | (v & 0x1f)) + 63); v >>= 5; } return r + String.fromCharCode(v + 63); };
    for (const [la, lo] of pts) { const x = Math.round(la * 1e5), y = Math.round(lo * 1e5); out += e(x - pl) + e(y - pn); pl = x; pn = y; }
    return out;
  };
  const mXY = (q, ref) => [(q[0] - ref[0]) * 111320 * Math.cos(ref[1] * Math.PI / 180), (q[1] - ref[1]) * 110540];
  // Abstand Punkt -> Strecke in Metern (lokal eben) und Bogenlänge bis zum Fußpunkt.
  const segDist = (p, a, b) => {
    const P = mXY(p, a), B = mXY(b, a), L2 = B[0] * B[0] + B[1] * B[1];
    const u = L2 > 0 ? Math.max(0, Math.min(1, (P[0] * B[0] + P[1] * B[1]) / L2)) : 0;
    return { d: Math.hypot(P[0] - u * B[0], P[1] - u * B[1]), along: u * Math.sqrt(L2) };
  };
  const onPath = (p, pts) => {              // kleinster Abstand zum Pfad + Bogenlänge dort
    let best = { d: Infinity, arc: NaN }, acc = 0;
    for (let i = 1; i < pts.length; i++) {
      const r = segDist(p, pts[i - 1], pts[i]);
      if (r.d < best.d - 1e-6) best = { d: r.d, arc: acc + r.along };
      const B = mXY(pts[i], pts[i - 1]); acc += Math.hypot(B[0], B[1]);
    }
    return best;
  };
  // Pfad mit 90°-Ecke: erst ~143 m nach Osten, dann ~221 m nach Norden; die Meldung = Pfadende.
  const CORNER = [[49.870, 8.650], [49.870, 8.651], [49.870, 8.652], [49.871, 8.652], [49.872, 8.652]];
  const CPTS = CORNER.map(([la, lo]) => [lo, la]);                         // [lon, lat]
  const CEND = CPTS[CPTS.length - 1], CSTART = CPTS[0];
  const S0 = Date.parse('2026-10-15T08:00:00Z');                           // Empfang der Meldung
  const cv = X.opModel({ mode: 'bus', line: 'DG', lat: CEND[1], lon: CEND[0], at: S0 - 2000, seenAt: S0,
    vehicleId: 'dg1', bearing: 0, dest: 'Darmstadt Mathildenplatz', encodedPath: encP(CORNER) });
  const decoded = X.decodePolyline(cv.encodedPath, 1e5);
  check('fixture: the corner path decodes to its five points (lon, lat) via the shared decoder',
    decoded.length === 5 && decoded.every((q, i) => near(q, CPTS[i][0], CPTS[i][1], 1e-9)));
  const samples = [];
  for (let ms = 0; ms <= 30000; ms += 250) samples.push({ ms, p: X.opPosAt(cv, S0 + ms) });
  const geo = samples.map(x => Object.assign({ ms: x.ms }, onPath(x.p, CPTS), { chord: segDist(x.p, CSTART, CEND).d }));
  check('GPS pill: every drawn position lies ON the travelled path (within 5 cm of one of its segments)',
    geo.every(g => g.d < 0.05), 'max off-path ' + Math.max(...geo.map(g => g.d)).toFixed(3) + ' m');
  // Der Kern des Fehlerberichts: nach der Ecke liegt der Punkt NICHT auf der Geraden Start–Ende.
  const past = geo.filter(g => g.ms >= 8000 && g.ms < 18000);   // Bogenlänge ~40–90 % -> hinter der Ecke
  check('GPS pill follows the 90° corner instead of cutting it (far from the straight start–end line)',
    past.length > 0 && past.every(g => g.chord > 25), 'min chord dist ' + Math.min(...past.map(g => g.chord)).toFixed(1) + ' m');
  check('GPS pill actually moves along the path (start of the path first, not parked on the report)',
    near(samples[0].p, CSTART[0], CSTART[1], 1e-9) && !near(X.opPosAt(cv, S0 + 10000), CEND[0], CEND[1], 1e-6));
  const arcs = geo.map(g => g.arc), total = onPath(CEND, CPTS).arc;
  check('arc length along the path never decreases over time and never exceeds the path',
    arcs.every((x, i) => i === 0 || x >= arcs[i - 1] - 1e-6) && arcs.every(x => x <= total + 1e-6) &&
    arcs[arcs.length - 1] > arcs[0]);
  // Die App misst mit Haversine (Erdradius 6371 km); hier unabhängig nachgerechnet.
  const hav = (a, b) => { const r = Math.PI / 180, x = Math.sin((b[1] - a[1]) * r / 2) ** 2 +
    Math.cos(a[1] * r) * Math.cos(b[1] * r) * Math.sin((b[0] - a[0]) * r / 2) ** 2; return 2 * 6371000 * Math.asin(Math.sqrt(x)); };
  const havArc = q => { let acc = 0, best = null;
    for (let i = 1; i < CPTS.length; i++) {
      if (segDist(q, CPTS[i - 1], CPTS[i]).d < 0.05 && best === null) best = acc + hav(CPTS[i - 1], q);
      acc += hav(CPTS[i - 1], CPTS[i]);
    }
    return { arc: best, total: acc }; };
  check('replay time maps linearly onto arc length like the reference (step/20 s of the haversine length)',
    [0, 2000, 7000, 13000, 19000].every(ms => { const h = havArc(X.opPosAt(cv, S0 + ms));
      return h.arc !== null && Math.abs(h.arc - h.total * ms / 20000) < 0.05; }));
  check('discrete 1 s steps like the reference (setInterval 1e3): same position within one second',
    near(X.opPosAt(cv, S0 + 5000), ...X.opPosAt(cv, S0 + 5999)) && !near(X.opPosAt(cv, S0 + 5999), ...X.opPosAt(cv, S0 + 6000)));
  check('replay ends exactly on the reported position and stays there (never beyond it)',
    [20000, 20500, 25000, 60000, 119000].every(ms => near(X.opPosAt(cv, S0 + ms), CEND[0], CEND[1], 1e-12)) &&
    near(X.opPosAt(cv, S0 + 19000), ...X.opPosAt(cv, S0 + 19999)) && !near(X.opPosAt(cv, S0 + 19999), CEND[0], CEND[1], 1e-7));

  // Rückfall: alles Unsichere zeigt genau die gemeldete Position (still), nie eine Schätzung.
  const fb = o => X.opModel(Object.assign({ mode: 'bus', line: 'DG', lat: CEND[1], lon: CEND[0], at: S0 - 2000,
    seenAt: S0, vehicleId: 'fb', dest: 'X', encodedPath: encP(CORNER) }, o));
  const MID = S0 + 10000;
  const isStatic = (v, t) => near(X.opPosAt(v, t), CEND[0], CEND[1], 1e-12);
  const farCorner = CORNER.map(([la, lo]) => [la - 0.02, lo]).concat([CORNER[CORNER.length - 1]]);  // >2 km
  const cases = {
    'no path': fb({ encodedPath: '' }), 'path missing': fb({ encodedPath: undefined }),
    'malformed (bad characters)': fb({ encodedPath: '!!*&%$' }), 'malformed (truncated)': fb({ encodedPath: encP(CORNER).slice(0, -3) }),
    'single point': fb({ encodedPath: encP([CORNER[4]]) }), 'zero length': fb({ encodedPath: encP([CORNER[4], CORNER[4]]) }),
    'path not ending at the report': fb({ encodedPath: encP(CORNER.slice(0, 3)) }), 'implausibly long path': fb({ encodedPath: encP(farCorner) }),
    'stale report': fb({ at: S0 - 60000 }), 'clock skew (report from the future)': fb({ at: S0 + 60000 }),
    'no reception time': fb({ seenAt: undefined }), 'NaN reception time': fb({ seenAt: NaN }),
  };
  const bad = Object.keys(cases).filter(k => !isStatic(cases[k], MID));
  check('static fallback: no / malformed / single-point / stale / skewed paths show exactly the report', bad.length === 0, bad.join(', '));
  check('static fallback: NaN clock or a clock before the reception shows exactly the report',
    isStatic(cv, NaN) && isStatic(cv, S0 - 5000) && isStatic(cv, undefined));
  check('GPS pill with a broken position is not drawn at all (no NaN)',
    X.opPosAt(fb({ lon: NaN }), MID) === null && X.opPosAt(null, MID) === null);

  // operator.js selbst (eigener Kontext, kein Netz): echte Abruffolge -> Pfad + Empfang -> Punkt.
  {
    const oc = { Date, Number, String, Array, Map, isFinite, Math, setTimeout, clearTimeout, setInterval, clearInterval };
    oc.window = oc; vm.createContext(oc);
    vm.runInContext(fs.readFileSync(path.join(DOCS, 'operator.js'), 'utf8'), oc);
    const P = oc.DarmstadtOperator._test.parse;
    const T0 = Date.parse('2026-10-15T09:00:00Z');
    const raw = (lat, lon, at, ep) => ({ vehicles: [{ vehicleId: 7, category: 5, status: 1, line: 'DG', direction: 'Mathildenplatz',
      latitude: lat, longitude: lon, date: new Date(at).toISOString(), offline: false, encodedPath: ep }] });
    // Zwei Meldungen an beiden Enden der Ecke — genau der Fall, den die alte Gerade quer abkürzte.
    const l1 = P(raw(CORNER[0][0], CORNER[0][1], T0, encP([CORNER[0]])), [], T0 + 2000);
    const l2 = P(raw(CEND[1], CEND[0], T0 + 20000, encP(CORNER)), l1, T0 + 22000);
    const l3 = P(raw(CEND[1], CEND[0], T0 + 20000, encP(CORNER)), l2, T0 + 32000);   // derselbe Stand 10 s später
    const v1 = X.opModel(l1[0]), v2 = X.opModel(l2[0]), v3 = X.opModel(l3[0]);
    check('operator.js keeps the raw encodedPath and the reception time, no straight-line glide fields',
      l2[0].encodedPath === encP(CORNER) && l2[0].seenAt === T0 + 22000 && !('prevLat' in l2[0]) && !('prevAt' in l2[0]) &&
      v2.encodedPath === encP(CORNER) && v2.seenAt === T0 + 22000);
    check('operator.js: a single-point path stays exactly on the report',
      near(X.opPosAt(v1, T0 + 12000), CORNER[0][1], CORNER[0][0]));
    const walk = [];
    for (let ms = 0; ms <= 22000; ms += 1000) walk.push(X.opPosAt(v2, T0 + 22000 + ms));
    check('operator.js -> live.js: two reports around a corner are walked along the path, never along the chord',
      walk.every(q => onPath(q, CPTS).d < 0.05) && walk.filter(q => segDist(q, CSTART, CEND).d > 25).length >= 6 &&
      near(walk[walk.length - 1], CEND[0], CEND[1], 1e-12));
    check('operator.js: an unchanged report keeps its reception time (no restart on the next 10 s poll)',
      l3[0].seenAt === T0 + 22000 && near(X.opPosAt(v3, T0 + 32000), ...X.opPosAt(v2, T0 + 32000)));
    const l4 = P(raw(CEND[1], CEND[0], T0 + 40000, encP([CORNER[4], CORNER[4]])), l3, T0 + 42000);
    check('operator.js: a new report restarts the clock at its reception',
      l4[0].seenAt === T0 + 42000 && near(X.opPosAt(X.opModel(l4[0]), T0 + 50000), CEND[0], CEND[1]));
    check('operator.js: report age is judged against the reception time it is given',
      P(raw(49.87, 8.65, T0), [], T0 + oc.DarmstadtOperator.MAX_AGE_MS + 1).length === 0 &&
      P(raw(49.87, 8.65, T0), [], T0 + 1000).length === 1 && P(raw(49.87, 8.65, T0), 12345, T0 + 1000).length === 1 &&
      P(raw(49.87, 8.65, T0), [], T0 + 1000)[0].encodedPath === '');
  }

  // Prognose-Punkte unberührt: ohne Betreiberstrom (Hybrid aus = kein Modul, Strom geschlossen) kommt
  // ihre Position weiter aus der Interpolation entlang der Abschnittsgeometrie — auch wenn ein
  // Datensatz zufällig Felder wie encodedPath/seenAt trüge.
  {
    const HOP = [[49.872, 8.650], [49.873, 8.655], [49.874, 8.660]];
    const nowP = Date.now();
    const recP = { mode: 'TRAM', realTime: true, polyline: encP(HOP),
      departure: new Date(nowP - 30000).toISOString(), arrival: new Date(nowP + 60000).toISOString(),
      scheduledDeparture: new Date(nowP - 90000).toISOString(), from: { name: 'Darmstadt Schloss', stopId: 's1' },
      to: { name: 'Darmstadt Luisenplatz' }, trips: [{ tripId: 'prog-1', routeShortName: '4' }] };
    const pv = X.buildVehicles([recP])[0];
    if (pv) { pv.encodedPath = encP(CORNER); pv.seenAt = nowP; }        // Köder: darf nichts bewirken
    X.setVehicles(pv ? [pv] : []);
    const hp = HOP.map(([la, lo]) => [lo, la]);
    const cdE = [0];
    for (let i = 1; i < hp.length; i++) {
      const kx = 111320 * Math.cos((hp[i - 1][1] + hp[i][1]) / 2 * Math.PI / 180);
      cdE.push(cdE[i - 1] + Math.hypot((hp[i][0] - hp[i - 1][0]) * kx, (hp[i][1] - hp[i - 1][1]) * 110540));
    }
    const expectAt = t => {                 // unabhängige Rechnung: Anteil der Fahrzeit -> Bogenlänge
      const u = Math.min(1, Math.max(0, (t - pv.dep) / (pv.arr - pv.dep))), d = u * cdE[cdE.length - 1];
      let j = 0; while (j < cdE.length - 2 && cdE[j + 1] < d) j++;
      const f = (d - cdE[j]) / (cdE[j + 1] - cdE[j]);
      return [hp[j][0] + f * (hp[j + 1][0] - hp[j][0]), hp[j][1] + f * (hp[j + 1][1] - hp[j][1])];
    };
    const ts = [nowP, nowP + 333, nowP + 20000, nowP + 45000];
    const got = ts.map(t => { const r = X.vehiclesAt(t).find(c => c.v.tripId === pv.tripId); return r && r.pos; });
    check('prognosis pills (operator feed closed) still interpolate smoothly along their hop geometry',
      !!pv && pv.source === 'open' && X.drawn().every(v => v.source !== 'operator') &&
      got.every((q, i) => near(q, ...expectAt(ts[i]), 1e-9)) && !near(got[0], ...got[1], 1e-9),
      got.map(q => q && q.map(x => x.toFixed(6)).join(',')).join(' | '));
    X.setVehicles([]);
  }

  check('an operator dot carries its provenance and never claims a delay',
    m.source === 'operator' && m.delayMin === null && /^op:/.test(m.tripId) &&
    typeof m.key === 'string');
  check('the hybrid wording exists in EN and DE (and differs from the published wording)',
    (() => { const s = fs.readFileSync(path.join(DOCS, 'i18n.js'), 'utf8');
      return ['subtitle', 'modeLive', 'attributionPosition', 'welcomeBody']
        .every(k => (s.match(new RegExp(k + ': ', 'g')) || []).length === 2 &&
                    (s.match(new RegExp(k + 'Operator: ', 'g')) || []).length === 2); })());

  // ---------- GPS-Pille: Linie und Halte aus dem offenen Strom (nur Namen) ----------
  const opLine = X.opModel({ mode: 'bus', line: '4', lat: 49.8728, lon: 8.6512, at: NOW, vehicleId: 'opv1',
    bearing: 90, dest: 'Reinheim (Odw.) Bahnhof' });
  check('a GPS pill maps onto the SEV line in the open feed (operator BUS 4 -> 4E)',
    X.opKey(opLine.mode, opLine.lineName) === X.lineKey('bus', '4E'));

  const legStub = {
    from: { name: 'Darmstadt Luisenplatz', lat: 49.8728, lon: 8.6512 },
    to: { name: 'Reinheim Bahnhof', lat: 49.8262, lon: 8.8359 },
    intermediateStops: [
      { name: 'Darmstadt Schloss', lat: 49.8745, lon: 8.6567, departure: new Date(NOW + 120000).toISOString() },
      { name: 'Darmstadt Böllenfalltor', lat: 49.8555, lon: 8.6809, departure: new Date(NOW + 300000).toISOString() }],
    legGeometry: null,
  };
  const ahead = X.legStopsAhead(legStub, opLine, 25);
  check('stations for a GPS pill run from its own position onward, names only and no times',
    ahead.length === 4 && ahead[0].full === 'Darmstadt Luisenplatz' &&
    ahead[3].full === 'Reinheim Bahnhof' &&
    ahead.every(s => s.name && s.full && !('time' in s) && !('inMin' in s) && !('delay' in s)));

  const opCard = X.opShell(opLine, { operator: true, loading: false, stops: ahead });
  check('the operator card lists the stations and names their source, without clock or delay columns',
    ahead.every(s => opCard.includes(s.name)) &&
    opCard.includes('st-name') && !opCard.includes('st-clock') && !opCard.includes('st-dly') &&
    /open timetable feed/i.test(opCard));
  check('without a resolvable line the operator card still says so honestly (no empty box)',
    /no stop list/i.test(X.opShell(opLine, { operator: true, loading: false })));

  // Über die Alias-Schlüssel die richtige Fahrt wählen: die Köderlinie 671 darf nicht genommen werden.
  const decoy = { mode: 'BUS', realTime: true,
    from: { name: 'Darmstadt Nord', lat: 49.8900, lon: 8.6600 },
    trips: [{ tripId: '__decoy__', routeShortName: '671', headsign: 'Reinheim (Odw.) Bahnhof' }] };
  const wanted = { mode: 'BUS', realTime: true,
    from: { name: 'Darmstadt Luisenplatz', lat: 49.8728, lon: 8.6512 },
    trips: [{ tripId: '__optrip1__', routeShortName: '4E', headsign: 'Reinheim (Odw.) Bahnhof' }] };
  net.mapTrips = [decoy, wanted];
  L.openPopup(opLine);
  for (let i = 0; i < 60 && !(X.chain() && X.chain().length); i++) await wait(50);
  const opHtml = el('popup').innerHTML;
  const ch = X.chain();
  check('tapping a GPS pill draws its route like the prognosis pills do',
    ch.length === 1 && ch[0].length >= 3 && !net.calls.some(u => u.includes('__decoy__')));
  check('and its card lists the stations with no clock or delay columns at all',
    /Böllenfalltor/.test(opHtml) &&
    !opHtml.includes('st-clock') && !opHtml.includes('st-dly'));

  net.mapTrips = [];
  const opLine2 = X.opModel({ mode: 'bus', line: '4', lat: 49.8728, lon: 8.6512, at: NOW, vehicleId: 'opv2',
    bearing: 90, dest: 'Reinheim (Odw.) Bahnhof' });
  L.openPopup(opLine2);
  for (let i = 0; i < 60 && !/no stop list/i.test(el('popup').innerHTML); i++) await wait(50);
  check('an unresolvable line leaves no route on the map and keeps the honest card',
    X.chain().length === 0 && /no stop list/i.test(el('popup').innerHTML));

  require('./test_static').run(check);

  console.log(`\nRESULT: ${fails === 0 ? 'PASS' : 'FAIL (' + fails + ')'}`);
  process.exit(fails === 0 ? 0 : 1);
})();
