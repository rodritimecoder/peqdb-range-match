import { FREQS, F_MAX, F_MIN, N, indexOfFreq } from './core.mjs';
import { correctedCurve } from './autoeq.mjs';

const LOG2 = Float64Array.from(FREQS, Math.log2);
const FILTERS = [];
for (let f = 20; f <= 20000; f *= 2 ** 0.5) {
  for (const q of [0.7, 1.4]) {
    const sigma = 0.5 / q;
    FILTERS.push({
      f,
      q,
      shape: Float64Array.from(LOG2, (lf) => Math.exp(-0.5 * ((lf - Math.log2(f)) / sigma) ** 2)),
    });
  }
}

export function makeEqBank(from, to) {
  const n = to - from + 1;
  return FILTERS.map(({ f, q, shape }) => {
    const g = new Float64Array(n);
    let norm = 0;
    for (let i = 0; i < n; i++) {
      g[i] = shape[from + i];
      norm += g[i] * g[i];
    }
    return { g, norm, f, q };
  });
}

export function eqResidual(dev, bank, { bands = 5, boost = 3, cut = 9, from = 0 } = {}) {
  const n = dev.length;
  const r = Float64Array.from(dev);
  const chosen = [];
  const used = new Set();
  let maxGain = 0;
  let usedBands = 0;
  for (let iter = 0; iter < bands; iter++) {
    let best = -1;
    let bestGain = 0;
    let bestRed = 0;
    for (let fi = 0; fi < bank.length; fi++) {
      const f = bank[fi];
      if (f.norm <= 1e-12 || used.has(f.f)) continue;
      let dot = 0;
      for (let i = 0; i < n; i++) dot += r[i] * f.g[i];
      const gain = Math.max(-boost, Math.min(cut, dot / f.norm));
      const red = 2 * gain * dot - gain * gain * f.norm;
      if (red > bestRed) {
        bestRed = red;
        best = fi;
        bestGain = gain;
      }
    }
    if (best < 0 || bestRed <= 1e-9) break;
    const f = bank[best];
    maxGain = Math.max(maxGain, Math.abs(bestGain));
    usedBands++;
    used.add(f.f);
    chosen.push({ f: f.f, q: f.q, gain: bestGain });
    for (let i = 0; i < n; i++) r[i] -= bestGain * f.g[i];
  }
  let sse = 0;
  let maxDev = 0;
  const abs = new Float64Array(n);
  let over1 = 0;
  for (let i = 0; i < n; i++) {
    abs[i] = Math.abs(r[i]);
    sse += r[i] * r[i];
    if (abs[i] > maxDev) maxDev = abs[i];
    if (abs[i] > 1) over1++;
  }
  const sorted = Array.from(abs).sort((x, y) => x - y);
  const p90 = sorted[Math.floor(n * 0.9)];
  let maxBoost = 0;
  let maxCut = 0;
  for (const c of chosen) {
    if (c.gain < 0) maxBoost = Math.max(maxBoost, -c.gain);
    else maxCut = Math.max(maxCut, c.gain);
  }
  const padded = new Float64Array(N);
  padded.set(r, from);
  return {
    rms: Math.sqrt(sse / n),
    p90,
    frac1: over1 / n,
    maxGain,
    maxBoost,
    maxCut,
    maxDev,
    bands: usedBands,
    filters: chosen,
    rough: roughness(padded, from, from + n - 1),
  };
}

export function screenEqCandidate(dev, bank, { bands = 8, boost = 12, cut = 14, from = 0 } = {}) {
  let sum = 0;
  for (let i = 0; i < dev.length; i++) sum += dev[i];
  const mean = dev.length ? sum / dev.length : 0;
  const centered = Float64Array.from(dev, (v) => v - mean);
  const res = eqResidual(centered, bank, { bands, boost, cut, from });
  return { ...res, mean, score: 0.5 * res.rms + 0.5 * res.p90 };
}

export function fitCurve(filters, from, to) {
  const out = new Float32Array(N);
  for (const { f, q, gain } of filters) {
    const centre = Math.log2(f);
    const sigma = 0.5 / q;
    for (let k = from; k <= to; k++) out[k] -= gain * Math.exp(-0.5 * ((LOG2[k] - centre) / sigma) ** 2);
  }
  return out;
}

const DZ = Math.log(F_MAX / F_MIN) / (N - 1);
const SIGMA = (Math.log(2) / 6) / 2 / DZ;
const RADIUS = Math.ceil(3 * SIGMA);
const KERNEL = Float64Array.from({ length: 2 * RADIUS + 1 }, (_, i) => Math.exp(-0.5 * ((i - RADIUS) / SIGMA) ** 2));

