// Find the centre of a (single- or double-slit) pattern from one scan.
//
// The pattern is mirror-symmetric around its centre, so the centre is the point c
// where the measured profile best matches its own mirror image I(2c - x). This uses
// the whole pattern, so it does not depend on picking out one fringe and works for
// a single slit too. Candidate centres are tried in half-bin steps (then the bins
// line up exactly when mirrored) and the best one is refined with a parabola.

const MAX_SHIFT = 75; // bins from the middle that are searched (3.75 mm)
const MIN_OVERLAP = 120; // bins that must overlap with the mirror image

function smooth(y, half = 2) {
  return y.map((_, i) => {
    let s = 0, n = 0;
    for (let k = i - half; k <= i + half; k++) if (k >= 0 && k < y.length) { s += y[k]; n++; }
    return s / n;
  });
}

function percentile(values, q) {
  const s = [...values].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(q * s.length))];
}

/**
 * @param {(number|null)[]} data counts per bin
 * @returns {{ok: true, center: number, score: number} | {ok: false, reason: string}}
 */
export function findCenter(data) {
  const n = data.length;
  if (data.some((v) => v == null)) return { ok: false, reason: 'De plot is niet compleet: gebruik een volledige meting.' };
  const sm = smooth(data);
  const bg = percentile(sm, 0.1);
  const y = sm.map((v) => Math.max(0, v - bg));
  const peak = Math.max(...y);
  // Poisson noise on the background is about sqrt(bg); ask for a clear signal above it.
  const noise = Math.sqrt(Math.max(bg, 1) / 5);
  if (peak < 8 * noise || peak < 3) {
    return { ok: false, reason: 'Te weinig licht in deze meting: geen interferentiepatroon gevonden. Is de laser aan en de lensdop eraf?' };
  }

  const scoreAt = (c2) => { // c2 = 2c, an integer
    let sxy = 0, sxx = 0, syy = 0, count = 0;
    for (let i = 0; i < n; i++) {
      const j = c2 - i;
      if (j < 0 || j >= n) continue;
      sxy += y[i] * y[j]; sxx += y[i] * y[i]; syy += y[j] * y[j]; count++;
    }
    if (count < MIN_OVERLAP || sxx === 0 || syy === 0) return -Infinity;
    return sxy / Math.sqrt(sxx * syy);
  };

  // Bin i is measured at offset + (i - n/2) steps per bin, so the stored centre is bin n/2.
  let best = -Infinity, bestC2 = 0;
  const lo = Math.round(2 * (n / 2 - MAX_SHIFT)), hi = Math.round(2 * (n / 2 + MAX_SHIFT));
  for (let c2 = lo; c2 <= hi; c2++) {
    const s = scoreAt(c2);
    if (s > best) { best = s; bestC2 = c2; }
  }
  if (!Number.isFinite(best)) return { ok: false, reason: 'Geen midden gevonden.' };
  if (bestC2 === lo || bestC2 === hi) {
    return { ok: false, reason: 'Het midden ligt buiten het zoekgebied (meer dan 3,75 mm uit het midden). Stel eerst grof bij met de hand.' };
  }
  // Parabolic refinement between the neighbouring half-bin candidates.
  const a = scoreAt(bestC2 - 1), b = best, c = scoreAt(bestC2 + 1);
  const denom = a - 2 * b + c;
  const delta = denom < 0 ? (0.5 * (a - c)) / denom : 0;
  const center = (bestC2 + Math.max(-1, Math.min(1, delta))) / 2;
  if (best < 0.8) {
    return { ok: false, reason: `Het patroon is niet symmetrisch genoeg (overeenkomst ${(best * 100).toFixed(0)}%). Meet opnieuw met langere wachttijd of controleer de uitlijning.` };
  }
  return { ok: true, center, score: best };
}
