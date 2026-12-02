// Canvas line chart: x = bin 0..NBINS, y = photon count. Up to 5 overlaid runs.

export const NBINS = 300;
const MM_PER_BIN = 0.05;

function tickStep(max) {
  const raw = max / 5;
  const p = 10 ** Math.floor(Math.log10(raw));
  return [1, 2, 2.5, 5, 10].map((m) => m * p).find((s) => s >= raw);
}
// Round the axis up to a whole tick, so the top gridline is labelled.
function niceMax(v) {
  if (v <= 5) return 5;
  const step = tickStep(v);
  return Math.ceil(v / step) * step;
}
function ticks(max) {
  const step = tickStep(max);
  const out = [];
  for (let t = 0; t <= max + 1e-9; t += step) out.push(+t.toFixed(6));
  return out;
}

export class Plot {
  constructor(canvas, tooltip) {
    this.canvas = canvas;
    this.tip = tooltip;
    this.series = []; // {name, color, data: (number|null)[], visible}
    this.autoScale = true;
    this.yMax = 50;
    this.hoverBin = null;
    new ResizeObserver(() => this.draw()).observe(canvas);
    matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => this.draw());
    canvas.addEventListener('pointermove', (e) => this.#hover(e));
    canvas.addEventListener('pointerleave', () => { this.hoverBin = null; this.tip.hidden = true; this.draw(); });
  }

  get #layout() {
    const r = this.canvas.getBoundingClientRect();
    const m = { l: 56, r: 16, t: 14, b: 44 };
    return { w: r.width, h: r.height, m, pw: r.width - m.l - m.r, ph: r.height - m.t - m.b };
  }

  #dataMax() {
    let mx = 0;
    for (const s of this.series) if (s.visible) for (const v of s.data) if (v != null && v > mx) mx = v;
    return mx;
  }

  rescale() {
    this.yMax = niceMax(this.#dataMax() * 1.05);
    this.draw();
  }

  draw() {
    if (this.autoScale) this.yMax = niceMax(this.#dataMax() * 1.05);
    const { w, h, m, pw, ph } = this.#layout;
    const dpr = devicePixelRatio || 1;
    const c = this.canvas;
    if (c.width !== Math.round(w * dpr) || c.height !== Math.round(h * dpr)) {
      c.width = Math.round(w * dpr); c.height = Math.round(h * dpr);
    }
    const g = c.getContext('2d');
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    const css = getComputedStyle(c);
    const v = (n) => css.getPropertyValue(n).trim();
    g.clearRect(0, 0, w, h);
    const X = (bin) => m.l + (bin / NBINS) * pw;
    const Y = (val) => m.t + ph - (Math.min(val, this.yMax) / this.yMax) * ph;

    // grid + axes
    g.font = '12px system-ui, sans-serif';
    g.lineWidth = 1;
    g.fillStyle = v('--text-secondary');
    g.textAlign = 'right'; g.textBaseline = 'middle';
    for (const t of ticks(this.yMax)) {
      g.strokeStyle = v('--grid');
      g.beginPath(); g.moveTo(m.l, Math.round(Y(t)) + 0.5); g.lineTo(m.l + pw, Math.round(Y(t)) + 0.5); g.stroke();
      g.fillText(String(t), m.l - 8, Y(t));
    }
    g.textAlign = 'center'; g.textBaseline = 'top';
    for (let b = 0; b <= NBINS; b += 50) g.fillText(String(b), X(b), m.t + ph + 6);
    g.strokeStyle = v('--axis');
    g.beginPath(); g.moveTo(m.l, m.t + ph + 0.5); g.lineTo(m.l + pw, m.t + ph + 0.5); g.stroke();
    g.fillStyle = v('--text-secondary');
    g.fillText('Bins (50 µm per bin)', m.l + pw / 2, m.t + ph + 24);
    g.save(); g.translate(14, m.t + ph / 2); g.rotate(-Math.PI / 2);
    g.textBaseline = 'middle'; g.fillText('Fotonen', 0, 0); g.restore();

    // series
    g.lineJoin = 'round'; g.lineCap = 'round';
    for (const s of this.series) {
      if (!s.visible) continue;
      g.strokeStyle = s.color; g.lineWidth = 2;
      g.beginPath();
      let pen = false;
      s.data.forEach((val, i) => {
        if (val == null) { pen = false; return; }
        const x = X(i + 0.5), y = Y(val);
        pen ? g.lineTo(x, y) : g.moveTo(x, y);
        pen = true;
      });
      g.stroke();
    }

    // crosshair
    if (this.hoverBin != null) {
      const x = Math.round(X(this.hoverBin + 0.5)) + 0.5;
      g.strokeStyle = v('--axis'); g.lineWidth = 1;
      g.beginPath(); g.moveTo(x, m.t); g.lineTo(x, m.t + ph); g.stroke();
      for (const s of this.series) {
        const val = s.visible ? s.data[this.hoverBin] : null;
        if (val == null) continue;
        g.beginPath(); g.arc(x, Y(val), 4, 0, 2 * Math.PI);
        g.fillStyle = s.color; g.fill();
        g.lineWidth = 2; g.strokeStyle = v('--surface-1'); g.stroke();
      }
    }
  }

  #hover(e) {
    const { m, pw } = this.#layout;
    const r = this.canvas.getBoundingClientRect();
    const px = e.clientX - r.left;
    const bin = Math.floor(((px - m.l) / pw) * NBINS);
    if (bin < 0 || bin >= NBINS) { this.hoverBin = null; this.tip.hidden = true; this.draw(); return; }
    this.hoverBin = bin;
    const rows = this.series
      .filter((s) => s.visible && s.data[bin] != null)
      .map((s) => `<div class="tip-row"><span class="swatch" style="background:${s.color}"></span>${s.name}<b>${s.data[bin]}</b></div>`);
    const pos = ((bin + 0.5) * MM_PER_BIN - 7.5).toFixed(2);
    this.tip.innerHTML = `<div class="tip-head">Bin ${bin} · x = ${pos} mm</div>` + (rows.join('') || '<div class="tip-row">geen data</div>');
    this.tip.hidden = false;
    const tw = this.tip.offsetWidth;
    const left = px + 16 + tw > r.width ? px - 16 - tw : px + 16;
    this.tip.style.left = `${left}px`;
    this.tip.style.top = `${Math.max(0, e.clientY - r.top - 20)}px`;
    this.draw();
  }
}
