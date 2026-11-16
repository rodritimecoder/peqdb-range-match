import { readFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { anchor, averageChannels, bandIndices, decodeCurve, parseCurveText, scoreBand, FREQS, N } from './public/core.mjs';
import { detectFilterFighting, eqResidual, fitCurve, makeEqBank, roughness, scoreAutoEqResult, screenEqCandidate } from './public/eq.mjs';
import { correctedCurve, filterResponse, residualStats } from './public/autoeq.mjs';
import { encodeRecord, phoneStems } from './build-squig.mjs';

const read = async (name) => {
  try {
    return await readFile(new URL(`./data/${name}`, import.meta.url));
  } catch {
    console.error(`data/${name} is missing — run "node server.mjs" once to download the catalogue, then re-run this test`);
    process.exit(1);
  }
};

const bin = await read('graph-data.bin');
const buf = bin.buffer.slice(bin.byteOffset, bin.byteOffset + bin.byteLength);
const index = JSON.parse((await read('graph-data.index.json')).toString('utf8'));

const catalog = [];
for (const [cat, sources] of Object.entries(index))
  for (const [source, models] of Object.entries(sources))
    for (const [model, variants] of Object.entries(models))
      for (const [variant, [start, count]] of Object.entries(variants))
        catalog.push({ cat, source, model, variant, start, count });

const records = catalog.reduce((n, e) => n + e.count, 0);
console.log(`catalog ${catalog.length} variants / ${records} curves, ${buf.byteLength} bytes, ${buf.byteLength / 776} records`);
if (buf.byteLength !== records * 776) throw new Error('catalogue/record mismatch');

const curveOf = (e) => averageChannels(buf, Array.from({ length: e.count }, (_, i) => ({ idx: e.start + i })));
const ref = catalog.find((e) => e.model === 'SAMSUNG EO-IA500' && e.variant === '(Stock Tips)') ?? catalog.find((e) => e.cat === 'IE');

const r = anchor(curveOf(ref), 1000);
const self = scoreBand(r, r, 1000, 20000);
console.log('self-match rmse =', self.rmse, 'points =', self.points, '(must be 0)');
if (self.rmse !== 0) throw new Error('self match is not zero — decode/normalise is broken');

const [a, b] = bandIndices(1000, 20000);
console.log(`band 1k–20k -> indices ${a}..${b} (${b - a + 1} pts), ${FREQS[a].toFixed(1)}–${FREQS[b].toFixed(0)} Hz`);
if (FREQS[a] < 1000 || FREQS[b] < 20000) throw new Error('band index maths wrong');

const t0 = performance.now();
const scored = catalog
  .filter((e) => e.cat === 'IE' && !(e.model === ref.model && e.start === ref.start))
  .map((e) => ({ e, ...scoreBand(r, anchor(curveOf(e), 1000), 1000, 20000) }))
  .filter((s) => Number.isFinite(s.rmse))
  .sort((x, y) => x.rmse - y.rmse);
const ms = performance.now() - t0;

for (let i = 1; i < scored.length; i++)
  if (scored[i].rmse < scored[i - 1].rmse) throw new Error('not sorted');
if (!scored.every((s) => s.points === b - a + 1)) throw new Error('point count drift');

console.log(`scored ${scored.length} IE graphs in ${ms.toFixed(0)} ms`);
console.log(`reference: ${ref.model} ${ref.variant} [${ref.source}]`);
console.log('\n  rank   rmse    mean     max  model');
scored.slice(0, 10).forEach((s, i) =>
  console.log(`  ${String(i + 1).padStart(4)}  ${s.rmse.toFixed(3)}  ${(s.meanDev >= 0 ? '+' : '') + s.meanDev.toFixed(2)}  ${s.maxDev.toFixed(1).padStart(5)}  ${s.e.model} ${s.e.variant} [${s.e.source}]`));

const targetsRaw = await readFile(new URL('./data/targets.json', import.meta.url), 'utf8')
  .catch(() => readFile(new URL('./data/squig/targets.json', import.meta.url), 'utf8'))
  .catch(() => {
    console.error('no target curves in data/ — run "node server.mjs" once, then re-run this test');
    process.exit(1);
  });
const targets = JSON.parse(targetsRaw);
const diamond = targets.targets.find((t) => t.name === 'PEQdB Diamond');
if (!diamond) throw new Error('PEQdB Diamond target missing — the peqdb default reference would fall back');
const flatLine = targets.targets.find((t) => t.name === 'Flat Line');
if (!flatLine || flatLine.grid.length !== N) throw new Error('Flat Line target missing');
const flatGrid = anchor(parseCurveText(flatLine.grid.map((row) => `${row.f} ${row.v}`).join('\n')).grid, 1000);
if (flatGrid.some((v) => Math.abs(v) > 1e-6)) throw new Error('Flat Line is not flat');
console.log(`Flat Line target: ${flatLine.grid.length} points, max |dB| ${Math.max(...flatGrid.map(Math.abs)).toFixed(6)}`);
const diamondText = diamond.grid.map((row) => `${row.f} ${row.v}`).join('\n');
const diamondRef = anchor(parseCurveText(diamondText).grid, 1000);
const vsDiamond = catalog
  .filter((e) => e.cat === 'IE')
  .map((e) => ({ e, ...scoreBand(diamondRef, anchor(curveOf(e), 1000), 1000, 20000) }))
  .filter((s) => Number.isFinite(s.rmse))
  .sort((x, y) => x.rmse - y.rmse);
if (!vsDiamond.length) throw new Error('no IE graph scored against the Diamond target');
for (let i = 1; i < vsDiamond.length; i++)
  if (vsDiamond[i].rmse < vsDiamond[i - 1].rmse) throw new Error('Diamond ranking not sorted');
console.log(`Diamond default: ${vsDiamond.length} IE graphs scored, best ${vsDiamond[0].e.model} ${vsDiamond[0].e.variant} at ${vsDiamond[0].rmse.toFixed(3)} dB`);

const flatRef = new Float32Array(N);
const cand = anchor(curveOf(vsDiamond[0].e), 1000);
const shifted = Float32Array.from(cand, (v, k) => v - diamondRef[k]);
const plain = scoreBand(diamondRef, cand, 1000, 20000);
const relative = scoreBand(flatRef, shifted, 1000, 20000);
if (Math.abs(plain.rmse - relative.rmse) > 1e-6) throw new Error('Diamond-relative shift changed the score');
console.log(`Diamond-relative invariance: ${plain.rmse.toFixed(3)} dB -> ${relative.rmse.toFixed(3)} dB`);

const txt = ['20;0', '100;-2', '1000;0', '3000;4', '8000;-3', '20000;-9'].join('\n');
const parsed = parseCurveText(txt);
console.log(`\nparser: ${parsed.points} rows -> grid ${parsed.grid.length} pts, coverage ${parsed.coverage.join('–')} Hz`);
if (Math.abs(parsed.grid[0]) > 0.001) throw new Error('parser clamp wrong at 20 Hz');
if (parsed.grid.length !== N) throw new Error('parser grid size wrong');

const [ea, eb] = bandIndices(2000, 20000);
const eqBank = makeEqBank(ea, eb);
const eqN = eb - ea + 1;
const bump = (width) => Float64Array.from({ length: eqN }, (_, i) => 3 * Math.exp(-0.5 * ((i - eqN / 2) / width) ** 2));
const broadFit = eqResidual(bump(20), eqBank);
const combFit = eqResidual(Float64Array.from({ length: eqN }, (_, i) => (i % 8 < 2 ? 3 : 0)), eqBank);
const spikeFit = eqResidual(bump(1.2), eqBank);
const flatFit = eqResidual(new Float64Array(eqN), eqBank);
const hugeFit = eqResidual(Float64Array.from({ length: eqN }, () => 20), eqBank);
const deepFit = eqResidual(Float64Array.from({ length: eqN }, () => -20), eqBank);
console.log(`EQ fit: broad ${broadFit.rms.toFixed(3)} dB, comb ${combFit.rms.toFixed(3)} dB, spike peak ${spikeFit.maxDev.toFixed(2)} dB, flat ${flatFit.rms}`);
if (flatFit.rms !== 0) throw new Error('flat deviation should fit to zero');
if (flatFit.p90 !== 0 || flatFit.frac1 !== 0) throw new Error('flat deviation should have no tail');
if (broadFit.rms > 0.5) throw new Error('broad bump should fit within 0.5 dB');
if (combFit.rms <= broadFit.rms + 0.2) throw new Error('comb should leave more residual than a broad bump');
if (spikeFit.maxDev < 2) throw new Error('narrow spike should leave a peak residual');
if (hugeFit.maxGain > 9.0001) throw new Error('cut limit not applied');
if (deepFit.maxBoost > 3.0001) throw new Error('boost limit not applied');
if (!(combFit.p90 > broadFit.p90)) throw new Error('comb should have a worse tail than a broad bump');
if (deepFit.frac1 !== 1) throw new Error('20 dB boost deficit should leave the whole band over 1 dB');
if (hugeFit.maxCut < 8.9 || hugeFit.maxBoost !== 0) throw new Error('cut limit not reported');
if (deepFit.maxBoost < 2.9 || deepFit.maxCut !== 0) throw new Error('boost fit should not cut');
const spikeScore = 0.5 * spikeFit.rms + 0.5 * spikeFit.p90;
const broadScore = 0.5 * broadFit.rms + 0.5 * broadFit.p90;
if (!(spikeScore > broadScore)) throw new Error('peak-aware score should rank a spike below a broad bump');
const bumpRaw = bump(20);
const correction = fitCurve(broadFit.filters, ea, eb);
let correctedSse = 0;
for (let i = 0; i < eqN; i++) { const v = bumpRaw[i] + correction[ea + i]; correctedSse += v * v; }
const correctedRms = Math.sqrt(correctedSse / eqN);
if (!(correctedRms < 0.5)) throw new Error('fitCurve should reconstruct the fitted residual');
console.log(`EQ tail: broad p90 ${broadFit.p90.toFixed(2)} dB, comb p90 ${combFit.p90.toFixed(2)} dB, spike p90 ${spikeFit.p90.toFixed(2)} dB, corrected ${correctedRms.toFixed(3)} dB`);

const smoothDev = Float64Array.from({ length: N }, (_, k) => Math.sin(k / 40) * 2);
const jaggedDev = Float64Array.from({ length: N }, (_, k) => (k % 2 ? 1 : -1) * 2);
const rSmooth = roughness(smoothDev, ea, eb);
const rJagged = roughness(jaggedDev, ea, eb);
console.log(`roughness: smooth ${rSmooth.toFixed(3)} dB, jagged ${rJagged.toFixed(3)} dB`);
if (!(rSmooth < rJagged)) throw new Error('roughness should rank smooth below jagged');

const pkCentre = filterResponse('PK', 1000, 6, 1, 1000);
const pkCut = filterResponse('PK', 1000, -6, 1, 1000);
if (Math.abs(pkCentre - 6) > 0.05 || Math.abs(pkCut + 6) > 0.05) throw new Error('PK response at centre should equal its gain');
const autoCurve = correctedCurve(new Float32Array(N), [{ type: 'PK', f0: 1000, gain: 6, q: 1 }], 0);
const [aa, ab] = bandIndices(200, 2000);
const autoStats = residualStats(new Float32Array(N), autoCurve, aa, ab);
if (!(autoStats.rms > 0.5 && autoStats.p90 > 0.5)) throw new Error('AutoEQ response should leave a residual bump');
console.log(`AutoEQ biquad: PK 1k +6 -> ${pkCentre.toFixed(3)} dB at centre, residual ${autoStats.rms.toFixed(2)} dB over 200–2k`);

const synth = new Float64Array(N);
for (let k = 0; k < N; k++) synth[k] = Math.sin(k / 21) * 18 - Math.cos(k / 85) * 24;
const record = encodeRecord(Float64Array.from(synth, Number));
const view = record.buffer.slice(record.byteOffset, record.byteOffset + record.byteLength);
const roundTrip = decodeCurve(view, 0);
let worstEnc = 0;
for (let k = 0; k < N; k++) worstEnc = Math.max(worstEnc, Math.abs(roundTrip[k] - synth[k]));
console.log(`\nsquig record encode/decode roundtrip worst error = ${worstEnc.toFixed(4)} dB`);
if (worstEnc > 0.02) throw new Error('squig record quantisation exceeded 0.02 dB');

const stemCases = [
  { phone: { name: 'Timeless', file: 'Timeless' }, want: [['Timeless', 'Timeless']] },
  {
    phone: { name: 'ComfoBuds Mini', file: ['ANC', 'Norm'], suffix: ['(ANC on)', '(ANC off)'] },
    want: [['ANC', 'ComfoBuds Mini (ANC on)'], ['Norm', 'ComfoBuds Mini (ANC off)']],
  },
  {
    phone: { name: 'MADOO', file: ['MADOO 7k', 'MADOO 9k'], prefix: 'MADOO' },
    want: [['MADOO 7k', 'MADOO 7k'], ['MADOO 9k', 'MADOO 9k']],
  },
  { phone: { name: 'Martilo', file: ['Martilo', 'Martilo (Foam)'] }, want: [['Martilo', 'Martilo'], ['Martilo (Foam)', 'Martilo (Foam)']] },
];
for (const { phone, want } of stemCases) {
  const got = phoneStems(phone).map((s) => [s.stem, s.name]);
  if (JSON.stringify(got) !== JSON.stringify(want)) throw new Error(`phoneStems mismatch: ${JSON.stringify(got)} != ${JSON.stringify(want)}`);
}
console.log(`phoneStems: ${stemCases.length} schema shapes expanded correctly`);

const tiltDev = Float64Array.from({ length: eqN }, (_, i) => (6 * i) / (eqN - 1));
const tiltScreen = screenEqCandidate(tiltDev, eqBank, { from: ea });
const tiltNaive = eqResidual(tiltDev, eqBank, { bands: 8, boost: 12, cut: 14, from: ea });
const tiltNaiveScore = 0.5 * tiltNaive.rms + 0.5 * tiltNaive.p90;
if (Math.abs(tiltScreen.mean - 3) > 1e-9) throw new Error('screenEqCandidate should report the pre-centering mean');
if (Math.abs(tiltScreen.score - (0.5 * tiltScreen.rms + 0.5 * tiltScreen.p90)) > 1e-12)
  throw new Error('screenEqCandidate score should be 0.5*rms + 0.5*p90');
if (tiltScreen.bands < 1) throw new Error('screenEqCandidate should use its band budget on a broad tilt');
if (!(tiltScreen.score < 0.6)) throw new Error(`broad 6 dB tilt should screen as a good candidate (got ${tiltScreen.score.toFixed(3)})`);
if (!(tiltScreen.score < tiltNaiveScore)) throw new Error('centering should improve the broad-tilt score');
console.log(`screen: broad 6 dB tilt mean ${tiltScreen.mean.toFixed(2)} dB -> ${tiltScreen.bands} bands, score ${tiltScreen.score.toFixed(3)} dB (uncentred ${tiltNaiveScore.toFixed(3)} dB)`);

const fightingFilters = [
  { type: 'PK', f0: 5743, gain: 13.4, q: 4.0 },
  { type: 'PK', f0: 5748, gain: -11.6, q: 4.0 },
];
const fought = detectFilterFighting(fightingFilters);
if (fought.fightPairs.length !== 1) throw new Error('a near-coincident opposing PK pair should flag exactly one fight');
if (!(fought.fightScore > 2.5)) throw new Error('opposing +13.4 / -11.6 dB at the same frequency should fight hard');
const separated = detectFilterFighting([{ type: 'PK', f0: 100, gain: 4, q: 1 }, { type: 'PK', f0: 5748, gain: -4, q: 1 }]);
if (separated.fightPairs.length !== 0 || separated.fightScore !== 0)
  throw new Error('well-separated opposing filters should not fight');
const sameSign = detectFilterFighting([{ type: 'PK', f0: 5743, gain: 4, q: 4 }, { type: 'PK', f0: 5748, gain: 3, q: 4 }]);
if (sameSign.fightPairs.length !== 0 || sameSign.fightScore !== 0) throw new Error('same-sign neighbours should not fight');
console.log(`fighting: 5743 Hz +13.4 / 5748 Hz -11.6 Q4 -> ${fought.fightPairs.length} pair, score ${fought.fightScore.toFixed(2)}; separated -> ${separated.fightScore}`);

const scoreRef = new Float32Array(N);
for (let k = 0; k < N; k++) scoreRef[k] = Math.sin(Math.log2(FREQS[k]) * 2) * 2.5;
const cleanFilters = [
  { type: 'PK', f0: 120, gain: 4.5, q: 0.9 },
  { type: 'PK', f0: 3000, gain: -5.5, q: 1.6 },
  { type: 'PK', f0: 9000, gain: 2.5, q: 1.2 },
];
const cleanResponse = correctedCurve(new Float32Array(N), cleanFilters, 1.2);
const cleanSrc = Float32Array.from(scoreRef, (v, k) => v - cleanResponse[k]);
const cleanFit = scoreAutoEqResult({ ref: scoreRef, src: cleanSrc, filters: cleanFilters, amp: 1.2, cat: 'OE' });
const fightingFit = scoreAutoEqResult({ ref: scoreRef, src: scoreRef, filters: fightingFilters, cat: 'OE' });
if (!(cleanFit.rms < 1e-3)) throw new Error('the compensated LCD-5-like fit should reconstruct the reference');
if (cleanFit.sanity.penalty !== 0) throw new Error('a clean moderate-Q fit should carry no sanity penalty');
if (fightingFit.sanity.fightPairs.length !== 1) throw new Error('the JT7-like fit should expose its fighting pair');
if (!(cleanFit.score < fightingFit.score)) throw new Error('oe-sanity must rank the clean fit below the fighting fit');
if (!(fightingFit.score > 1)) throw new Error('fighting filters should score badly even when the response nearly cancels');
if (Math.abs(fightingFit.maxBoost - 13.4) > 1e-9 || Math.abs(fightingFit.maxCut - 11.6) > 1e-9 || fightingFit.maxQ !== 4)
  throw new Error('maxBoost / maxCut / maxQ should describe the filter set');
const oeSanityExpected = 0.55 * fightingFit.weightedRms + 0.25 * fightingFit.p90 + 0.2 * fightingFit.sanity.penalty;
if (Math.abs(fightingFit.score - oeSanityExpected) > 1e-9) throw new Error('oe-sanity weighting drifted');
const oeSmoothFit = scoreAutoEqResult({ ref: scoreRef, src: scoreRef, filters: fightingFilters, bias: 'oe-smooth' });
const oeSmoothExpected = 0.5 * oeSmoothFit.weightedRms + 0.3 * oeSmoothFit.p90 + 0.2 * oeSmoothFit.rough + 0.25 * oeSmoothFit.sanity.penalty;
if (Math.abs(oeSmoothFit.score - oeSmoothExpected) > 1e-9) throw new Error('oe-smooth weighting drifted');
const ieCatFit = scoreAutoEqResult({ ref: scoreRef, src: scoreRef, filters: fightingFilters, cat: 'IE' });
if (ieCatFit.weightedRms !== ieCatFit.rms) throw new Error('only OE fits should treble-weight the RMS');
if (!(cleanFit.rmsMid >= 0 && cleanFit.rmsHi >= 0 && Number.isFinite(cleanFit.rmsMid))) throw new Error('mid / treble split is not reported');
console.log(`oe-sanity: clean ${cleanFit.score.toFixed(3)} < fighting ${fightingFit.score.toFixed(3)} (penalty ${fightingFit.sanity.penalty.toFixed(2)} = boost ${fightingFit.sanity.excessBoost.toFixed(2)} + narrow ${fightingFit.sanity.narrowBoost.toFixed(2)} + fight ${fightingFit.sanity.fightScore.toFixed(2)})`);

const screenSmoothDev = Float64Array.from({ length: N }, (_, k) => Math.sin(k / 40) * 2);
const screenJaggedDev = Float64Array.from({ length: N }, (_, k) => (k % 2 ? 1 : -1) * 2);
const ieSmoothFit = scoreAutoEqResult({ ref: scoreRef, src: Float32Array.from(scoreRef, (v, k) => v + screenSmoothDev[k]), filters: [], bias: 'ie-smooth' });
const ieJaggedFit = scoreAutoEqResult({ ref: scoreRef, src: Float32Array.from(scoreRef, (v, k) => v + screenJaggedDev[k]), filters: [], bias: 'ie-smooth' });
if (!(ieJaggedFit.rough > 2 * ieSmoothFit.rough)) throw new Error('roughness should separate combed from smooth residuals');
if (!(ieJaggedFit.score > ieSmoothFit.score)) throw new Error('ie-smooth should penalise a rough residual');
const ieSmoothExpected = 0.45 * ieJaggedFit.rms + 0.3 * ieJaggedFit.p90 + 0.25 * ieJaggedFit.rough + 0.35 * ieJaggedFit.sanity.penalty;
if (Math.abs(ieJaggedFit.score - ieSmoothExpected) > 1e-9) throw new Error('ie-smooth weighting drifted');
console.log(`ie-smooth: rough ${ieJaggedFit.rough.toFixed(2)} dB -> score ${ieJaggedFit.score.toFixed(3)} vs smooth ${ieSmoothFit.rough.toFixed(2)} dB -> ${ieSmoothFit.score.toFixed(3)}`);

const autoEqBin = fileURLToPath(new URL('./bin/autoeq', import.meta.url));
if (existsSync(autoEqBin)) {
  const cliRef = new Float32Array(N);
  const cliSrc = new Float32Array(N);
  for (let k = 0; k < N; k++) {
    const lf = Math.log2(FREQS[k] / 1000);
    cliRef[k] = -3 * Math.exp(-0.5 * (lf / 1.4) ** 2) + 5 * Math.exp(-0.5 * ((lf - 1.9) / 0.35) ** 2) - 2 * Math.exp(-0.5 * ((lf - 2.6) / 0.8) ** 2);
    cliSrc[k] = cliRef[k] - 5 * Math.exp(-0.5 * ((lf + 1.6) / 1.0) ** 2) + 6 * Math.exp(-0.5 * ((lf - 1.6) / 0.4) ** 2) - 4 * Math.exp(-0.5 * ((lf - 2.4) / 0.5) ** 2) + 1.5 * Math.sin(lf * 2.5);
  }
  const runCli = (count) => {
    const input = Buffer.alloc(384 * 4 * 2);
    for (let k = 0; k < N; k++) {
      input.writeFloatLE(cliRef[k], k * 4);
      input.writeFloatLE(cliSrc[k], 384 * 4 + k * 4);
    }
    const t0 = performance.now();
    const proc = spawnSync(autoEqBin, ['o', String(count), '2000'], { input, maxBuffer: 1 << 20 });
    const ms = performance.now() - t0;
    if (proc.status !== 0) throw new Error(`autoeq ${count} filters exited ${proc.status}: ${proc.stderr}`);
    const lines = proc.stdout.toString().trim().split('\n').filter(Boolean);
    const [amp, max] = lines[0].trim().split(/\s+/).map(Number);
    if (!Number.isFinite(amp) || !Number.isFinite(max)) throw new Error(`autoeq ${count} filters printed an invalid header`);
    const filters = lines.slice(1).map((line) => {
      const [type, f0, gain, q] = line.trim().split(/\s+/);
      return { type, f0: Number(f0), gain: Number(gain), q: Number(q) };
    });
    if (filters.length !== count) throw new Error(`autoeq asked for ${count} filters, returned ${filters.length}`);
    if (!filters.every((f) => Number.isFinite(f.f0) && Number.isFinite(f.gain) && Number.isFinite(f.q)))
      throw new Error('autoeq returned a non-finite filter');
    return { count, ms, ...scoreAutoEqResult({ ref: cliRef, src: cliSrc, filters, amp, cat: 'OE' }) };
  };
  const ten = runCli(10);
  const twenty = runCli(20);
  for (const run of [ten, twenty]) {
    if (!Number.isFinite(run.score) || !Number.isFinite(run.weightedRms) || !Number.isFinite(run.sanity.penalty))
      throw new Error(`autoeq ${run.count}-filter result did not score cleanly`);
    if (!(run.score < 2)) throw new Error(`autoeq ${run.count}-filter fit scored too badly (${run.score.toFixed(3)})`);
  }
  if (!(twenty.rms <= ten.rms + 0.15)) throw new Error('20 AutoEQ filters should not fit clearly worse than 10');
  console.log(`autoeq CLI: 10 filters ${ten.ms.toFixed(0)} ms -> score ${ten.score.toFixed(3)} (rms ${ten.rms.toFixed(3)}), 20 filters ${twenty.ms.toFixed(0)} ms -> score ${twenty.score.toFixed(3)} (rms ${twenty.rms.toFixed(3)}, maxQ ${twenty.maxQ.toFixed(2)})`);
} else {
  console.log('autoeq CLI: bin/autoeq not built — skipped (run "npm run build:autoeq")');
}

console.log('\nOK — decode, normalise, band, scoring, EQ fit, peak-aware score, AutoEQ biquad, sorting, parser, Diamond default, Flat Line, squig encoding and phone-book variants all verified');
