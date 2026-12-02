import { UsbTmc, TimeoutError } from './usbtmc.js';
import { Arduino, MOTION } from './arduino.js';
import { SimSpcm, SimFirmware } from './sim.js';
import { Plot, NBINS, MID_BIN, MM_PER_BIN, binToMm } from './plot.js';
import { findCenter } from './calibrate.js';

const params = new URLSearchParams(location.search);
const DEMO = params.has('demo');
const SPCM = DEMO ? SimSpcm : UsbTmc;
const ARDUINO = DEMO
  ? {
      request: () => Arduino.withTransport(new SimFirmware({ version: params.get('demo') === 'v21' ? '2.1' : '2.2' })),
      fromGranted: async () => null,
    }
  : Arduino;

// Firmware v2.1 gives no position reports. While it homes it throws away every
// character except 'x', so a command sent then is lost; homing takes about 15 s.
// With v2.2 the controls unlock as soon as the sketch reports it is idle.
const HOMING_MS_V21 = 16000;
const MOTION_TIMEOUT_MS = 45000;
const MIN_WAIT = 80;
const STORE = 'dubbelspleet-plots-v1';

const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fmtMm = (mm) => {
  const r = Math.round(mm * 100) / 100; // no "−0,00"
  return `${r === 0 ? '' : r > 0 ? '+' : '−'}${Math.abs(r).toFixed(2).replace('.', ',')} mm`;
};

const state = {
  spcm: null,
  arduino: null,
  idn: '',
  fw: null, // v2.2 info: {version, offset, maxLeft, maxRight, bins, homed}
  probing: false,
  motion: null, // MOTION.* from position reports (v2.2), null if unknown
  pos: null, // steps
  scanning: false,
  stopRequested: false,
  busyUntil: 0,
  laser: false,
  selected: 0,
  calib: null, // {center, newOffset, run}
  motionMessage: false, // the message describes a move in progress
};

const COLORS = ['--series-1', '--series-2', '--series-3', '--series-4', '--series-5'];
const plot = new Plot($('chart'), $('tooltip'));

function cssVar(name) {
  return getComputedStyle($('chart')).getPropertyValue(name).trim();
}

function emptyRun(i) {
  return { name: `Plot ${i + 1}`, data: new Array(NBINS).fill(null), visible: true, meta: '', offset: null };
}
let runs = COLORS.map((_, i) => emptyRun(i));
try {
  const saved = JSON.parse(localStorage.getItem(STORE));
  if (Array.isArray(saved) && saved.length === 5) runs = saved.map((r, i) => ({ ...emptyRun(i), ...r }));
} catch {}

function save() {
  localStorage.setItem(STORE, JSON.stringify(runs));
}

function syncPlot() {
  plot.series = runs.map((r, i) => ({ ...r, color: cssVar(COLORS[i]) }));
  plot.selected = state.selected;
  plot.draw();
}

// ---------- detector position ----------

/** Bin (fractional) of a motor position, using the centre the sketch reports. */
function posToBin(pos) {
  const f = state.fw;
  const stepsPerBin = (f.maxLeft + f.maxRight) / f.bins;
  return (pos - (f.offset - f.maxLeft)) / stepsPerBin;
}

function updateArrow(binDuringScan) {
  if (state.fw && state.pos != null) {
    const homing = state.motion === MOTION.HOMING || !state.fw.homed;
    const bin = posToBin(state.pos);
    // While homing the position is a guess until the limit switch is reached, so only
    // show that it is on its way there (left, outside the scan range).
    plot.detector = homing
      ? { bin: -Infinity, label: 'SPCM homet…', dim: true }
      : { bin, label: `SPCM ${fmtMm(binToMm(bin))}`, dim: false };
  } else if (binDuringScan != null) {
    // v2.1: no position reports, but during a scan the bin number says where it is.
    plot.detector = { bin: binDuringScan, label: `SPCM ${fmtMm(binToMm(binDuringScan))}`, dim: false };
  } else if (!state.arduino) {
    plot.detector = null;
  } else if (!state.scanning && !state.fw) {
    plot.detector = null;
  }
  plot.draw();
}

// ---------- UI rendering ----------

function setMessage(text, kind = 'info') {
  const el = $('message');
  el.textContent = text;
  el.dataset.kind = kind;
}

