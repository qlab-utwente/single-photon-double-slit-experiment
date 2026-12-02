import { UsbTmc, TimeoutError } from './usbtmc.js';
import { Arduino } from './arduino.js';
import { SimSpcm, SimArduino } from './sim.js';
import { Plot, NBINS } from './plot.js';

const DEMO = new URLSearchParams(location.search).has('demo');
const SPCM = DEMO ? SimSpcm : UsbTmc;
const ARDUINO = DEMO ? SimArduino : Arduino;

// While homing, the sketch reads and throws away every character except 'x',
// so a command sent then is lost. Homing from the far end takes about 15 s.
const HOMING_MS = DEMO ? 1500 : 16000;
const MIN_WAIT = 80;
const STORE = 'dubbelspleet-plots-v1';

const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const state = {
  spcm: null,
  arduino: null,
  idn: '',
  scanning: false,
  stopRequested: false,
  busyUntil: 0,
  laser: false,
  selected: 0,
};

const COLORS = ['--series-1', '--series-2', '--series-3', '--series-4', '--series-5'];
const plot = new Plot($('chart'), $('tooltip'));

function cssVar(name) {
  return getComputedStyle($('chart')).getPropertyValue(name).trim();
}

function emptyRuns() {
  return COLORS.map((_, i) => ({ name: `Plot ${i + 1}`, data: new Array(NBINS).fill(null), visible: true, meta: '' }));
}
let runs = emptyRuns();
try {
  const saved = JSON.parse(localStorage.getItem(STORE));
  if (Array.isArray(saved) && saved.length === 5) runs = saved;
} catch {}

function save() {
  localStorage.setItem(STORE, JSON.stringify(runs));
}

function syncPlot() {
  plot.series = runs.map((r, i) => ({ ...r, color: cssVar(COLORS[i]) }));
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
  $('arduino-status').textContent = a ? `Arduino: ${a.label}` : 'Arduino: niet verbonden';
  $('arduino-status').dataset.ok = !!a;
  $('spcm-status').textContent = s ? `SPCM: ${state.idn}` : 'SPCM: niet verbonden';
  $('spcm-status').dataset.ok = !!s;
  $('connect-arduino').hidden = !!a;
  $('connect-spcm').hidden = !!s;
  renderControls();
}