export function roughness(dev, from, to) {
  let sse = 0;
  for (let k = from; k <= to; k++) {
    let sum = 0;
    let wsum = 0;
    for (let j = -RADIUS; j <= RADIUS; j++) {
      const idx = k + j;
      if (idx < 0 || idx >= N) continue;
      const w = KERNEL[j + RADIUS];
      sum += dev[idx] * w;
      wsum += w;
    }
    const r = dev[k] - sum / wsum;
    sse += r * r;
  }
  return Math.sqrt(sse / (to - from + 1));
}

export function detectFilterFighting(filters, { maxOctaves = 0.35 } = {}) {
  const pk = filters.filter((f) => f.type === 'PK' && f.f0 > 0);
  const fightPairs = [];
  let fightScore = 0;
  for (let i = 0; i < pk.length; i++) {
    for (let j = i + 1; j < pk.length; j++) {
      const a = pk[i];
      const b = pk[j];
      if (!(a.gain * b.gain < 0)) continue;
      const oct = Math.abs(Math.log2(a.f0 / b.f0));
      if (!(oct < maxOctaves)) continue;
      const penalty = Math.min(Math.abs(a.gain), Math.abs(b.gain)) * (1 - oct / maxOctaves) * 0.25;
      fightScore += penalty;
      fightPairs.push({ a, b, oct, penalty });
    }
  }
  return { fightScore, fightPairs };
}

export function scoreAutoEqResult({ ref, src, filters, amp = 0, from = 0, to = N - 1, cat = 'OE', bias = 'oe-sanity' }) {
  const corrected = correctedCurve(src, filters, amp);
  const idx10k = indexOfFreq(10000);
  const n = to - from + 1;
  const corrDev = new Float64Array(N);
  const abs = new Float64Array(Math.max(n, 0));
  let sse = 0;
  let over1 = 0;
  let maxDev = 0;
  let sseMid = 0;
  let nMid = 0;
  let sseHi = 0;
  let nHi = 0;
  for (let k = from; k <= to; k++) {
    const d = corrected[k] - ref[k];
    const v = Math.abs(d);
    corrDev[k] = d;
    abs[k - from] = v;
    sse += d * d;
    if (v > maxDev) maxDev = v;
    if (v > 1) over1++;
    if (k <= idx10k) {
      sseMid += d * d;
      nMid++;
    } else {
      sseHi += d * d;
      nHi++;
    }
  }
  const sorted = Array.from(abs).sort((x, y) => x - y);
  const rms = Math.sqrt(sse / n);
  const p90 = sorted[Math.floor(n * 0.9)];
  const frac1 = over1 / n;
  const rough = roughness(corrDev, from, to);

  const split = cat === 'OE' && to > idx10k && from <= idx10k && nMid > 0 && nHi > 0;
  const weightedRms = split ? Math.sqrt((sseMid + 0.35 * sseHi) / (nMid + 0.35 * nHi)) : rms;
  const rmsMid = nMid ? Math.sqrt(sseMid / nMid) : rms;
  const rmsHi = nHi ? Math.sqrt(sseHi / nHi) : 0;

  let excessBoost = 0;
  let narrowBoost = 0;
  let maxBoost = 0;
  let maxCut = 0;
  let maxQ = 0;
  for (const f of filters) {
    if (f.gain > 6) excessBoost += (f.gain - 6) ** 2 * 0.04;
    if (f.gain > 0 && f.q > 2.2) narrowBoost += (f.q - 2.2) * f.gain * 0.12;
    maxBoost = Math.max(maxBoost, f.gain);
    maxCut = Math.max(maxCut, -f.gain);
    maxQ = Math.max(maxQ, f.q);
  }
  const { fightScore, fightPairs } = detectFilterFighting(filters);
  const penalty = Math.min(8, excessBoost + narrowBoost + fightScore);

  let score;
  if (bias === 'ie-smooth') score = 0.45 * rms + 0.3 * p90 + 0.25 * rough + 0.35 * penalty;
  else if (bias === 'oe-smooth') score = 0.5 * weightedRms + 0.3 * p90 + 0.2 * rough + 0.25 * penalty;
  else score = 0.55 * weightedRms + 0.25 * p90 + 0.2 * penalty;

  return {
    score,
    rms,
    weightedRms,
    rmsMid,
    rmsHi,
    p90,
    frac1,
    maxDev,
    rough,
    maxBoost,
    maxCut,
    maxQ,
    sanity: { penalty, excessBoost, narrowBoost, fightScore, fightPairs },
    corrected,
  };
}