function renderStatus() {
  const a = state.arduino, s = state.spcm;
  let fw = '';
  if (a && state.fw) fw = ` · firmware ${state.fw.version}`;
  else if (a && !state.probing) fw = ' · firmware 2.1 of ouder';
  $('arduino-status').textContent = a ? `Arduino: ${a.label}${fw}` : 'Arduino: niet verbonden';
  $('arduino-status').dataset.ok = !!a;
  $('spcm-status').textContent = s ? `SPCM: ${state.idn}` : 'SPCM: niet verbonden';
  $('spcm-status').dataset.ok = !!s;
  $('connect-arduino').hidden = !!a;
  $('connect-spcm').hidden = !!s;
  renderControls();
  renderCalibration();
}

function isMoving() {
  if (Date.now() < state.busyUntil) return true;
  return state.motion != null && state.motion !== MOTION.IDLE;
}

function renderControls() {
  const idle = !state.scanning && !isMoving();
  $('start').textContent = state.scanning ? 'Stop meting' : 'Start meting';
  $('start').classList.toggle('stop', state.scanning);
  $('start').disabled = state.scanning ? false : !(idle && state.arduino && state.spcm);
  for (const id of ['home', 'left', 'mid', 'right', 'laser']) $(id).disabled = !(idle && state.arduino);
  $('laser').textContent = state.laser ? 'Laser uit' : 'Laser aan';
  $('laser').setAttribute('aria-pressed', state.laser);
  $('wait').disabled = state.scanning;
  for (const el of document.querySelectorAll('input[name=slot]')) el.disabled = state.scanning;
  const calibIdle = idle && state.arduino && state.fw;
  $('calib-find').disabled = state.scanning;
  $('calib-save').disabled = !calibIdle;
  $('offset-save').disabled = !calibIdle;
}

function renderLegend() {
  const ul = $('legend');
  ul.innerHTML = '';
  runs.forEach((r, i) => {
    const total = r.data.reduce((a, v) => a + (v ?? 0), 0);
    const n = r.data.filter((v) => v != null).length;
    const li = document.createElement('li');
    li.innerHTML = `
      <label class="slot"><input type="radio" name="slot" value="${i}" ${i === state.selected ? 'checked' : ''}
        aria-label="Volgende meting in ${r.name}"></label>
      <label class="vis"><input type="checkbox" ${r.visible ? 'checked' : ''} aria-label="${r.name} zichtbaar">
        <span class="swatch" style="background:var(${COLORS[i]})"></span>
        <span class="name">${r.name}</span></label>
      <span class="meta">${n ? `${total} fotonen · ${n} bins${r.meta ? ' · ' + r.meta : ''}` : 'leeg'}</span>`;
    li.querySelector('input[type=radio]').addEventListener('change', () => {
      state.selected = i; clearCalibration(); renderLegend(); syncPlot();
    });
    li.querySelector('input[type=checkbox]').addEventListener('change', (e) => {
      r.visible = e.target.checked; save(); syncPlot(); renderTable();
    });
    ul.appendChild(li);
  });
  renderControls();
}

function renderTable() {
  if ($('table-wrap').hidden) return;
  const vis = runs.filter((r) => r.visible);
  const head = `<tr><th>Bin</th><th>x [mm]</th>${vis.map((r) => `<th>${r.name}</th>`).join('')}</tr>`;
  let body = '';
  for (let b = 0; b < NBINS; b++) {
    body += `<tr><td>${b}</td><td>${binToMm(b).toFixed(2)}</td>${vis.map((r) => `<td>${r.data[b] ?? ''}</td>`).join('')}</tr>`;
  }
  $('table').innerHTML = `<thead>${head}</thead><tbody>${body}</tbody>`;
}

function renderCalibration() {
  const info = $('calib-info');
  if (!state.arduino) info.textContent = 'Verbind de Arduino om het midden te zien of op te slaan.';
  else if (state.probing) info.textContent = 'Firmware wordt herkend…';
  else if (!state.fw) info.textContent = 'Opslaan vraagt Arduino-firmware 2.2 (map arduino/ in de repository). Zoeken werkt wel.';
  else info.textContent = `Opgeslagen midden: ${state.fw.offset} stappen vanaf de eindschakelaar (${(state.fw.offset * 0.01).toFixed(2).replace('.', ',')} mm).`;
  if (state.fw && document.activeElement !== $('offset-input')) $('offset-input').value = state.fw.offset;
  const c = state.calib;
  $('calib-save').hidden = !c?.newOffset;
  if (c?.newOffset) $('calib-save').textContent = `Sla ${c.newOffset} op in de Arduino`;
}