function renderControls() {
  const homing = Date.now() < state.busyUntil;
  const idle = !state.scanning && !homing;
  $('start').textContent = state.scanning ? 'Stop meting' : 'Start meting';
  $('start').classList.toggle('stop', state.scanning);
  $('start').disabled = state.scanning ? false : !(idle && state.arduino && state.spcm);
  for (const id of ['home', 'left', 'mid', 'right', 'laser']) $(id).disabled = !(idle && state.arduino);
  $('laser').textContent = state.laser ? 'Laser uit' : 'Laser aan';
  $('laser').setAttribute('aria-pressed', state.laser);
  $('wait').disabled = state.scanning;
  for (const el of document.querySelectorAll('input[name=slot]')) el.disabled = state.scanning;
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
        aria-label="Volgende meting in ${r.name}"><span class="sr">meet in</span></label>
      <label class="vis"><input type="checkbox" ${r.visible ? 'checked' : ''} aria-label="${r.name} zichtbaar">
        <span class="swatch" style="background:var(${COLORS[i]})"></span>
        <span class="name">${r.name}</span></label>
      <span class="meta">${n ? `${total} fotonen · ${n} bins${r.meta ? ' · ' + r.meta : ''}` : 'leeg'}</span>`;
    li.querySelector('input[type=radio]').addEventListener('change', () => { state.selected = i; renderLegend(); });
    li.querySelector('input[type=checkbox]').addEventListener('change', (e) => {
      r.visible = e.target.checked; save(); syncPlot(); renderTable();
    });
    ul.appendChild(li);
  });
  renderControls();
}

function renderTable() {
  if ($('table-wrap').hidden) return;
  const vis = runs.map((r, i) => [r, i]).filter(([r]) => r.visible);
  const head = `<tr><th>Bin</th><th>x [mm]</th>${vis.map(([r]) => `<th>${r.name}</th>`).join('')}</tr>`;
  let body = '';
  for (let b = 0; b < NBINS; b++) {
    body += `<tr><td>${b}</td><td>${((b + 0.5) * 0.05 - 7.5).toFixed(3)}</td>${vis.map(([r]) => `<td>${r.data[b] ?? ''}</td>`).join('')}</tr>`;
  }
  $('table').innerHTML = `<thead>${head}</thead><tbody>${body}</tbody>`;
}

// ---------- connections ----------

async function connectArduino(granted = false) {
  try {
    const a = granted ? await ARDUINO.fromGranted() : await ARDUINO.request();
    if (!a) return;
    state.arduino = a;
    state.laser = false;
    startHomingLock('Arduino verbonden. De detector gaat naar de beginpositie (homen)…');
    renderStatus();
    // Check it is the right sketch: it answers 'x' with 'X', also while homing.
    a.ping(3000).catch(() => setMessage('Arduino reageert niet op "x". Is de juiste sketch geladen?', 'error'));
  } catch (e) {
    if (e.name !== 'NotFoundError') setMessage(`Arduino verbinden mislukt: ${e.message}`, 'error');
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

function startHomingLock(text) {
  state.busyUntil = Date.now() + HOMING_MS;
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

if (!DEMO) {
  navigator.usb?.addEventListener('disconnect', (e) => {
    if (state.spcm && e.device === state.spcm.device) {
      state.spcm = null; state.stopRequested = true;
      setMessage('SPCM losgekoppeld.', 'error'); renderStatus();
    }
  });
  navigator.serial?.addEventListener('disconnect', (e) => {
    if (state.arduino && e.target === state.arduino.port) {
      state.arduino = null; state.stopRequested = true;
      setMessage('Arduino losgekoppeld.', 'error'); renderStatus();
    }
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
  run.data = new Array(NBINS).fill(null);
  run.visible = true;
  run.meta = `${wait} ms · ${new Date().toLocaleTimeString('nl-NL', { hour: '2-digit', minute: '2-digit' })}`;
  state.scanning = true;
  state.stopRequested = false;
  state.laser = false;
  renderLegend(); syncPlot();
  setMessage(`Meting loopt in ${run.name}…`);

  let started = false;
  try {
    const echoed = await arduino.setWait(wait);
    if (echoed !== wait) throw new Error(`Arduino bevestigt wachttijd ${echoed} in plaats van ${wait} ms`);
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
        if (Date.now() - redraw > 60) { syncPlot(); renderProgress(got); redraw = Date.now(); }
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

async function move(cmd, text) {
  try {
    await state.arduino.send(cmd);
    setMessage(text);
  } catch (e) {
    setMessage(`Arduino: ${e.message}`, 'error');
  }
}
$('home').addEventListener('click', async () => {
  await move('h', '');
  state.laser = false;
  startHomingLock('Homen…');
});
$('left').addEventListener('click', () => move('l', 'Detector naar links.'));
$('mid').addEventListener('click', () => move('m', 'Detector naar het midden.'));
$('right').addEventListener('click', () => move('r', 'Detector naar rechts.'));
$('laser').addEventListener('click', async () => {
  state.laser = !state.laser;
  await move(state.laser ? 'H' : 'L', state.laser ? 'Laser aan.' : 'Laser uit.');
  renderControls();
});
$('wait').addEventListener('change', readWait);

$('autoscale').addEventListener('change', (e) => { plot.autoScale = e.target.checked; plot.draw(); });
$('rescale').addEventListener('click', () => plot.rescale());

$('remove-hidden').addEventListener('click', () => {
  runs.forEach((r, i) => {
    if (!r.visible) runs[i] = { name: r.name, data: new Array(NBINS).fill(null), visible: true, meta: '' };
  });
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
  const lines = [['bin', 'x_mm', ...used.map((r) => `${r.name}${r.meta ? ' (' + r.meta + ')' : ''}`)].join(';')];
  for (let b = 0; b < NBINS; b++) {
    lines.push([b, ((b + 0.5) * 0.05 - 7.5).toFixed(3), ...used.map((r) => r.data[b] ?? '')].join(';'));
  }
  const blob = new Blob([lines.join('\r\n') + '\r\n'], { type: 'text/csv' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `dubbelspleet-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')}.csv`;
  a.click();
  URL.revokeObjectURL(a.href);
});

// ---------- start-up ----------

if (DEMO) {
  document.body.classList.add('demo');
} else if (!('usb' in navigator) || !('serial' in navigator)) {
  $('unsupported').hidden = false;
  for (const b of document.querySelectorAll('button')) b.disabled = true;
}

renderStatus();
renderLegend();
syncPlot();
setMessage(DEMO ? 'Demo: gesimuleerde Arduino en SPCM. Klik op de verbind-knoppen.' : 'Verbind de Arduino en de SPCM.');
if (!DEMO && 'usb' in navigator && 'serial' in navigator) {
  // Reconnect devices this browser was already allowed to use.
  connectSpcm(true);
  connectArduino(true);
}
