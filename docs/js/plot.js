// Canvas bar chart: one bar per bin (x = bin 0..NBINS), y = photon count.
// Up to 5 runs overlaid; with more than one visible the bars are translucent and the
// selected run is drawn on top. An arrow above the plot shows where the detector is,
// and a dashed line can mark a calibrated centre.

export const NBINS = 300;
export const MID_BIN = NBINS / 2;
export const MM_PER_BIN = 0.05;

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

export const binToMm = (bin) => (bin - MID_BIN) * MM_PER_BIN;

export class Plot {
  constructor(canvas, tooltip) {
    this.canvas = canvas;
    this.tip = tooltip;
    this.series = []; // {name, color, data: (number|null)[], visible}
    this.selected = 0;
    this.autoScale = true;
    this.yMax = 50;
    this.hoverBin = null;
    this.detector = null; // {bin (fractional), label, dim}
    this.marker = null; // {bin, label}
    new ResizeObserver(() => this.draw()).observe(canvas);
    matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => this.draw());
    canvas.addEventListener('pointermove', (e) => this.#hover(e));
    canvas.addEventListener('pointerleave', () => { this.hoverBin = null; this.tip.hidden = true; this.draw(); });
  }

  get #layout() {
    const r = this.canvas.getBoundingClientRect();
    const m = { l: 56, r: 16, t: 40, b: 44 };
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
    const X = (bin) => m.l + (bin / NBINS) * pw; // left edge of a bin; bin b is centred at X(b + 0.5)
    const Y = (val) => m.t + ph - (Math.min(val, this.yMax) / this.yMax) * ph;
    const base = m.t + ph;

    // hovered bin
    if (this.hoverBin != null) {
      g.fillStyle = v('--hover');
      g.fillRect(X(this.hoverBin), m.t, Math.max(1, X(this.hoverBin + 1) - X(this.hoverBin)), ph);
    }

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
    for (let b = 0; b <= NBINS; b += 50) g.fillText(String(b), X(b), base + 6);
    g.fillText('Bins (50 µm per bin)', m.l + pw / 2, base + 24);
    g.save(); g.translate(14, m.t + ph / 2); g.rotate(-Math.PI / 2);
    g.textBaseline = 'middle'; g.fillText('Fotonen', 0, 0); g.restore();

    // bars: translucent when overlaid, selected run on top
    const visible = this.series.map((s, i) => ({ s, i })).filter(({ s }) => s.visible);
    visible.sort((a, b) => (a.i === this.selected) - (b.i === this.selected));
    const overlaid = visible.filter(({ s }) => s.data.some((x) => x != null)).length > 1;
    const binW = pw / NBINS;
    const gap = binW >= 5 ? 1 : 0;
    for (const { s, i } of visible) {
      g.globalAlpha = overlaid && i !== this.selected ? 0.45 : overlaid ? 0.85 : 1;
      g.fillStyle = s.color;
      s.data.forEach((val, b) => {
        if (val == null || val <= 0) return;
        const x0 = Math.round(X(b)), x1 = Math.round(X(b + 1)) - gap;
        const y = Math.round(Y(val));
        g.fillRect(x0, y, Math.max(1, x1 - x0), base - y);
      });
    }
    g.globalAlpha = 1;
    g.strokeStyle = v('--axis');
    g.beginPath(); g.moveTo(m.l, base + 0.5); g.lineTo(m.l + pw, base + 0.5); g.stroke();

    // calibrated centre
    if (this.marker) {
      const x = Math.round(X(this.marker.bin + 0.5)) + 0.5;
      g.strokeStyle = v('--text-primary'); g.lineWidth = 1.5; g.setLineDash([5, 4]);
      g.beginPath(); g.moveTo(x, m.t); g.lineTo(x, base); g.stroke();
      g.setLineDash([]);
      g.fillStyle = v('--text-primary'); g.textBaseline = 'top';
      g.textAlign = x > m.l + pw - 90 ? 'right' : 'left';
      g.fillText(this.marker.label, x + (g.textAlign === 'left' ? 6 : -6), m.t + 4);
    }

    // detector arrow
    if (this.detector) this.#drawArrow(g, v, X, m, pw, base);
  }

  #drawArrow(g, v, X, m, pw, base) {
    const d = this.detector;
    const color = d.dim ? v('--text-secondary') : v('--text-primary');
    const raw = X(d.bin + 0.5);
    const outside = raw < m.l ? -1 : raw > m.l + pw ? 1 : 0;
    const x = Math.round(Math.min(m.l + pw, Math.max(m.l, raw))) + 0.5;
    const tipY = m.t - 3;
    g.fillStyle = color; g.strokeStyle = color;
    g.beginPath();
    if (outside === 0) {
      // guide line through the plot
      g.save(); g.globalAlpha = 0.5; g.lineWidth = 1; g.setLineDash([2, 3]);
      g.beginPath(); g.moveTo(x, m.t); g.lineTo(x, base); g.stroke(); g.restore();
      g.beginPath(); g.moveTo(x, tipY); g.lineTo(x - 7, tipY - 11); g.lineTo(x + 7, tipY - 11);
    } else {
      // at the edge, pointing outwards
      const y = tipY - 6;
      g.moveTo(x + outside * 4, y); g.lineTo(x - outside * 8, y - 7); g.lineTo(x - outside * 8, y + 7);
    }
    g.closePath(); g.fill();
    g.font = '600 12px system-ui, sans-serif';
    g.textBaseline = 'bottom';
    const ty = tipY - 13;
    let align = 'center', tx = x;
    if (outside === -1 || x < m.l + 60) { align = 'left'; tx = outside ? x + 8 : x - 7; }
    if (outside === 1 || x > m.l + pw - 60) { align = 'right'; tx = outside ? x - 8 : x + 7; }
    g.textAlign = align;
    g.fillText(d.label, tx, ty);
    g.font = '12px system-ui, sans-serif';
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
    this.tip.innerHTML = `<div class="tip-head">Bin ${bin} · x = ${binToMm(bin).toFixed(2)} mm</div>` + (rows.join('') || '<div class="tip-row">geen data</div>');
    this.tip.hidden = false;
    const tw = this.tip.offsetWidth;
    const left = px + 16 + tw > r.width ? px - 16 - tw : px + 16;
    this.tip.style.left = `${left}px`;
    this.tip.style.top = `${Math.max(0, e.clientY - r.top - 20)}px`;
    this.draw();
  }
}