function clearCalibration() {
  state.calib = null;
  plot.marker = null;
  $('calib-result').textContent = '';
  $('calib-result').dataset.kind = '';
  renderCalibration();
}

// ---------- connections ----------

function onPosition({ pos, motion, laser }) {
  const wasBusy = isMoving();
  state.pos = pos;
  state.motion = motion;
  // The sketch always homes after a reset, so any state other than homing means homed.
  if (state.fw) state.fw.homed = motion !== MOTION.HOMING;
  if (!state.scanning) state.laser = laser;
  if (motion === MOTION.IDLE) state.busyUntil = 0;
  updateArrow();
  // Only replace messages about the move itself, not e.g. the result of a scan.
  if (wasBusy && !isMoving() && !state.scanning && state.motionMessage) {
    state.motionMessage = false;
    setMessage('Klaar voor een meting.');
  }
  renderControls();
}

async function connectArduino(granted = false) {
  try {
    const a = granted ? await ARDUINO.fromGranted() : await ARDUINO.request();
    if (!a) return;
    state.arduino = a;
    state.laser = false;
    state.fw = null;
    state.motion = null;
    state.pos = null;
    state.probing = true;
    a.onPosition = onPosition;
    a.onInfo = (info) => {
      const offsetChanged = state.fw && state.fw.offset !== info.offset;
      state.fw = { ...info, homed: info.homed || state.fw?.homed };
      if (offsetChanged) updateArrow();
      renderCalibration();
    };
    renderStatus();
    setMessage('Arduino verbonden. De detector gaat naar de beginpositie (homen)…');
    state.motionMessage = true;
    state.busyUntil = Date.now() + MOTION_TIMEOUT_MS; // until the sketch reports idle
    renderControls();
    const info = await a.probe();
    state.probing = false;
    if (info) {
      // Position reports now drive the lock; the first one arrives with the 'p' reply.
      if (state.motion == null) state.motion = MOTION.HOMING;
      state.busyUntil = 0;
    } else {
      // v2.1: no reports, and no reply to 'x' would mean the wrong sketch.
      startTimedLock('Arduino verbonden (firmware 2.1). De detector gaat naar de beginpositie (homen)…', HOMING_MS_V21);
      a.ping(3000).catch(() => setMessage('Arduino reageert niet op "x". Is de juiste sketch geladen?', 'error'));
    }
    renderStatus();
    updateArrow();
  } catch (e) {
    state.probing = false;
    if (e.name !== 'NotFoundError') setMessage(`Arduino verbinden mislukt: ${e.message}`, 'error');
    renderStatus();
  }
}

async function connectSpcm(granted = false) {
  try {
    const s = granted ? await SPCM.fromGranted() : await SPCM.request();
    if (!s) return;
    state.idn = await s.query('*IDN?');
    state.spcm = s;
    renderStatus();
  } catch (e) {
    if (e.name !== 'NotFoundError') setMessage(`SPCM verbinden mislukt: ${e.message}`, 'error');
  }
}

function startTimedLock(text, ms) {
  state.busyUntil = Date.now() + ms;
  setMessage(text);
  renderControls();
  const tick = setInterval(() => {
    const left = Math.ceil((state.busyUntil - Date.now()) / 1000);
    if (left <= 0) {
      clearInterval(tick);
      if (!state.scanning) setMessage('Klaar voor een meting.');
      renderControls();
    } else {
      setMessage(`${text} (${left} s)`);
    }
  }, 500);
}

// Safety net: if reports stop arriving, do not lock the controls forever.
setInterval(() => {
  if (state.busyUntil && Date.now() > state.busyUntil) { state.busyUntil = 0; renderControls(); }
}, 1000);

function dropArduino(text) {
  state.arduino = null; state.fw = null; state.motion = null; state.pos = null;
  state.stopRequested = true; state.busyUntil = 0;
  setMessage(text, 'error'); renderStatus(); updateArrow();
}

if (!DEMO) {
  navigator.usb?.addEventListener('disconnect', (e) => {
    if (state.spcm && e.device === state.spcm.device) {
      state.spcm = null; state.stopRequested = true;
      setMessage('SPCM losgekoppeld.', 'error'); renderStatus();
    }
  });
  navigator.serial?.addEventListener('disconnect', (e) => {
    if (state.arduino && e.target === state.arduino.port) dropArduino('Arduino losgekoppeld.');
  });
}

// ---------- measurement ----------

function readWait() {
  let w = Math.round(Number($('wait').value));
  if (!Number.isFinite(w) || w < MIN_WAIT) w = MIN_WAIT;
  if (w > 10000) w = 10000;
  $('wait').value = w;
  return w;
}

async function scan() {
  const { spcm, arduino } = state;
  const wait = readWait();
  const run = runs[state.selected];
  Object.assign(run, emptyRun(state.selected));
  run.meta = `${wait} ms · ${new Date().toLocaleTimeString('nl-NL', { hour: '2-digit', minute: '2-digit' })}`;
  run.offset = state.fw?.offset ?? null;
  state.scanning = true;
  state.stopRequested = false;
  clearCalibration();
  renderLegend(); syncPlot();
  setMessage(`Meting loopt in ${run.name}…`);

  let started = false;
  try {
    await arduino.setWait(wait);
    // Same settings as the LabVIEW program. The counting window equals the wait time.
    await spcm.set('SENS:COUN:GATE:MODE 3'); // external triggered counter
    await spcm.set(`SENS:COUN:GATE:APER ${(wait / 1000).toFixed(3)}`);
    await spcm.set('SENS:COUN:APD:GATE 0');
    await spcm.set('SENS:COUN:GATE:EXT:SLOP 1');
    await spcm.set(`SENS:COUN:ARR:NPOI ${NBINS}`);
    await spcm.set('SENS:COUN:ARR:STAT 1');
    await spcm.write('MEAS:STAR');
    started = true;
    // Throw away anything left in the FIFO from an earlier, interrupted run.
    for (let i = 0; i < 2 * NBINS; i++) {
      const [, , idx] = (await spcm.query('DATA?')).split(';').map(Number);
      if (!idx) break;
    }
    await arduino.send('g');
    state.laser = true;
    renderControls();

    let got = 0;
    let lastNew = Date.now();
    let redraw = 0;
    for (;;) {
      if (state.stopRequested) break;
      const [counts, status, idx] = (await spcm.query('DATA?')).split(';').map(Number);
      if (idx > 0) {
        if (idx <= NBINS) run.data[idx - 1] = counts;
        got = Math.max(got, idx);
        lastNew = Date.now();
        if (Date.now() - redraw > 60) {
          syncPlot(); renderProgress(got);
          if (!state.fw) updateArrow(got - 1);
          redraw = Date.now();
        }
        if (idx >= NBINS) break;
        continue; // drain the FIFO without waiting
      }
      if (status === 0 && got > 0) break; // measurement ended and FIFO is empty
      // The first bin can take a few seconds: the detector first drives to the start.
      const limit = got === 0 ? 15000 : Math.max(4000, wait * 10);
      if (Date.now() - lastNew > limit) {
        throw new Error(got === 0
          ? 'De SPCM krijgt geen triggers van de Arduino. Controleer de kabel tussen Arduino en SPCM.'
          : `Geen nieuwe meetpunten meer na bin ${got}.`);
      }
      await sleep(25);
    }
    syncPlot(); renderProgress(got);
    if (state.stopRequested) setMessage(`Meting gestopt na ${got} van ${NBINS} bins. De detector gaat terug naar de beginpositie.`);
    else if (got < NBINS) setMessage(`Meting eindigde na ${got} van ${NBINS} bins.`, 'error');
    else setMessage(`Meting klaar: ${run.data.reduce((a, v) => a + (v ?? 0), 0)} fotonen. De detector gaat terug naar de beginpositie.`);
  } catch (e) {
    let text = e.message;
    if (e instanceof TimeoutError) {
      text = `SPCM reageert niet (${e.message}). Verbinding wordt hersteld; start de meting opnieuw.`;
      spcm.recover?.().catch(() => {});
    }
    setMessage(text, 'error');
    try { await arduino?.send('s'); } catch {}
  } finally {
    if (state.stopRequested) { try { await arduino?.send('s'); } catch {} }
    if (started) { try { await spcm.write('MEASure:STOP'); } catch {} }
    state.scanning = false;
    state.stopRequested = false;
    if (!state.fw) { state.laser = false; updateArrow(); }
    save();
    renderLegend(); renderTable(); syncPlot();
    renderProgress(null);
  }
}

function renderProgress(got) {
  const p = $('progress');
  if (got == null) { p.hidden = true; return; }
  p.hidden = false;
  p.value = got;
  p.max = NBINS;
}

// ---------- calibration ----------

function findCentre() {
  const run = runs[state.selected];
  const result = findCenter(run.data);
  const out = $('calib-result');
  if (!result.ok) {
    clearCalibration();
    out.textContent = `${run.name}: ${result.reason}`;
    out.dataset.kind = 'error';
    return;
  }
  const shiftBins = result.center - MID_BIN;
  const mm = shiftBins * MM_PER_BIN;
  // The centre stored in the Arduino when this plot was measured.
  const base = run.offset ?? state.fw?.offset ?? null;
  const stepsPerBin = state.fw ? (state.fw.maxLeft + state.fw.maxRight) / state.fw.bins : 5;
  const newOffset = base != null ? Math.round(base + shiftBins * stepsPerBin) : null;
  state.calib = { center: result.center, newOffset, run: state.selected };
  plot.marker = { bin: result.center, label: `midden ${fmtMm(mm)}` };
  plot.draw();
  let text = `Midden van het patroon in ${run.name}: bin ${result.center.toFixed(1).replace('.', ',')} `
    + `(${fmtMm(mm)} t.o.v. het huidige midden, symmetrie ${(result.score * 100).toFixed(0)}%).`;
  if (Math.abs(shiftBins) < 0.5) text += ' Het midden klopt al.';
  else if (newOffset != null) text += ` Nieuw midden: ${newOffset} stappen (was ${base}).`;
  else text += ' Sluit de Arduino met firmware 2.2 aan om dit op te slaan.';
  if (run.offset != null && state.fw && run.offset !== state.fw.offset) {
    text += ` Let op: deze plot is gemeten met midden ${run.offset}, de Arduino gebruikt nu ${state.fw.offset}.`;
  }
  out.textContent = text;
  out.dataset.kind = '';
  if (Math.abs(shiftBins) < 0.5) state.calib.newOffset = null;
  renderCalibration();
}

async function storeOffset(steps) {
  try {
    const stored = await state.arduino.setOffset(steps);
    if (stored !== Math.round(steps)) throw new Error(`de Arduino houdt ${stored} aan (geldig: 1000 t/m 9000)`);
    state.fw = { ...state.fw, offset: stored };
    clearCalibration();
    $('calib-result').textContent = `Midden ${stored} opgeslagen in de Arduino (EEPROM). Doe een nieuwe meting om te controleren: het patroon hoort nu rond bin 150 te liggen.`;
    state.laser = false;
    updateArrow();
    renderControls();
  } catch (e) {
    $('calib-result').textContent = `Opslaan mislukt: ${e.message}`;
    $('calib-result').dataset.kind = 'error';
  }
}

// ---------- events ----------

$('connect-arduino').addEventListener('click', () => connectArduino());
$('connect-spcm').addEventListener('click', () => connectSpcm());

$('start').addEventListener('click', () => {
  if (state.scanning) {
    state.stopRequested = true;
    state.arduino?.send('s').catch(() => {});
    setMessage('Stoppen…');
  } else {
    scan();
  }
});

async function move(cmd, text, motion = MOTION.MOVING) {
  try {
    await state.arduino.send(cmd);
    if (state.fw) state.motion = motion; // until the next report
    setMessage(text);
    state.motionMessage = true;
    renderControls();
  } catch (e) {
    setMessage(`Arduino: ${e.message}`, 'error');
  }
}
$('home').addEventListener('click', async () => {
  if (state.fw) {
    await move('h', 'Homen…', MOTION.HOMING);
  } else {
    await move('h', '');
    state.laser = false;
    startTimedLock('Homen…', HOMING_MS_V21);
  }
});
// As in the sketch: the laser is on at the left, middle and right positions.
for (const [id, cmd, where] of [['left', 'l', 'links'], ['mid', 'm', 'het midden'], ['right', 'r', 'rechts']]) {
  $(id).addEventListener('click', async () => {
    await move(cmd, `Detector naar ${where} (laser aan).`);
    if (!state.fw) { state.laser = true; renderControls(); } // v2.2 reports the laser itself
  });
}
$('laser').addEventListener('click', async () => {
  const on = !state.laser;
  // H/L only work when the sketch is idle; at l/m/r it first needs an 's'.
  await state.arduino.send('s');
  await move(on ? 'H' : 'L', on ? 'Laser aan.' : 'Laser uit.', MOTION.IDLE);
  state.laser = on;
  renderControls();
});
$('wait').addEventListener('change', readWait);

$('autoscale').addEventListener('change', (e) => { plot.autoScale = e.target.checked; plot.draw(); });
$('rescale').addEventListener('click', () => plot.rescale());

$('remove-hidden').addEventListener('click', () => {
  runs.forEach((r, i) => { if (!r.visible) runs[i] = emptyRun(i); });
  save(); renderLegend(); renderTable(); syncPlot();
});

$('toggle-table').addEventListener('click', () => {
  const wrap = $('table-wrap');
  wrap.hidden = !wrap.hidden;
  $('toggle-table').setAttribute('aria-expanded', !wrap.hidden);
  $('toggle-table').textContent = wrap.hidden ? 'Toon tabel' : 'Verberg tabel';
  renderTable();
});

$('export').addEventListener('click', () => {
  const used = runs.filter((r) => r.data.some((v) => v != null));
  if (!used.length) { setMessage('Er zijn nog geen metingen om te exporteren.'); return; }
  const label = (r) => `${r.name}${r.meta ? ' (' + r.meta + (r.offset != null ? ' · midden ' + r.offset : '') + ')' : ''}`;
  const lines = [['bin', 'x_mm', ...used.map(label)].join(';')];
  for (let b = 0; b < NBINS; b++) {
    lines.push([b, binToMm(b).toFixed(2), ...used.map((r) => r.data[b] ?? '')].join(';'));
  }
  const blob = new Blob([lines.join('\r\n') + '\r\n'], { type: 'text/csv' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `dubbelspleet-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')}.csv`;
  a.click();
  URL.revokeObjectURL(a.href);
});

$('calib-find').addEventListener('click', findCentre);
$('calib-save').addEventListener('click', () => state.calib?.newOffset && storeOffset(state.calib.newOffset));
$('offset-save').addEventListener('click', () => {
  const v = Math.round(Number($('offset-input').value));
  if (!(v >= 1000 && v <= 9000)) {
    $('calib-result').textContent = 'Kies een midden tussen 1000 en 9000 stappen.';
    $('calib-result').dataset.kind = 'error';
    return;
  }
  storeOffset(v);
});

// ---------- start-up ----------

if (DEMO) {
  document.body.classList.add('demo');
} else {
  // Web Serial (Arduino) is in Chrome, Edge and recent Firefox; WebUSB (SPCM) only in
  // Chrome and Edge. Without WebUSB the rail and laser still work, measuring does not.
  const hasSerial = 'serial' in navigator, hasUsb = 'usb' in navigator;
  if (!hasSerial || !hasUsb) {
    const missing = !hasSerial && !hasUsb
      ? 'Deze browser kan niet met de opstelling praten.'
      : !hasUsb
        ? 'Deze browser kan de SPCM niet aansturen (geen WebUSB): de detector bewegen en de laser schakelen werken wel, meten niet.'
        : 'Deze browser kan de Arduino niet aansturen (geen Web Serial).';
    $('unsupported').textContent = `${missing} Gebruik Chrome of Edge op een computer voor de volledige opstelling.`;
    $('unsupported').hidden = false;
    if (!hasSerial) $('connect-arduino').disabled = true;
    if (!hasUsb) $('connect-spcm').disabled = true;
  }
}

renderStatus();
renderLegend();
syncPlot();
setMessage(DEMO ? 'Demo: gesimuleerde Arduino en SPCM. Klik op de verbind-knoppen.' : 'Verbind de Arduino en de SPCM.');
if (!DEMO) {
  // Reconnect devices this browser was already allowed to use.
  if ('usb' in navigator) connectSpcm(true);
  if ('serial' in navigator) connectArduino(true);
}
