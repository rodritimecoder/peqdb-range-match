import {
  FREQS,
  N,
  F_MIN,
  F_MAX,
  anchor,
  averageChannels,
  bandIndices,
  levelAt,
  parseCurveText,
  scoreBand,
} from './core.mjs';
import {
  makeEqBank,
  eqResidual,
  screenEqCandidate,
  scoreAutoEqResult,
  roughness,
} from './eq.mjs';
import { correctedCurve, residualStats } from './autoeq.mjs';

const $ = (id) => document.getElementById(id);
const DEFAULT_TARGET = 'PEQdB Diamond';
const SMOOTH = { 'ie-smooth': 'i', 'oe-smooth': 'o', 'oe-sanity': 'x' };
const BIAS_LABEL = { 'ie-smooth': 'IE SMOOTH', 'oe-smooth': 'OE SMOOTH', 'oe-sanity': 'OE SANITY' };
const TOGGLE_IDS = new Set([
  'tab-peqdb', 'tab-squig',
  'cat-ie', 'cat-oe', 'cat-both',
  'mode-closest', 'mode-eq10', 'mode-eq20',
  'bias-ie-smooth', 'bias-oe-sanity', 'bias-oe-smooth',
  'group-toggle', 'flat',
  'dock-ranking', 'dock-peq', 'dock-pinned',
  'toggle-eq-overlay', 'toggle-target', 'toggle-top5', 'toggle-solo',
]);

const state = {
  ds: 'peqdb',
  cat: 'IE',
  mode: 'closest',
  bands: 10,
  bias: 'ie-smooth',
  biasUserSet: false,
  group: false,
  minN: 2,
  flattenDiamond: false,
  showTarget: true,
  showEqOverlay: true,
  showTop5: true,
  solo: false,
  refs: { peqdb: null, squig: null },
  ref: null,
  refPinnedId: null,
  index: null,
  buf: null,
  catalog: [],
  meta: null,
  results: [],
  full: [],
  groupedCount: 0,
  active: -1,
  activePinned: null,
  pinned: [],
  autoEq: null,
  autoeqAvailable: false,
  autoeqBusy: false,
  busy: false,
  queuedRun: false,
  hoverHz: null,
};

const peqdbStore = { loaded: false, buf: null, catalog: [], meta: null, index: null };
const squigStore = { loaded: false, loading: null, sites: [], entries: [], meta: null, buf: null };
const targetStore = { targets: [], loading: null, ready: false };
const curveCache = new WeakMap();
let runSeq = 0;

const FLAT_TARGET = {
  name: 'Flat Line',
  group: 'Baseline',
  kind: 'BOTH',
  grid: Array.from({ length: N }, (_, k) => ({ f: Number(FREQS[k].toFixed(2)), v: 0 })),
};

const TOKENS = { palette: [] };

function readTokens() {
  const cs = getComputedStyle(document.documentElement);
  const v = (name, fallback) => cs.getPropertyValue(name).trim() || fallback;
  TOKENS.ink900 = v('--ink-900', '#0e1118');
  TOKENS.ink800 = v('--ink-800', '#12131c');
  TOKENS.ink700 = v('--ink-700', '#181a26');
  TOKENS.ink600 = v('--ink-600', '#222433');
  TOKENS.rule = v('--rule', '#3a3b48');
  TOKENS.text = v('--text', '#e5e4eb');
  TOKENS.text2 = v('--text-2', '#b4b4c0');
  TOKENS.dim = v('--dim', '#8c8c98');
  TOKENS.paper = v('--paper', '#fef2da');
  TOKENS.coral = v('--coral', '#e17c51');
  TOKENS.blue = v('--blue', '#62a5ea');
  TOKENS.mint = v('--mint', '#6fcbbf');
  TOKENS.yellow = v('--yellow', '#f2c94c');
  TOKENS.pink = v('--pink', '#dd6b95');
  TOKENS.violet = v('--violet', '#7848f6');
  TOKENS.mono = v('--font-mono', 'ui-monospace, monospace').replace(/\s+/g, ' ');
  TOKENS.palette = [
    TOKENS.coral,
    TOKENS.blue,
    TOKENS.mint,
    TOKENS.yellow,
    TOKENS.pink,
    TOKENS.violet,
  ];
}

const clampF = (hz) => Math.min(F_MAX, Math.max(F_MIN, Number.isFinite(hz) ? hz : F_MIN));
const toSlider = (hz) => Math.round((1000 * Math.log(clampF(hz) / F_MIN)) / Math.log(F_MAX / F_MIN));
const fromSlider = (v) => F_MIN * Math.pow(F_MAX / F_MIN, Number(v) / 1000);
const fmtHz = (hz) => (hz >= 1000 ? `${(hz / 1000).toFixed(hz >= 10000 ? 0 : 1)}k` : `${Math.round(hz)}`);
const fmtDb = (v, digits = 2) => (Number.isFinite(v) ? `${v >= 0 ? '+' : ''}${v.toFixed(digits)}` : '—');
const fmtNum = (v, digits = 2) => (Number.isFinite(v) ? v.toFixed(digits) : '—');

function readAnchorHz() {
  return clampF(Number($('anchor').value) || 1000);
}

function readBand() {
  const lo = clampF(Number($('lo').value));
  const hi = clampF(Number($('hi').value));
  if (!(hi > lo)) return null;
  let a;
  let b;
  try {
    [a, b] = bandIndices(lo, hi);
  } catch {
    return null;
  }
  return { lo, hi, a, b, anchorHz: readAnchorHz(), top: Math.max(1, Math.min(500, Number($('top').value) || 50)) };
}

function bandOf(loHz, hiHz) {
  try {
    const [a, b] = bandIndices(clampF(loHz), clampF(hiHz));
    return { a, b };
  } catch {
    return null;
  }
}

const isSquig = () => state.ds === 'squig';
const targetList = () => targetStore.targets;
const hasDiamond = () => targetList().some((t) => t.name === DEFAULT_TARGET);
const defaultBiasFor = (cat) => (cat === 'IE' ? 'ie-smooth' : 'oe-sanity');

function label(entry) {
  const v = entry.variant && entry.variant !== '()' ? ` ${entry.variant}` : '';
  return `${entry.model}${v}`;
}

function ensureFlatTarget() {
  if (!targetStore.targets.some((t) => t.name === 'Flat Line')) targetStore.targets.push(FLAT_TARGET);
}

async function loadTargets() {
  if (targetStore.ready) return targetStore.targets;
  targetStore.loading ??= fetch('/api/targets')
    .then((r) => (r.ok ? r.json() : { targets: [] }))
    .then((body) => {
      targetStore.targets = body.targets ?? [];
      ensureFlatTarget();
      targetStore.ready = true;
      return targetStore.targets;
    })
    .catch(() => {
      targetStore.targets = [];
      ensureFlatTarget();
      targetStore.ready = true;
      return targetStore.targets;
    });
  return targetStore.loading;
}

function gridOfTarget(target) {
  if (!target._grid) {
    const text = target.grid.map((row) => `${row.f} ${row.v}`).join('\n');
    target._grid = parseCurveText(text).grid;
  }
  return target._grid;
}

function diamondGrid(anchorHz) {
  const target = targetList().find((t) => t.name === DEFAULT_TARGET);
  if (!target) return null;
  return anchor(gridOfTarget(target), anchorHz);
}

function shiftedCurve(grid, anchorHz, diamond) {
  const out = anchor(grid, anchorHz);
  if (diamond) for (let k = 0; k < N; k++) out[k] -= diamond[k];
  return out;
}

function currentRef() {
  if (!state.ref) return null;
  const anchorHz = readAnchorHz();
  const diamond = state.flattenDiamond ? diamondGrid(anchorHz) : null;
  return shiftedCurve(state.ref.grid, anchorHz, diamond);
}

function entryCurve(entry) {
  let curve = curveCache.get(entry);
  if (!curve) {
    const data = Array.from({ length: entry.count }, (_, i) => ({ idx: entry.start + i }));
    curve = averageChannels(state.buf, data);
    curveCache.set(entry, curve);
  }
  return curve;
}

function rowKey(row) {
  if (!row) return null;
  if (row.group) return `g:${row.group.key}`;
  return `${row.entry.ds}|${row.entry.start}|${row.entry.model}|${row.entry.variant}`;
}

function median(values) {
  const xs = values.filter(Number.isFinite).sort((x, y) => x - y);
  if (!xs.length) return NaN;
  return xs[Math.floor(xs.length / 2)];
}

function groupRows(rows) {
  const map = new Map();
  for (const row of rows) {
    const key = row.entry.model.toUpperCase().replace(/\s+/g, ' ').trim();
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(row);
  }
  const out = [];
  for (const [key, group] of map) {
    if (group.length < state.minN) continue;
    const sorted = [...group].sort((x, y) => x.score - y.score);
    const rep = sorted[Math.floor(sorted.length / 2)];
    const screen = rep.screen
      ? {
          ...rep.screen,
          rms: median(group.map((r) => r.screen?.rms)),
          p90: median(group.map((r) => r.screen?.p90)),
          rough: median(group.map((r) => r.screen?.rough)),
          score: median(group.map((r) => r.screen?.score)),
        }
      : null;
    out.push({
      ...rep,
      screen,
      score: median(group.map((r) => r.score)),
      rmse: median(group.map((r) => r.rmse)),
      meanDev: median(group.map((r) => r.meanDev)),
      maxDev: median(group.map((r) => r.maxDev)),
      rough: median(group.map((r) => r.rough)),
      group: { key, count: group.length, min: sorted[0].score, max: sorted[sorted.length - 1].score },
      autoEq: null,
    });
  }
  return out.sort((x, y) => x.score - y.score);
}

function currentRow() {
  if (state.activePinned) {
    const pinned = state.pinned.find((p) => p.id === state.activePinned);
    if (pinned) return pinnedRow(pinned);
  }
  if (state.active >= 0) return state.results[state.active] ?? null;
  return null;
}

function pinnedCurve(pinned) {
  const anchorHz = readAnchorHz();
  const diamond = state.flattenDiamond ? diamondGrid(anchorHz) : null;
  return shiftedCurve(pinned.grid, anchorHz, diamond);
}

function pinnedRow(pinned) {
  return {
    entry: {
      model: pinned.name,
      variant: '',
      source: 'local file',
      cat: pinned.cat ?? (state.cat === 'IE' ? 'IE' : 'OE'),
      start: -1,
      count: 1,
      ds: 'pinned',
    },
    curve: pinnedCurve(pinned),
    score: pinned.autoEq?.stats?.score ?? pinned.score ?? pinned.rawRms ?? null,
    autoEq: pinned.autoEq,
    eqStats: pinned.eqStats,
    screen: pinned.screen,
    pinned,
    group: null,
  };
}

function isToggleChip(node) {
  return TOGGLE_IDS.has(node.id) || Boolean(node.closest('.presets'));
}

function setActive(node, on) {
  if (!node) return;
  node.classList.toggle('is-active', Boolean(on));
  if (isToggleChip(node)) node.setAttribute('aria-pressed', on ? 'true' : 'false');
}

function syncAllPressed() {
  for (const id of TOGGLE_IDS) {
    const node = $(id);
    if (node) node.setAttribute('aria-pressed', node.classList.contains('is-active') ? 'true' : 'false');
  }
  document.querySelectorAll('.presets .ctl').forEach((node) => {
    node.setAttribute('aria-pressed', node.classList.contains('is-active') ? 'true' : 'false');
  });
}

function on(node, handler) {
  if (!node) return;
  node.addEventListener('click', (event) => {
    event.preventDefault();
    handler(event);
  });
}

function setLabel(node, text) {
  const labelEl = node?.querySelector('.ctl__label');
  if (labelEl) labelEl.textContent = text;
}

function syncCatUI() {
  setActive($('cat-ie'), state.cat === 'IE');
  setActive($('cat-oe'), state.cat === 'OE');
  setActive($('cat-both'), state.cat === 'BOTH');
}

function syncModeUI() {
  setActive($('mode-closest'), state.mode === 'closest');
  setActive($('mode-eq10'), state.mode === 'eq' && state.bands === 10);
  setActive($('mode-eq20'), state.mode === 'eq' && state.bands === 20);
  const off = state.mode === 'closest';
  const row = $('bias-row');
  if (row) {
    row.setAttribute('aria-disabled', String(off));
    row.style.opacity = off ? '0.5' : '';
    row.querySelectorAll('.ctl').forEach((chip) => {
      chip.classList.toggle('is-disabled', off);
      chip.setAttribute('aria-disabled', String(off));
    });
  }
}

function syncBiasUI() {
  setActive($('bias-ie-smooth'), state.bias === 'ie-smooth');
  setActive($('bias-oe-sanity'), state.bias === 'oe-sanity');
  setActive($('bias-oe-smooth'), state.bias === 'oe-smooth');
}

function syncGroupUI() {
  const chip = $('group-toggle');
  setLabel(chip, `GROUP MEDIAN: ${state.group ? 'ON' : 'OFF'}`);
  setActive(chip, state.group);
  const row = $('minNRow');
  if (row) row.style.display = state.group ? 'flex' : 'none';
  const minN = $('minN');
  if (minN) minN.value = String(state.minN);
}

function syncFlattenUI() {
  const chip = $('flat');
  const available = targetStore.ready ? hasDiamond() : true;
  if (!available) state.flattenDiamond = false;
  setLabel(chip, `DIAMOND REL: ${state.flattenDiamond ? 'ON' : 'OFF'}`);
  setActive(chip, state.flattenDiamond);
  chip.classList.toggle('is-disabled', !available);
  chip.setAttribute('aria-disabled', String(!available));
}

function syncOverlayUI() {
  setLabel($('toggle-eq-overlay'), `EQ CURVE: ${state.showEqOverlay ? 'ON' : 'OFF'}`);
  setActive($('toggle-eq-overlay'), state.showEqOverlay);
  setLabel($('toggle-target'), `TARGET: ${state.showTarget ? 'ON' : 'OFF'}`);
  setActive($('toggle-target'), state.showTarget);
  setLabel($('toggle-top5'), `TOP 5: ${state.showTop5 ? 'ON' : 'OFF'}`);
  setActive($('toggle-top5'), state.showTop5);
  setLabel($('toggle-solo'), `SOLO: ${state.solo ? 'ON' : 'OFF'}`);
  setActive($('toggle-solo'), state.solo);
}

function syncPresets() {
  const lo = Math.round(clampF(Number($('lo').value)));
  const hi = Math.round(clampF(Number($('hi').value)));
  document.querySelectorAll('.presets .ctl[data-lo]').forEach((chip) => {
    setActive(chip, Number(chip.dataset.lo) === lo && Number(chip.dataset.hi) === hi);
  });
}

function syncBandUI() {
  const lo = clampF(Number($('lo').value));
  const hi = clampF(Number($('hi').value));
  $('loR').value = String(toSlider(lo));
  $('hiR').value = String(toSlider(hi));
  syncPresets();
}

function syncPicked() {
  const picked = $('picked');
  if (!state.ref) {
    picked.textContent = 'no reference selected';
    picked.classList.add('empty');
    return;
  }
  picked.classList.remove('empty');
  const { entry } = state.ref;
  if (state.ref.kind === 'file') {
    const pts = state.ref.points ?? '';
    const cov = state.ref.coverage
      ? `${Math.round(state.ref.coverage[0])}–${Math.round(state.ref.coverage[1])} Hz`
      : '';
    picked.textContent = `${entry.model} — ${pts} points${cov ? `, ${cov}` : ''}`;
    return;
  }
  if (entry.display) {
    picked.textContent = entry.display;
    return;
  }
  picked.textContent = `${label(entry)} — ${entry.source} (${entry.cat})`;
}

function syncTargetSelect(name) {
  const sel = $('targetSel');
  if (!sel || !name) return;
  if ([...sel.options].some((opt) => opt.value === name)) sel.value = name;
}

function updateHint() {
  const parts = [];
  if (state.mode === 'eq') {
    parts.push(`EQ ${state.bands}B: JS pre-screen, then AutoEQ batch scored with ${BIAS_LABEL[state.bias] ?? state.bias}.`);
  } else {
    parts.push('Score = raw RMSE in dB across the band. Normalised to 0 dB at anchor.');
  }
  if (state.flattenDiamond) parts.push('Curves are relative to PEQdB Diamond.');
  if (state.ref?.coverage && state.ref.coverage[1] < Number($('hi').value)) {
    parts.push(`⚠ file stops at ${Math.round(state.ref.coverage[1])} Hz; the grid is flat above that.`);
  }
  $('hint').textContent = parts.join(' ');
}

function renderHead() {
  const eq = state.mode === 'eq';
  $('thead').innerHTML = eq
    ? '<tr><th style="width:34px">#</th><th style="width:74px">Score</th><th style="width:60px">RMS</th><th style="width:96px" title="mid-band RMS / worst 10% tail">2k-10k</th><th style="width:56px">&gt;1 dB</th><th style="width:86px" title="max boost / max Q">MaxBoost/Q</th><th style="width:48px">Fight</th><th>Model / variant</th><th style="width:150px">Source</th></tr>'
    : '<tr><th style="width:34px">#</th><th style="width:86px">RMSE dB</th><th style="width:70px">Δmean</th><th style="width:60px">max</th><th style="width:66px">Rough</th><th>Model / variant</th><th style="width:150px">Source</th></tr>';
}

function scoreCell(row, index, best, value, digits = 3) {
  const color = TOKENS.palette[index % TOKENS.palette.length];
  const pct = Number.isFinite(value) && best > 0 ? Math.min(100, (value / best) * 100) : 0;
  return `<td><span class="score">${fmtNum(value, digits)}</span><div class="bar"><i style="width:${pct}%;background:${color}"></i></div></td>`;
}

function nameCell(row, index) {
  const color = TOKENS.palette[index % TOKENS.palette.length];
  const name = row.group
    ? `${escapeHtml(row.entry.model)} <span class="src">· n=${row.group.count}</span>`
    : escapeHtml(label(row.entry));
  return `<td class="name"><span class="thumb" style="background:${color}"></span>${name}</td>`;
}

function sourceCell(row) {
  const source = row.group
    ? `${row.entry.source} · ${fmtNum(row.group.min)}–${fmtNum(row.group.max)}`
    : `${row.entry.source} · ${row.entry.cat}`;
  return `<td><span class="src">${escapeHtml(source)}</span></td>`;
}

function renderRows() {
  const tb = $('rows');
  tb.innerHTML = '';
  const eq = state.mode === 'eq';
  const best = state.results[0]?.score || 1;
  state.results.forEach((row, i) => {
    const tr = document.createElement('tr');
    tr.dataset.index = String(i);
    if (!state.activePinned && i === state.active) tr.classList.add('active');
    const aeq = row.autoEq?.stats ?? null;
    const screen = row.screen ?? null;
    const metric = eq
      ? [
          scoreCell(row, i, best, row.score),
          `<td>${aeq ? fmtNum(aeq.rms, 3) : screen ? fmtNum(screen.rms, 3) : '—'}</td>`,
          `<td>${aeq ? `${fmtNum(aeq.rmsMid)} / ${fmtNum(aeq.p90)}` : screen ? `— / ${fmtNum(screen.p90)}` : '—'}</td>`,
          `<td>${aeq ? `${(aeq.frac1 * 100).toFixed(0)}%` : screen ? `${(screen.frac1 * 100).toFixed(0)}%` : '—'}</td>`,
          `<td>${aeq ? `${fmtNum(aeq.maxBoost, 1)}/${fmtNum(aeq.maxQ, 1)}` : '—'}</td>`,
          `<td>${aeq ? aeq.sanity.fightPairs.length : '—'}</td>`,
        ].join('')
      : [
          scoreCell(row, i, best, row.score),
          `<td>${fmtDb(row.meanDev)}</td>`,
          `<td>${fmtNum(row.maxDev, 1)}</td>`,
          `<td>${fmtNum(row.rough)}</td>`,
        ].join('');
    tr.innerHTML = `<td>${i + 1}</td>${metric}${nameCell(row, i)}${sourceCell(row)}`;
    tr.addEventListener('click', () => selectRow(i));
    tb.appendChild(tr);
  });
  const active = currentRow();
  $('copy-peq').classList.toggle('is-disabled', !active?.autoEq?.filters?.length);
  $('copy-peq').setAttribute('aria-disabled', String(!active?.autoEq?.filters?.length));
}

function selectRow(index) {
  state.activePinned = null;
  state.active = index;
  state.autoEq = state.results[index]?.autoEq ?? null;
  highlightRow(index);
  renderPeqPanel();
  renderLegend();
  draw();
  const row = state.results[index];
  if (row && !row.autoEq) ensureRowAutoEq(row);
}

function pinnedColor(index) {
  return TOKENS.palette[(index + 2) % TOKENS.palette.length];
}

function renderPinnedList() {
  const wrap = $('pinned-list');
  wrap.innerHTML = '';
  for (const pinned of state.pinned) {
    const chip = document.createElement('span');
    chip.className = `ctl pinned-chip${pinned.overlay ? ' is-active' : ''}`;
    chip.setAttribute('role', 'button');
    chip.setAttribute('tabindex', '0');
    chip.setAttribute('aria-pressed', pinned.overlay ? 'true' : 'false');
    chip.dataset.id = pinned.id;
    chip.title = `${pinned.name} — click to toggle this curve on the plot`;
    const labelEl = document.createElement('span');
    labelEl.className = 'ctl__label';
    labelEl.textContent = pinned.name;
    chip.appendChild(labelEl);
    const ref = document.createElement('span');
    ref.className = 'src pin-act';
    ref.setAttribute('role', 'button');
    ref.setAttribute('tabindex', '0');
    ref.setAttribute('data-act', 'ref');
    ref.setAttribute('data-id', pinned.id);
    ref.style.marginLeft = '6px';
    ref.style.color = 'var(--coral)';
    ref.textContent = '[REF]';
    const x = document.createElement('span');
    x.className = 'src pin-act';
    x.setAttribute('role', 'button');
    x.setAttribute('tabindex', '0');
    x.setAttribute('data-act', 'remove');
    x.setAttribute('data-id', pinned.id);
    x.style.marginLeft = '6px';
    x.style.color = 'var(--pink)';
    x.textContent = '[x]';
    chip.append(ref, x);
    wrap.appendChild(chip);
  }
}

function pinnedMetrics(pinned, ref, band) {
  const curve = pinnedCurve(pinned);
  const raw = ref && band ? scoreBand(ref, curve, band.lo, band.hi).rmse : pinned.rawRms;
  const stats = pinned.autoEq?.stats ?? null;
  const modeScore = stats?.score ?? (state.mode === 'eq' ? pinned.screen?.score : null) ?? pinned.score ?? raw;
  return {
    raw,
    score: modeScore,
    mid: stats?.rmsMid,
    boost: stats?.maxBoost,
    q: stats?.maxQ,
    fight: stats?.sanity?.fightPairs?.length,
  };
}

function renderPinnedTable() {
  const wrap = $('pinned-table-body');
  wrap.innerHTML = '';
  if (!state.pinned.length) return;
  const ref = currentRef();
  const band = readBand();
  const table = document.createElement('table');
  const thead = document.createElement('thead');
  thead.innerHTML = '<tr><th>Name</th><th>Raw RMSE</th><th>Mode Score</th><th>2k-10k RMS</th><th>Max Boost</th><th>Max Q</th><th>Fight Pairs</th><th>Actions</th></tr>';
  const tbody = document.createElement('tbody');
  state.pinned.forEach((pinned, index) => {
    const m = pinnedMetrics(pinned, ref, band);
    const tr = document.createElement('tr');
    tr.dataset.id = pinned.id;
    const color = pinnedColor(index);
    const action = (act, text, color) =>
      `<span class="ctl" role="button" tabindex="0" data-act="${act}" data-id="${escapeAttr(pinned.id)}" style="min-height:20px;padding:0 4px;color:${color}"><span class="ctl__label">${text}</span></span>`;
    const actions = [
      action('overlay', pinned.overlay ? 'OVERLAY ON' : 'OVERLAY OFF', 'var(--blue)'),
      action('ref', 'SET REF', 'var(--coral)'),
      action('inspect', 'INSPECT PEQ', 'var(--yellow)'),
      action('remove', 'REMOVE', 'var(--pink)'),
    ].join(' ');
    tr.innerHTML = `<td class="name" title="${escapeAttr(pinned.name)}"><span class="thumb" style="background:${color}"></span>${escapeHtml(pinned.name)}</td>
      <td>${fmtNum(m.raw, 3)}</td>
      <td><span class="score">${fmtNum(m.score, 3)}</span></td>
      <td>${fmtNum(m.mid)}</td>
      <td>${fmtNum(m.boost, 1)}</td>
      <td>${fmtNum(m.q, 1)}</td>
      <td>${Number.isFinite(m.fight) ? m.fight : '—'}</td>
      <td>${actions}</td>`;
    tbody.appendChild(tr);
  });
  table.append(thead, tbody);
  wrap.appendChild(table);
}

function renderPeqPanel() {
  const body = $('peq-panel-body');
  body.innerHTML = '';
  const row = currentRow();
  if (!row) return;
  const head = document.createElement('div');
  head.innerHTML = `<span class="label">CURVE</span> <b>${escapeHtml(label(row.entry))}</b>`;
  body.appendChild(head);
  const autoEq = row.autoEq;
  if (autoEq) {
    const stats = autoEq.stats;
    const preamp = document.createElement('div');
    preamp.innerHTML = `<span class="label">PREAMP</span> <b>${fmtDb(autoEq.amp, 1)} dB</b>`;
    body.appendChild(preamp);
    const summary = document.createElement('div');
    summary.textContent = `RMS ${fmtNum(stats.rms)} dB · 2k-10k ${fmtNum(stats.rmsMid)} dB · p90 ${fmtNum(stats.p90)} dB · >1 dB ${(stats.frac1 * 100).toFixed(0)}% · rough ${fmtNum(stats.rough)} dB`;
    body.appendChild(summary);
    if (stats.sanity.fightPairs.length) {
      const fight = document.createElement('div');
      fight.className = 'picked';
      fight.style.borderColor = 'var(--pink)';
      fight.style.color = 'var(--pink)';
      const pairs = stats.sanity.fightPairs
        .map((pair) => `${Math.round(pair.a.f0)} Hz ${fmtDb(pair.a.gain, 1)} / ${Math.round(pair.b.f0)} Hz ${fmtDb(pair.b.gain, 1)} (${pair.oct.toFixed(2)} oct, penalty ${pair.penalty.toFixed(2)})`)
        .join(' · ');
      fight.textContent = `⚠ FILTER FIGHTING: ${pairs}`;
      body.appendChild(fight);
    }
    const table = document.createElement('table');
    const thead = document.createElement('thead');
    thead.innerHTML = '<tr><th>Type</th><th>Freq Hz</th><th>Gain dB</th><th>Q</th></tr>';
    const tbody = document.createElement('tbody');
    [...autoEq.filters].sort((a, b) => a.f0 - b.f0).forEach((filter) => {
      const tr = document.createElement('tr');
      tr.innerHTML = `<td>${escapeHtml(filter.type)}</td><td>${Math.round(filter.f0)}</td><td>${fmtDb(filter.gain, 1)}</td><td>${fmtNum(filter.q, 2)}</td>`;
      tbody.appendChild(tr);
    });
    table.append(thead, tbody);
    body.appendChild(table);
    return;
  }
  const note = document.createElement('div');
  if (row.busy) note.textContent = 'solving AutoEQ…';
  else if (!state.autoeqAvailable) note.textContent = 'AutoEQ unavailable — build bin/autoeq (npm run build:autoeq) to inspect EqualizerAPO filters.';
  else note.textContent = 'No AutoEQ result yet for this curve — it is being solved on demand.';
  body.appendChild(note);
  if (row.screen) {
    const js = document.createElement('div');
    js.textContent = `Stage-1 JS pre-screen: RMS ${fmtNum(row.screen.rms)} dB · p90 ${fmtNum(row.screen.p90)} dB · ${row.screen.bands ?? 0} bands · score ${fmtNum(row.screen.score)} (estimate, not APO filters)`;
    body.appendChild(js);
  }
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function escapeAttr(value) {
  return escapeHtml(value).replace(/'/g, '&#39;');
}

function renderLegend() {
  const parts = [];
  if (state.ref && state.showTarget) {
    parts.push(`<span><i style="background:${TOKENS.text}"></i>reference — ${escapeHtml(label(state.ref.entry))}${state.flattenDiamond ? ' (Diamond-relative)' : ''}</span>`);
  }
  const active = currentRow();
  const soloedRow = state.solo && !state.activePinned ? state.active : -1;
  const itemClass = (soloed) => `legend__item${soloed ? ' is-active' : state.solo ? ' is-dimmed' : ''}`;
  const rowIndices = state.results.slice(0, 5).map((_, i) => i);
  if (state.active >= 0 && !rowIndices.includes(state.active)) rowIndices.push(state.active);
  for (const idx of rowIndices) {
    const row = state.results[idx];
    if (!row) continue;
    const color = TOKENS.palette[idx % TOKENS.palette.length];
    const name = escapeHtml(row.group ? `${row.entry.model} median` : label(row.entry));
    parts.push(`<span class="${itemClass(soloedRow === idx)}" role="button" tabindex="0" data-row="${idx}" title="Click to solo / unsolo"><i style="background:${color}"></i>${name} ${fmtNum(row.score)}</span>`);
  }
  if (active?.autoEq && state.showEqOverlay) {
    parts.push(`<span><i style="background:${TOKENS.yellow}"></i>AutoEQ ${active.autoEq.filters.length}f ${fmtNum(active.autoEq.stats.rms)}</span>`);
  }
  const pinnedIndices = [];
  state.pinned.forEach((p, index) => {
    if (p.overlay) pinnedIndices.push(index);
  });
  if (state.activePinned && !pinnedIndices.some((index) => state.pinned[index].id === state.activePinned)) {
    const index = state.pinned.findIndex((p) => p.id === state.activePinned);
    if (index >= 0) pinnedIndices.push(index);
  }
  for (const index of pinnedIndices) {
    const p = state.pinned[index];
    const soloed = state.solo && state.activePinned === p.id;
    parts.push(`<span class="${itemClass(soloed)}" role="button" tabindex="0" data-pinned="${escapeAttr(p.id)}" title="Click to solo / unsolo"><i style="background:${pinnedColor(index)}"></i>${escapeHtml(p.name)}${p.autoEq && state.showEqOverlay ? ' · EQ' : ''}</span>`);
  }
  $('legend').innerHTML = parts.join('');
  renderFit(active);
}

function renderFit(active) {
  const el = $('fitline');
  if (active?.autoEq) {
    const stats = active.autoEq.stats;
    const filters = [...active.autoEq.filters].sort((a, b) => a.f0 - b.f0);
    const parts = filters.map((f) => `${f.type} ${fmtHz(f.f0)} ${fmtDb(f.gain, 1)} Q${f.q.toFixed(1)}`);
    el.innerHTML = `<b>fit</b> ${filters.length} filters · ${BIAS_LABEL[state.bias] ?? state.bias} · ${parts.join(' · ')}`;
    return;
  }
  if (active?.screen) {
    el.innerHTML = `<b>JS screen</b> p90 ${fmtNum(active.screen.p90)} dB · score ${fmtNum(active.screen.score)} dB · ${active.screen.bands ?? 0} bands (no AutoEQ)`;
    return;
  }
  el.innerHTML = '';
}

function draw() {
  const canvas = $('plot');
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  const W = canvas.width;
  const H = canvas.height;
  const pad = { l: 60, r: 16, t: 16, b: 30 };
  const lo = clampF(Number($('lo').value));
  const hi = clampF(Number($('hi').value));
  const band = bandOf(lo, hi);
  const anchorHz = readAnchorHz();
  const diamond = state.flattenDiamond ? diamondGrid(anchorHz) : null;
  const ref = state.ref ? currentRef() : null;
  const active = currentRow();
  const soloPinned = state.solo && active?.pinned ? active.pinned : null;
  const top = state.solo ? [] : state.showTop5 ? state.results.slice(0, 5) : [];
  const shown = state.solo
    ? active && !active.pinned ? [active] : []
    : active && !active.pinned && !top.includes(active) ? [...top, active] : top;
  const overlayPinned = state.solo
    ? []
    : state.pinned.filter((p) => p.overlay && p.id !== state.refPinnedId);
  const pinnedCurves = new Map();
  if (soloPinned) pinnedCurves.set(soloPinned.id, shiftedCurve(soloPinned.grid, anchorHz, diamond));
  for (const p of overlayPinned) pinnedCurves.set(p.id, shiftedCurve(p.grid, anchorHz, diamond));

  const curves = [];
  if (ref && state.showTarget) curves.push(ref);
  for (const row of shown) curves.push(row.curve);
  if (active?.autoEq && state.showEqOverlay) curves.push(active.autoEq.stats.corrected ?? correctedCurve(active.curve, active.autoEq.filters, active.autoEq.amp));
  for (const curve of pinnedCurves.values()) curves.push(curve);
  for (const p of overlayPinned) {
    if (p.autoEq && state.showEqOverlay) curves.push(p.autoEq.stats.corrected ?? correctedCurve(pinnedCurves.get(p.id), p.autoEq.filters, p.autoEq.amp));
  }

  let min = -5;
  let max = 5;
  if (band && curves.length) {
    min = Infinity;
    max = -Infinity;
    for (const ys of curves) {
      for (let k = band.a; k <= band.b; k++) {
        if (ys[k] < min) min = ys[k];
        if (ys[k] > max) max = ys[k];
      }
    }
    if (!Number.isFinite(min) || !Number.isFinite(max)) {
      min = -5;
      max = 5;
    }
    min = Math.floor(min - 1);
    max = Math.ceil(max + 1);
    if (max - min < 10) {
      const mid = (min + max) / 2;
      min = Math.floor(mid - 5);
      max = Math.ceil(mid + 5);
    }
  }

  const X = (hz) => pad.l + ((Math.log(clampF(hz)) - Math.log(F_MIN)) / (Math.log(F_MAX) - Math.log(F_MIN))) * (W - pad.l - pad.r);
  const Y = (db) => pad.t + ((max - db) / (max - min)) * (H - pad.t - pad.b);
  const px = (hz) => Math.round(X(hz)) + 0.5;
  const py = (db) => Math.round(Y(db)) + 0.5;

  ctx.clearRect(0, 0, W, H);
  ctx.fillStyle = TOKENS.ink900;
  ctx.fillRect(0, 0, W, H);

  if (band) {
    ctx.save();
    ctx.globalAlpha = 0.09;
    ctx.fillStyle = TOKENS.blue;
    ctx.fillRect(X(lo), pad.t, Math.max(0, X(hi) - X(lo)), H - pad.t - pad.b);
    ctx.restore();
  }

  ctx.save();
  ctx.beginPath();
  ctx.rect(pad.l, pad.t, W - pad.l - pad.r, H - pad.t - pad.b);
  ctx.clip();

  const xTicks = [20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000];
  const yTicks = [];
  for (let db = Math.ceil(min / 10) * 10; db <= max; db += 10) yTicks.push(db);

  ctx.lineWidth = 1;
  for (const f of xTicks) {
    ctx.strokeStyle = TOKENS.ink600;
    ctx.beginPath();
    ctx.moveTo(px(f), pad.t);
    ctx.lineTo(px(f), H - pad.b);
    ctx.stroke();
  }
  for (const db of yTicks) {
    ctx.strokeStyle = db === 0 ? TOKENS.rule : TOKENS.ink600;
    ctx.beginPath();
    ctx.moveTo(pad.l, py(db));
    ctx.lineTo(W - pad.r, py(db));
    ctx.stroke();
  }

  const stroke = (ys, color, width, dash, from = 0, to = N - 1) => {
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    ctx.setLineDash(dash || []);
    ctx.beginPath();
    for (let k = from; k <= to; k++) {
      const x = X(FREQS[k]);
      const y = Y(ys[k]);
      if (k === from) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();
    ctx.setLineDash([]);
  };

  [...shown].reverse().forEach((row) => {
    const index = state.results.indexOf(row);
    const color = TOKENS.palette[(index < 0 ? shown.indexOf(row) : index) % TOKENS.palette.length];
    const isActive = row === active;
    stroke(row.curve, color, isActive ? 3 : 1.8, []);
  });

  if (soloPinned) {
    const color = pinnedColor(state.pinned.indexOf(soloPinned));
    stroke(pinnedCurves.get(soloPinned.id), color, 3, []);
  }

  for (const p of overlayPinned) {
    const color = pinnedColor(state.pinned.indexOf(p));
    stroke(pinnedCurves.get(p.id), color, 1.5, []);
    if (p.autoEq && state.showEqOverlay) {
      stroke(p.autoEq.stats.corrected ?? correctedCurve(pinnedCurves.get(p.id), p.autoEq.filters, p.autoEq.amp), color, 2.2, [5, 4]);
    }
  }

  if (active?.autoEq && state.showEqOverlay) {
    const corrected = active.autoEq.stats.corrected ?? correctedCurve(active.curve, active.autoEq.filters, active.autoEq.amp);
    stroke(corrected, TOKENS.yellow, 2.4, [7, 5]);
  }

  if (ref && state.showTarget) stroke(ref, TOKENS.text, 3.4, []);

  if (state.hoverHz) {
    const hz = clampF(state.hoverHz);
    const focus = active?.curve ?? shown[0]?.curve ?? ref;
    const db = focus ? levelAt(focus, hz) : 0;
    const x = px(hz);
    const y = py(db);
    ctx.strokeStyle = TOKENS.dim;
    ctx.lineWidth = 1;
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(x, pad.t);
    ctx.lineTo(x, H - pad.b);
    ctx.moveTo(pad.l, y);
    ctx.lineTo(W - pad.r, y);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = TOKENS.yellow;
    ctx.fillRect(x - 3, y - 3, 6, 6);
  }
  ctx.restore();

  ctx.font = `20px ${TOKENS.mono}`;
  ctx.textBaseline = 'middle';
  ctx.fillStyle = TOKENS.dim;
  ctx.textAlign = 'center';
  for (const f of xTicks) ctx.fillText(fmtHz(f), X(f), H - pad.b + 14);
  ctx.textAlign = 'right';
  for (const db of yTicks) ctx.fillText(`${db}`, pad.l - 8, Y(db));
}

function updateHover(event) {
  const canvas = $('plot');
  const rect = canvas.getBoundingClientRect();
  const pad = { l: 60, r: 16, t: 16, b: 30 };
  const W = canvas.width;
  const x = ((event.clientX - rect.left) / rect.width) * W;
  if (x < pad.l || x > W - pad.r) {
    state.hoverHz = null;
    $('hover-readout').textContent = '— Hz · — dB';
    draw();
    return;
  }
  const ratio = (x - pad.l) / (W - pad.l - pad.r);
  const hz = clampF(F_MIN * Math.pow(F_MAX / F_MIN, ratio));
  state.hoverHz = hz;
  const active = currentRow();
  const focus = active?.curve ?? state.results[0]?.curve ?? (state.ref ? currentRef() : null);
  const db = focus ? levelAt(focus, hz) : 0;
  const ref = state.ref ? currentRef() : null;
  const delta = ref && focus ? db - levelAt(ref, hz) : 0;
  $('hover-readout').textContent = `${Math.round(hz)} Hz · ${fmtDb(db)} dB (Δref ${fmtDb(delta)} dB)`;
  draw();
}

function clearHover() {
  state.hoverHz = null;
  $('hover-readout').textContent = '— Hz · — dB';
  draw();
}

function hideMatches() {
  const box = $('matches');
  if (box) {
    box.innerHTML = '';
    box.style.display = 'none';
  }
}

function search(query) {
  const box = $('matches');
  if (!box) return;
  if (isSquig()) {
    hideMatches();
    return;
  }
  box.innerHTML = '';
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) {
    box.style.display = 'none';
    return;
  }
  const hits = [];
  for (const target of targetList()) {
    if (state.cat !== 'BOTH' && target.kind !== 'BOTH' && target.kind !== state.cat) continue;
    const hay = `${target.name} ${target.group} target`.toLowerCase();
    if (words.every((word) => hay.includes(word))) hits.push({ target });
  }
  for (const entry of state.catalog) {
    if (state.cat !== 'BOTH' && entry.cat !== state.cat) continue;
    const hay = `${entry.model} ${entry.variant} ${entry.source}`.toLowerCase();
    if (words.every((word) => hay.includes(word))) {
      hits.push(entry);
      if (hits.length >= 60) break;
    }
  }
  if (!hits.length) {
    const empty = document.createElement('div');
    empty.textContent = 'no match';
    empty.style.color = 'var(--dim)';
    box.appendChild(empty);
  } else {
    for (const hit of hits) {
      const row = document.createElement('div');
      const main = document.createElement('span');
      main.textContent = hit.target ? hit.target.name : label(hit);
      const src = document.createElement('span');
      src.className = 'src';
      src.textContent = hit.target
        ? ` · PEQdB target · ${hit.target.group} · ${hit.target.kind}`
        : ` · ${hit.source} · ${hit.cat}${hit.count > 1 ? ` · ${hit.count}ch` : ''}`;
      row.append(main, src);
      row.addEventListener('click', () => {
        if (hit.target) pickTarget(hit.target);
        else pickEntry(hit);
      });
      box.appendChild(row);
    }
  }
  box.style.display = 'block';
}

function pickEntry(entry) {
  state.ref = { kind: 'db', entry, grid: entryCurve(entry) };
  state.refPinnedId = null;
  state.refs[state.ds] = state.ref;
  syncPicked();
  updateHint();
  hideMatches();
  $('q').value = '';
  run();
}

function pickTarget(target, ds = state.ds) {
  const flat = target.name === 'Flat Line';
  const entry = {
    model: target.name,
    variant: '',
    source: `PEQdB target · ${target.group}`,
    cat: target.kind,
    start: -1,
    count: 1,
    ds: 'target',
    display: flat
      ? 'Flat Line — 0 dB baseline (both)'
      : `${target.name} — PEQdB ${target.group === target.name ? 'target' : target.group} (${target.kind})`,
  };
  state.ref = { kind: 'target', entry, grid: gridOfTarget(target) };
  state.refPinnedId = null;
  state.refs[ds] = state.ref;
  if (ds === state.ds) state.refs[state.ds] = state.ref;
  syncPicked();
  updateHint();
  if (isSquig()) syncTargetSelect(target.name);
  run();
}

async function applyTargetDefault(ds) {
  const targets = await loadTargets();
  const target = targets.find((t) => t.name === DEFAULT_TARGET)
    ?? targets.find((t) => t.name !== 'Flat Line')
    ?? targets[0];
  if (!target) {
    state.ref = null;
    state.refs[ds] = null;
    syncPicked();
    updateHint();
    return false;
  }
  pickTarget(target, ds);
  return true;
}

function togglePinnedOverlay(pinned) {
  pinned.overlay = !pinned.overlay;
  renderPinnedList();
  renderPinnedTable();
  draw();
}

function setPinnedRef(pinned) {
  state.ref = {
    kind: 'file',
    entry: {
      model: pinned.name,
      variant: '',
      source: 'local file',
      cat: pinned.cat ?? (state.cat === 'IE' ? 'IE' : 'OE'),
      start: -1,
      count: 1,
      ds: 'pinned',
    },
    grid: pinned.grid,
    coverage: pinned.coverage,
    points: pinned.points,
    pinnedId: pinned.id,
  };
  state.refPinnedId = pinned.id;
  state.refs[state.ds] = state.ref;
  syncPicked();
  updateHint();
  draw();
  run();
}

function removePinned(pinned) {
  state.pinned = state.pinned.filter((p) => p !== pinned);
  if (state.activePinned === pinned.id) state.activePinned = null;
  if (state.refPinnedId === pinned.id) {
    state.ref = null;
    state.refPinnedId = null;
    state.refs[state.ds] = null;
    syncPicked();
  }
  renderPinnedList();
  renderPinnedTable();
  renderPeqPanel();
  draw();
  if (state.ref) run();
}

async function addFiles(fileList) {
  const files = [...fileList];
  if (!files.length) return;
  const parsed = [];
  const errors = [];
  for (const file of files) {
    try {
      const text = await file.text();
      const curve = parseCurveText(text);
      parsed.push({ file, curve });
    } catch (err) {
      errors.push(`${file.name}: ${err.message}`);
    }
  }
  if (!parsed.length) {
    $('hint').textContent = `⚠ ${errors.join(' · ')}`;
    return;
  }
  for (const { file, curve } of parsed) {
    const name = file.name;
    const id = `pin:${name}`;
    const fields = {
      id,
      name,
      grid: curve.grid,
      coverage: curve.coverage,
      points: curve.points,
      overlay: true,
      autoEq: null,
      eqStats: null,
      rawRms: null,
      score: null,
      screen: null,
      cat: state.cat === 'IE' ? 'IE' : 'OE',
    };
    const existing = state.pinned.find((p) => p.name === name);
    if (existing) Object.assign(existing, fields, { id: existing.id });
    else state.pinned.push(fields);
    if (state.refPinnedId === id) {
      state.ref.grid = curve.grid;
      state.ref.coverage = curve.coverage;
      state.ref.points = curve.points;
    }
  }
  const hadRef = Boolean(state.ref);
  if (!hadRef && state.pinned.length) {
    const first = state.pinned[0];
    state.ref = {
      kind: 'file',
      entry: {
        model: first.name,
        variant: '',
        source: 'local file',
        cat: first.cat,
        start: -1,
        count: 1,
        ds: 'pinned',
      },
      grid: first.grid,
      coverage: first.coverage,
      points: first.points,
      pinnedId: first.id,
    };
    state.refPinnedId = first.id;
    state.refs[state.ds] = state.ref;
  }
  syncPicked();
  updateHint();
  if (errors.length) $('hint').textContent = `⚠ ${errors.join(' · ')}`;
  renderPinnedList();
  renderPinnedTable();
  run();
}

function smoothForBias(bias) {
  return SMOOTH[bias] ?? 'x';
}

async function postSingleAutoEq(ref, src, bias, filters) {
  const res = await fetch('/api/autoeq', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      dst: Array.from(ref),
      src: Array.from(src),
      smooth: smoothForBias(bias),
      filters,
      steps: 3000,
    }),
  });
  const body = await res.json().catch(() => ({}));
  if (res.status === 503) {
    state.autoeqAvailable = false;
    throw new Error(body.error ?? 'autoeq not built (503)');
  }
  if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
  return body;
}

async function postBatchAutoEq(ref, items, bias, bands) {
  const res = await fetch('/api/autoeq-batch', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      dst: Array.from(ref),
      items,
      smooth: smoothForBias(bias),
      filters: bands,
      steps: 2000,
    }),
  });
  const body = await res.json().catch(() => ({}));
  if (res.status === 503) {
    state.autoeqAvailable = false;
    throw new Error(body.error ?? 'autoeq not built (503)');
  }
  if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
  return body;
}

function storeAutoEq(target, result, ref, band, bias = state.bias) {
  if (!target || result?.error || !Array.isArray(result.filters) || !result.filters.length) return false;
  const src = target.kind === 'row' ? target.row.curve : target.curve;
  const cat = target.kind === 'row'
    ? target.row.entry.cat
    : (state.cat === 'IE' ? 'IE' : state.cat === 'OE' ? 'OE' : target.pinned.cat ?? 'OE');
  const amp = Number.isFinite(result.amp) ? result.amp : 0;
  const stats = scoreAutoEqResult({
    ref,
    src,
    filters: result.filters,
    amp,
    from: band.a,
    to: band.b,
    cat,
    bias,
  });
  const autoEq = {
    filters: result.filters,
    amp,
    max: result.max,
    stats,
    corrected: stats.corrected ?? correctedCurve(src, result.filters, amp),
  };
  if (target.kind === 'row') {
    target.row.autoEq = autoEq;
    target.row.score = stats.score;
  } else {
    target.pinned.autoEq = autoEq;
    target.pinned.eqStats = stats;
    target.pinned.score = stats.score;
  }
  return true;
}

async function ensureRowAutoEq(row) {
  if (!row || row.autoEq || row.busy || !state.autoeqAvailable) {
    renderPeqPanel();
    return;
  }
  const band = readBand();
  const ref = currentRef();
  if (!band || !ref) return;
  row.busy = true;
  renderPeqPanel();
  try {
    const filters = state.mode === 'eq' ? state.bands : 10;
    const body = await postSingleAutoEq(ref, row.curve, state.bias, filters);
    storeAutoEq({ kind: 'row', row }, body, ref, band);
    if (currentRow() === row) state.autoEq = row.autoEq;
  } catch (err) {
    row.error = err.message;
  } finally {
    row.busy = false;
    renderPeqPanel();
    renderRows();
    renderLegend();
    draw();
  }
}

async function ensurePinnedAutoEq(pinned) {
  if (!pinned || pinned.autoEq || pinned.busy || !state.autoeqAvailable) {
    renderPeqPanel();
    return;
  }
  const band = readBand();
  const ref = currentRef();
  if (!band || !ref) return;
  pinned.busy = true;
  renderPeqPanel();
  try {
    const filters = state.mode === 'eq' ? state.bands : 10;
    const curve = pinnedCurve(pinned);
    const body = await postSingleAutoEq(ref, curve, state.bias, filters);
    storeAutoEq({ kind: 'pinned', pinned, curve }, body, ref, band);
  } catch (err) {
    pinned.error = err.message;
  } finally {
    pinned.busy = false;
    state.autoEq = currentRow()?.autoEq ?? null;
    renderPeqPanel();
    renderPinnedTable();
    renderLegend();
    draw();
  }
}

function setConductor(mood) {
  const canvas = document.querySelector('canvas[data-sprite="conductor"]');
  if (!canvas) return;
  canvas.dataset.mood = mood;
  const pixels = window.Pixels;
  if (pixels?.setMood) pixels.setMood(canvas, mood);
  else if (pixels?.renderAll) pixels.renderAll();
}

function chunk(items, size) {
  const out = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

function finishIdle() {
  state.busy = false;
  setConductor('outputting');
  if (state.queuedRun) {
    state.queuedRun = false;
    run();
  }
}

async function run() {
  if (state.busy) {
    state.queuedRun = true;
    runSeq++;
    return;
  }
  const band = readBand();
  if (!state.ref || !state.buf) {
    $('status').textContent = 'select a reference to score';
    state.results = [];
    state.full = [];
    state.groupedCount = 0;
    state.active = -1;
    state.autoEq = null;
    renderHead();
    renderRows();
    renderPeqPanel();
    renderLegend();
    draw();
    return;
  }
  if (!band) {
    $('status').textContent = 'band end must exceed start';
    return;
  }
  const seq = ++runSeq;
  state.busy = true;
  const eqMode = state.mode === 'eq';
  const bias = state.bias;
  const bands = state.bands;
  const cat = state.cat;
  const keepKey = !state.activePinned ? rowKey(currentRow()) : null;
  const keepPinned = state.activePinned;
  const diamond = state.flattenDiamond ? diamondGrid(band.anchorHz) : null;
  const ref = currentRef();
  const { lo, hi, a, b, top } = band;

  $('status').textContent = eqMode ? `EQ ${bands}B · stage 1 pre-screen…` : 'scoring…';
  $('autoeq-status').textContent = '';
  if (eqMode) setConductor('thinking');
  await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));

  const t0 = performance.now();
  const rows = [];
  const bank = eqMode ? makeEqBank(a, b) : null;
  const skip = state.ref.kind === 'db' ? state.ref.entry : null;

  for (const entry of state.catalog) {
    if (cat !== 'BOTH' && entry.cat !== cat) continue;
    if (/^_EQ|sandbox/i.test(entry.model)) continue;
    if (skip && entry.ds === skip.ds && entry.start === skip.start && entry.model === skip.model) continue;
    const curve = shiftedCurve(entryCurve(entry), band.anchorHz, diamond);
    if (eqMode) {
      const dev = new Float64Array(N);
      for (let k = a; k <= b; k++) dev[k] = curve[k] - ref[k];
      const screen = screenEqCandidate(dev.subarray(a, b + 1), bank, { from: a });
      rows.push({ entry, curve, score: screen.score, screen, rmse: NaN, rough: NaN, autoEq: null });
    } else {
      const scored = scoreBand(ref, curve, lo, hi);
      if (!Number.isFinite(scored.rmse)) continue;
      const dev = new Float64Array(N);
      for (let k = a; k <= b; k++) dev[k] = curve[k] - ref[k];
      rows.push({
        entry,
        curve,
        ...scored,
        rough: roughness(dev, a, b),
        score: scored.rmse,
        autoEq: null,
      });
    }
  }

  const pinnedCurves = new Map();
  for (const pinned of state.pinned) {
    const curve = shiftedCurve(pinned.grid, band.anchorHz, diamond);
    pinnedCurves.set(pinned.id, curve);
    const scored = scoreBand(ref, curve, lo, hi);
    const stats = residualStats(ref, curve, a, b);
    pinned.rawRms = Number.isFinite(scored.rmse) ? scored.rmse : null;
    pinned.rawStats = stats;
    pinned.score = pinned.rawRms;
    pinned.autoEq = null;
    pinned.eqStats = null;
    pinned.screen = null;
    if (eqMode) {
      const dev = new Float64Array(N);
      for (let k = a; k <= b; k++) dev[k] = curve[k] - ref[k];
      pinned.screen = screenEqCandidate(dev.subarray(a, b + 1), bank, { from: a });
    }
  }

  if (!eqMode) {
    rows.sort((x, y) => x.score - y.score);
    const grouped = state.group ? groupRows(rows) : rows;
    if (seq !== runSeq) {
      finishIdle();
      return;
    }
    state.full = rows;
    state.groupedCount = grouped.length;
    state.results = grouped.slice(0, top);
    restoreActive(keepKey, keepPinned);
    const dt = performance.now() - t0;
    $('status').textContent = `${b - a + 1} pts · ${rows.length.toLocaleString()} compared · ${dt.toFixed(0)} ms${state.flattenDiamond ? ' · Diamond-relative' : ''}`;
    $('count').textContent = state.group
      ? `${state.results.length} models of ${grouped.length.toLocaleString()}`
      : `${state.results.length} shown of ${rows.length.toLocaleString()}`;
    $('autoeq-status').textContent = '';
    renderHead();
    renderRows();
    renderPinnedList();
    renderPinnedTable();
    renderPeqPanel();
    renderLegend();
    draw();
    updateHint();
    finishIdle();
    return;
  }

  rows.sort((x, y) => x.score - y.score);
  const grouped = state.group ? groupRows(rows) : rows;
  const limit = state.group
    ? Math.min(80, Math.max(top, 50))
    : Math.min(100, Math.max(top * 2, 60));
  const chosen = grouped.slice(0, limit);
  const items = [];
  const byId = new Map();
  chosen.forEach((row, i) => {
    const id = `c${i}`;
    items.push({ id, src: Array.from(row.curve) });
    byId.set(id, { kind: 'row', row });
  });
  state.pinned.forEach((pinned, i) => {
    const id = `p${i}`;
    const curve = pinnedCurves.get(pinned.id);
    if (!curve) return;
    items.push({ id, src: Array.from(curve) });
    byId.set(id, { kind: 'pinned', pinned, curve });
  });

  let fallback = '';
  let scoredCount = 0;
  let batchMs = 0;
  if (!state.autoeqAvailable) {
    fallback = 'autoeq not built';
  } else if (items.length) {
    for (const part of chunk(items, 150)) {
      try {
        const body = await postBatchAutoEq(ref, part, bias, bands);
        batchMs += Number(body.ms) || 0;
        for (const result of body.results ?? []) {
          if (storeAutoEq(byId.get(result.id), result, ref, band, bias)) scoredCount++;
        }
      } catch (err) {
        fallback = err.message;
      }
    }
  }

  if (seq !== runSeq) {
    finishIdle();
    return;
  }

  const scoredRows = chosen.filter((row) => row.autoEq).sort((x, y) => x.score - y.score);
  const restRows = chosen.filter((row) => !row.autoEq).sort((x, y) => x.screen.score - y.screen.score);
  state.full = rows;
  state.groupedCount = grouped.length;
  state.results = [...scoredRows, ...restRows].slice(0, Math.max(1, top));
  restoreActive(keepKey, keepPinned);

  const dt = performance.now() - t0;
  $('status').textContent = `${b - a + 1} pts · ${rows.length.toLocaleString()} screened · EQ ${bands}B · ${dt.toFixed(0)} ms${state.flattenDiamond ? ' · Diamond-relative' : ''}`;
  $('count').textContent = state.group
    ? `${state.results.length} models of ${grouped.length.toLocaleString()}`
    : `${state.results.length} shown of ${rows.length.toLocaleString()}`;
  if (scoredCount) {
    $('autoeq-status').textContent = `AutoEQ ${bands}f × ${scoredCount} · ${batchMs} ms · ${BIAS_LABEL[bias] ?? bias}${fallback ? ` · partial: ${fallback}` : ''}`;
  } else if (fallback) {
    $('autoeq-status').textContent = `⚠ AutoEQ fallback — ${fallback}. Ranked by JS Stage-1 pre-screen; build it: npm run build:autoeq`;
  } else {
    $('autoeq-status').textContent = 'No AutoEQ results — ranked by JS Stage-1 pre-screen.';
  }
  renderHead();
  renderRows();
  renderPinnedList();
  renderPinnedTable();
  renderPeqPanel();
  renderLegend();
  draw();
  updateHint();
  finishIdle();
}

function restoreActive(keepKey, keepPinned) {
  if (keepPinned && state.pinned.some((p) => p.id === keepPinned)) {
    state.activePinned = keepPinned;
    state.active = -1;
  } else {
    state.activePinned = null;
    state.active = keepKey ? state.results.findIndex((row) => rowKey(row) === keepKey) : -1;
  }
  if (state.solo && !currentRow() && state.results.length) {
    state.activePinned = null;
    state.active = 0;
  }
  state.autoEq = currentRow()?.autoEq ?? null;
}

function switchDock(view) {
  const views = { ranking: 'panel-ranking', peq: 'panel-peq', pinned: 'panel-pinned' };
  for (const [name, id] of Object.entries(views)) {
    const panel = $(id);
    if (panel) panel.hidden = name !== view;
    setActive($(`dock-${name}`), name === view);
  }
  if (view === 'peq') {
    renderPeqPanel();
    const active = currentRow();
    if (active?.pinned) ensurePinnedAutoEq(active.pinned);
    else if (active) ensureRowAutoEq(active);
  }
  if (view === 'pinned') renderPinnedTable();
}

function peqText(row) {
  const autoEq = row?.autoEq;
  if (!autoEq?.filters?.length) return '';
  const lines = [`Preamp: ${fmtDb(autoEq.amp, 1)} dB`];
  [...autoEq.filters].sort((a, b) => a.f0 - b.f0).forEach((filter, i) => {
    lines.push(`Filter ${i + 1}: ON ${filter.type} Fc ${Math.round(filter.f0)} Hz Gain ${fmtDb(filter.gain, 1)} dB Q ${filter.q.toFixed(2)}`);
  });
  return lines.join('\n');
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const area = document.createElement('textarea');
    area.value = text;
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand('copy');
    area.remove();
    return ok;
  }
}

async function copyPeq() {
  const text = peqText(currentRow());
  const chip = $('copy-peq');
  if (!text) {
    $('autoeq-status').textContent = '⚠ no PEQ filters for the selected curve yet';
    return;
  }
  const copy = copyText(text);
  setLabel(chip, 'COPIED');
  setTimeout(() => setLabel(chip, 'COPY APO'), 1200);
  await copy.catch(() => {});
}

function download(name, text) {
  const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}

function report() {
  const band = readBand();
  const eqMode = state.mode === 'eq';
  const ref = state.ref;
  const lines = [
    `PEQdB range match · ${isSquig() ? 'squig mode (community measurements)' : 'peqdb mode'}`,
    `generated   ${new Date().toISOString()}`,
    `reference   ${ref ? label(ref.entry) : 'none'}${state.flattenDiamond ? '  [Diamond-relative]' : ''}${ref ? `  [${ref.entry.source}]` : ''}`,
    `mode        ${eqMode ? `EQ ${state.bands}B · bias ${state.bias}` : 'closest (raw RMSE)'}`,
    `band        ${band ? `${Math.round(band.lo)}–${Math.round(band.hi)} Hz (${band.b - band.a + 1} of ${N} grid points)` : 'invalid'}`,
    `anchor      normalised to 0 dB at ${Math.round(readAnchorHz())} Hz`,
    `group       ${state.group ? `model median, min n=${state.minN}` : 'off'}`,
    `compared    ${state.full.length.toLocaleString()} measurements${state.group ? ` · ${state.results.length} model groups shown` : ` · ${state.results.length} shown`}`,
    '',
    eqMode
      ? '  rank   score    rms  2k-10k    p90   >1dB  boost  maxQ  fight  model / variant [source]'
      : '  rank  rmse_db  mean_db  max_db  rough_db  model / variant [source]',
  ];
  state.results.forEach((row, i) => {
    const tag = row.group ? ` (median of n=${row.group.count}, ${fmtNum(row.group.min)}–${fmtNum(row.group.max)})` : '';
    const suffix = `${label(row.entry)}${tag} [${row.entry.source} / ${row.entry.cat}]`;
    const stats = row.autoEq?.stats ?? null;
    if (eqMode) {
      lines.push(
        `${String(i + 1).padStart(6)}${fmtNum(row.score).padStart(8)}` +
        `${(stats ? fmtNum(stats.rms) : fmtNum(row.screen?.rms)).padStart(8)}` +
        `${(stats ? fmtNum(stats.rmsMid) : '—').padStart(8)}` +
        `${(stats ? fmtNum(stats.p90) : fmtNum(row.screen?.p90)).padStart(8)}` +
        `${(stats ? `${(stats.frac1 * 100).toFixed(0)}%` : '—').padStart(7)}` +
        `${(stats ? fmtNum(stats.maxBoost, 1) : '—').padStart(7)}` +
        `${(stats ? fmtNum(stats.maxQ, 1) : '—').padStart(6)}` +
        `${(stats ? stats.sanity.fightPairs.length : '—').toString().padStart(7)}  ${suffix}`,
      );
    } else {
      lines.push(
        `${String(i + 1).padStart(6)}${fmtNum(row.rmse).padStart(9)}${fmtDb(row.meanDev).padStart(8)}` +
        `${fmtNum(row.maxDev, 1).padStart(7)}${fmtNum(row.rough).padStart(10)}  ${suffix}`,
      );
    }
  });
  if (state.pinned.length) {
    lines.push('', 'pinned compare vs active reference:');
    const refCurve = currentRef();
    for (const pinned of state.pinned) {
      const metrics = pinnedMetrics(pinned, refCurve, band);
      lines.push(`  ${pinned.name}  raw ${fmtNum(metrics.raw)} dB · score ${fmtNum(metrics.score)} dB · 2k-10k ${fmtNum(metrics.mid)} dB · maxBoost ${fmtNum(metrics.boost, 1)} · maxQ ${fmtNum(metrics.q, 1)} · fights ${metrics.fight ?? '—'}`);
    }
  }
  const active = currentRow();
  const filters = peqText(active);
  if (filters) lines.push('', `EqualizerAPO PEQ — ${label(active.entry)}:`, filters);
  if (ref) {
    lines.push('', `Reference curve (Hz dB${state.flattenDiamond ? ', Diamond-relative' : ''}, ${N} log-spaced points):`);
    const refGrid = currentRef();
    for (let k = 0; k < N; k++) lines.push(`${FREQS[k].toFixed(2)} ${refGrid[k].toFixed(3)}`);
  }
  return lines.join('\n');
}

function applyPeqdbView() {
  state.index = peqdbStore.index;
  state.buf = peqdbStore.buf;
  state.catalog = peqdbStore.catalog;
  state.meta = peqdbStore.meta;
  const meta = peqdbStore.meta;
  const curves = state.catalog.reduce((n, entry) => n + entry.count, 0);
  $('sub').textContent = `${state.catalog.length.toLocaleString()} variants · ${curves.toLocaleString()} curves · ${(meta.bytes / 1e6).toFixed(1)} MB · fetched ${meta.fetched.slice(0, 10)} · 384 log points 20 Hz–20 kHz`;
}

function applySquigView() {
  state.index = null;
  state.buf = squigStore.buf;
  state.meta = squigStore.meta;
  state.catalog = squigStore.entries.map((entry) => {
    const site = squigStore.sites[entry.bi] ?? {};
    const dbType = String(entry.dbType ?? '');
    return {
      cat: /headphone|over.?ear|\bOE\b/i.test(dbType) ? 'OE' : 'IE',
      source: site.name ?? `site ${entry.bi}`,
      model: entry.name,
      variant: '',
      start: entry.start,
      count: entry.count,
      brand: entry.brand,
      file: entry.file,
      base: site.url,
      folder: site.folder,
      ds: 'squig',
    };
  });
  const meta = squigStore.meta;
  $('sub').textContent = `squig · ${squigStore.entries.length.toLocaleString()} squigs · ${squigStore.sites.length} sites · ${(meta.bytes / 1e6).toFixed(1)} MB · built ${String(meta.built).slice(0, 10)} · 384 log points`;
  const sel = $('targetSel');
  sel.innerHTML = '';
  for (const target of targetList()) {
    const option = document.createElement('option');
    option.value = target.name;
    option.textContent = `${target.group} · ${target.name}`;
    sel.appendChild(option);
  }
  if (state.ref) syncTargetSelect(state.ref.entry.model);
}

async function loadSquig() {
  if (squigStore.loaded) return true;
  if (squigStore.loading) return squigStore.loading;
  const jsonOr = async (promise) => {
    const res = await promise;
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.error ?? `HTTP ${res.status}`);
    }
    return res.json();
  };
  squigStore.loading = Promise.all([
    jsonOr(fetch('/api/squig')),
    jsonOr(fetch('/api/squig-meta')),
    fetch('/api/squig-data').then(async (res) => {
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error ?? `HTTP ${res.status}`);
      }
      return res.arrayBuffer();
    }),
  ]).then(([catalog, meta, buf]) => {
    squigStore.sites = catalog.sites ?? [];
    squigStore.entries = catalog.entries ?? [];
    squigStore.meta = meta;
    squigStore.buf = buf;
    squigStore.loaded = true;
    return true;
  });
  try {
    return await squigStore.loading;
  } finally {
    squigStore.loading = null;
  }
}

async function resolveDeepRef(ds) {
  const params = new URLSearchParams(location.search);
  const requested = params.get('ref');
  if (requested) {
    const words = requested.toLowerCase().split(/\s+/).filter(Boolean);
    const hit = state.catalog.find((entry) =>
      (state.cat === 'BOTH' || entry.cat === state.cat) &&
      words.every((word) => `${entry.model} ${entry.variant}`.toLowerCase().includes(word)));
    if (hit) {
      pickEntry(hit);
      return true;
    }
    const target = targetList().find((t) =>
      words.every((word) => `${t.name} ${t.group}`.toLowerCase().includes(word)));
    if (target) {
      pickTarget(target, ds);
      return true;
    }
  }
  const targetName = params.get('target');
  if (ds === 'squig' && targetName) {
    const target = targetList().find((t) => t.name === targetName);
    if (target) {
      pickTarget(target, 'squig');
      return true;
    }
  }
  return false;
}

async function switchDs(ds, { initial = false } = {}) {
  if (!['peqdb', 'squig'].includes(ds)) return;
  state.ds = ds;
  setActive($('tab-peqdb'), ds === 'peqdb');
  setActive($('tab-squig'), ds === 'squig');
  $('peqdb-ref').hidden = ds !== 'peqdb';
  $('squig-ref').hidden = ds !== 'squig';
  state.results = [];
  state.full = [];
  state.groupedCount = 0;
  state.active = -1;
  state.activePinned = null;
  state.autoEq = null;
  $('rows').innerHTML = '';
  $('count').textContent = '';
  $('status').textContent = '';
  $('legend').innerHTML = '';
  $('fitline').innerHTML = '';
  $('autoeq-status').textContent = '';
  renderHead();
  renderPeqPanel();

  if (ds === 'peqdb') {
    if (!peqdbStore.loaded) {
      $('sub').textContent = 'loading catalogue…';
      return;
    }
    applyPeqdbView();
    if (initial && await resolveDeepRef('peqdb')) return;
    const saved = state.refs.peqdb;
    if (saved) {
      state.ref = saved;
      state.refPinnedId = saved.pinnedId ?? null;
      syncPicked();
      updateHint();
      run();
      return;
    }
    await applyTargetDefault('peqdb');
    return;
  }

  $('sub').textContent = 'loading squig cache…';
  $('picked').textContent = 'loading squig cache…';
  try {
    await loadSquig();
  } catch (err) {
    $('sub').textContent = `squig cache unavailable — ${err.message}`;
    $('picked').textContent = 'squig cache not built — run: node build-squig.mjs';
    return;
  }
  applySquigView();
  if (initial && await resolveDeepRef('squig')) return;
  const saved = state.refs.squig;
  if (saved) {
    state.ref = saved;
    state.refPinnedId = saved.pinnedId ?? null;
    syncTargetSelect(saved.entry.model);
    syncPicked();
    updateHint();
    run();
    return;
  }
  const preferred = ['PEQdB Diamond', 'PEQdB Diamond β', 'Harman IE 2019'];
  const target = preferred.map((name) => targetList().find((t) => t.name === name)).find(Boolean)
    ?? targetList().find((t) => t.name !== 'Flat Line')
    ?? targetList()[0];
  if (target) pickTarget(target, 'squig');
  else {
    state.ref = null;
    syncPicked();
    $('picked').textContent = 'no target selected';
  }
}

function setCategory(cat) {
  if (!['IE', 'OE', 'BOTH'].includes(cat)) return;
  if (state.cat !== cat) {
    state.cat = cat;
    if (!state.biasUserSet) state.bias = defaultBiasFor(cat);
  }
  syncCatUI();
  syncBiasUI();
  syncModeUI();
  if (state.ref?.kind === 'db' && cat !== 'BOTH' && state.ref.entry.cat !== cat) {
    state.ref = null;
    state.refs[state.ds] = null;
  }
  syncPicked();
  updateHint();
  if ($('q').value.trim()) search($('q').value);
  run();
}

function setMode(mode, bands) {
  const wasClosest = state.mode === 'closest';
  state.mode = mode;
  if (bands) state.bands = bands;
  if (mode === 'eq' && wasClosest && Number($('lo').value) < 2000) {
    $('lo').value = '2000';
    $('hi').value = '20000';
    syncBandUI();
  }
  syncModeUI();
  updateHint();
  run();
}

function setBias(bias) {
  if (state.mode === 'closest') return;
  if (!SMOOTH[bias]) return;
  state.bias = bias;
  state.biasUserSet = true;
  syncBiasUI();
  updateHint();
  run();
}

function toggleGroup() {
  state.group = !state.group;
  syncGroupUI();
  run();
}

function toggleFlatten() {
  if (targetStore.ready && !hasDiamond()) return;
  state.flattenDiamond = !state.flattenDiamond;
  syncFlattenUI();
  updateHint();
  renderPinnedTable();
  renderLegend();
  draw();
  run();
}

function highlightRow(index) {
  $('rows').querySelectorAll('tr').forEach((tr) => {
    tr.classList.toggle('active', index >= 0 && Number(tr.dataset.index) === index);
  });
}

function toggleSolo() {
  state.solo = !state.solo;
  if (state.solo && !currentRow()) {
    if (state.results.length > 0) {
      state.activePinned = null;
      state.active = 0;
      highlightRow(0);
    } else {
      state.activePinned = state.pinned.find((p) => p.overlay)?.id ?? state.pinned[0]?.id ?? null;
      state.active = -1;
      highlightRow(-1);
    }
    state.autoEq = currentRow()?.autoEq ?? null;
    renderPeqPanel();
  }
  syncOverlayUI();
  renderLegend();
  draw();
}

function pickLegendItem(el) {
  const rowAttr = el.dataset.row;
  if (rowAttr != null) {
    const idx = Number(rowAttr);
    if (!state.results[idx]) return;
    if (state.solo && !state.activePinned && state.active === idx) {
      state.solo = false;
      syncOverlayUI();
      renderLegend();
      draw();
      return;
    }
    state.solo = true;
    syncOverlayUI();
    selectRow(idx);
    return;
  }
  const id = el.dataset.pinned;
  if (!id) return;
  if (state.solo && state.activePinned === id) {
    state.solo = false;
    syncOverlayUI();
    renderLegend();
    draw();
    return;
  }
  state.solo = true;
  state.activePinned = id;
  state.active = -1;
  highlightRow(-1);
  state.autoEq = currentRow()?.autoEq ?? null;
  syncOverlayUI();
  renderPeqPanel();
  renderLegend();
  draw();
}

function wireControls() {
  on($('tab-peqdb'), () => switchDs('peqdb'));
  on($('tab-squig'), () => switchDs('squig'));
  on($('cat-ie'), () => setCategory('IE'));
  on($('cat-oe'), () => setCategory('OE'));
  on($('cat-both'), () => setCategory('BOTH'));
  on($('mode-closest'), () => setMode('closest'));
  on($('mode-eq10'), () => setMode('eq', 10));
  on($('mode-eq20'), () => setMode('eq', 20));
  on($('bias-ie-smooth'), () => setBias('ie-smooth'));
  on($('bias-oe-sanity'), () => setBias('oe-sanity'));
  on($('bias-oe-smooth'), () => setBias('oe-smooth'));
  on($('group-toggle'), toggleGroup);
  on($('flat'), toggleFlatten);
  on($('run'), () => run());
  on($('dl'), () => {
    const name = `${isSquig() ? 'squig' : 'peqdb'}-range-match_${Math.round(Number($('lo').value))}-${Math.round(Number($('hi').value))}Hz.txt`;
    download(name, report());
  });
  on($('copy-peq'), copyPeq);
  on($('dock-ranking'), () => switchDock('ranking'));
  on($('dock-peq'), () => switchDock('peq'));
  on($('dock-pinned'), () => switchDock('pinned'));
  on($('toggle-eq-overlay'), () => {
    state.showEqOverlay = !state.showEqOverlay;
    syncOverlayUI();
    renderLegend();
    draw();
  });
  on($('toggle-target'), () => {
    state.showTarget = !state.showTarget;
    syncOverlayUI();
    renderLegend();
    draw();
  });
  on($('toggle-top5'), () => {
    state.showTop5 = !state.showTop5;
    syncOverlayUI();
    renderLegend();
    draw();
  });
  on($('toggle-solo'), toggleSolo);

  const legend = $('legend');
  legend.addEventListener('click', (event) => {
    const item = event.target.closest('[data-row], [data-pinned]');
    if (item) pickLegendItem(item);
  });
  legend.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    const item = event.target.closest('[data-row], [data-pinned]');
    if (!item) return;
    event.preventDefault();
    event.stopPropagation();
    pickLegendItem(item);
  });

  document.querySelectorAll('.presets .ctl[data-lo]').forEach((chip) => {
    on(chip, () => {
      $('lo').value = chip.dataset.lo;
      $('hi').value = chip.dataset.hi;
      syncBandUI();
      syncPresets();
      run();
    });
  });

  const drop = $('drop');
  on(drop, () => $('file').click());
  drop.addEventListener('dragover', (event) => {
    event.preventDefault();
    drop.classList.add('over');
  });
  drop.addEventListener('dragleave', () => drop.classList.remove('over'));
  drop.addEventListener('drop', (event) => {
    event.preventDefault();
    drop.classList.remove('over');
    if (event.dataTransfer?.files?.length) addFiles(event.dataTransfer.files);
  });
  $('file').addEventListener('change', (event) => {
    if (event.target.files?.length) addFiles(event.target.files);
    event.target.value = '';
  });

  $('q').addEventListener('input', (event) => search(event.target.value));
  $('q').addEventListener('focus', (event) => {
    if (event.target.value.trim()) search(event.target.value);
  });
  $('q').addEventListener('keydown', (event) => {
    if (event.key === 'Escape') hideMatches();
    if (event.key === 'Enter') {
      const first = $('matches').firstElementChild;
      if (first && $('matches').style.display !== 'none') first.click();
    }
  });
  document.addEventListener('click', (event) => {
    if (!event.target.closest('#matches, #q')) hideMatches();
  });

  $('targetSel').addEventListener('change', () => {
    const target = targetList().find((t) => t.name === $('targetSel').value);
    if (target) pickTarget(target);
  });

  $('plot').addEventListener('mousemove', updateHover);
  $('plot').addEventListener('mouseleave', clearHover);

  for (const side of ['lo', 'hi']) {
    const numeric = $(side);
    const range = $(`${side}R`);
    numeric.addEventListener('input', () => {
      range.value = String(toSlider(clampF(Number(numeric.value) || F_MIN)));
      syncPresets();
    });
    numeric.addEventListener('change', () => {
      numeric.value = String(Math.round(clampF(Number(numeric.value) || F_MIN)));
      syncBandUI();
      run();
    });
    range.addEventListener('input', () => {
      numeric.value = String(Math.round(fromSlider(Number(range.value))));
      syncPresets();
    });
    range.addEventListener('change', () => run());
  }

  $('anchor').addEventListener('change', () => {
    $('anchor').value = String(Math.round(clampF(Number($('anchor').value) || 1000)));
    run();
  });
  $('top').addEventListener('change', () => {
    $('top').value = String(Math.max(1, Math.min(500, Number($('top').value) || 50)));
    updateHint();
    run();
  });
  $('minN').addEventListener('change', () => {
    state.minN = Number($('minN').value) || 1;
    run();
  });

  $('pinned-list').addEventListener('click', (event) => {
    const action = event.target.closest('[data-act]');
    const chip = event.target.closest('.pinned-chip');
    if (!chip) return;
    const pinned = state.pinned.find((p) => p.id === chip.dataset.id);
    if (!pinned) return;
    if (action) handlePinnedAction(action.dataset.act, pinned);
    else togglePinnedOverlay(pinned);
  });
  $('pinned-list').addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    const action = event.target.closest('[data-act]');
    const chip = event.target.closest('.pinned-chip');
    if (!chip) return;
    event.preventDefault();
    event.stopPropagation();
    const pinned = state.pinned.find((p) => p.id === chip.dataset.id);
    if (!pinned) return;
    if (action) handlePinnedAction(action.dataset.act, pinned);
    else togglePinnedOverlay(pinned);
  });
  $('pinned-table-body').addEventListener('click', (event) => {
    const action = event.target.closest('[data-act]');
    if (!action) return;
    const pinned = state.pinned.find((p) => p.id === action.dataset.id);
    if (pinned) handlePinnedAction(action.dataset.act, pinned);
  });
  $('pinned-table-body').addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    const action = event.target.closest('[data-act]');
    if (!action) return;
    event.preventDefault();
    event.stopPropagation();
    const pinned = state.pinned.find((p) => p.id === action.dataset.id);
    if (pinned) handlePinnedAction(action.dataset.act, pinned);
  });

  document.addEventListener('keydown', (event) => {
    const target = event.target;
    const typing = target instanceof HTMLElement &&
      (['INPUT', 'SELECT', 'TEXTAREA'].includes(target.tagName) || target.isContentEditable);
    if (typing) return;
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const key = event.key.toLowerCase();
    if (key === 'r') {
      event.preventDefault();
      run();
    } else if (key === 'f') {
      event.preventDefault();
      toggleFlatten();
    } else if (key === '1') {
      event.preventDefault();
      switchDock('ranking');
    } else if (key === '2') {
      event.preventDefault();
      switchDock('peq');
    } else if (key === '3') {
      event.preventDefault();
      switchDock('pinned');
    } else if (key === 'i') {
      event.preventDefault();
      setCategory('IE');
    } else if (key === 'o') {
      event.preventDefault();
      setCategory('OE');
    } else if (key === 's') {
      event.preventDefault();
      toggleSolo();
    }
  });

  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    const chip = event.target.closest?.('.ctl, #drop');
    if (!chip) return;
    if (chip.closest('#pinned-list, #pinned-table-body')) return;
    event.preventDefault();
    chip.click();
  });
}

function handlePinnedAction(action, pinned) {
  if (action === 'overlay') togglePinnedOverlay(pinned);
  else if (action === 'ref') setPinnedRef(pinned);
  else if (action === 'remove') removePinned(pinned);
  else if (action === 'inspect') {
    pinned.overlay = true;
    state.activePinned = pinned.id;
    state.active = -1;
    switchDock('peq');
    renderPinnedList();
    renderPinnedTable();
    renderPeqPanel();
    renderLegend();
    draw();
    ensurePinnedAutoEq(pinned);
  }
}

function applyDeepLinks() {
  const params = new URLSearchParams(location.search);
  const ds = params.get('ds');
  state.ds = ds === 'squig' ? 'squig' : 'peqdb';
  const cat = String(params.get('cat') ?? '').toUpperCase();
  if (['IE', 'OE', 'BOTH'].includes(cat)) state.cat = cat;
  state.bias = defaultBiasFor(state.cat);
  const bias = params.get('bias');
  if (SMOOTH[bias]) {
    state.bias = bias;
    state.biasUserSet = true;
  }
  const bands = Number(params.get('bands'));
  const mode = params.get('mode');
  if (mode === 'eq') state.mode = 'eq';
  else if (mode === 'closest' || mode === 'rmse') state.mode = 'closest';
  if (bands === 10 || bands === 20) {
    state.bands = bands;
    if (!mode) state.mode = 'eq';
  }
  if (params.has('lo')) $('lo').value = String(Math.round(clampF(Number(params.get('lo')) || F_MIN)));
  if (params.has('hi')) $('hi').value = String(Math.round(clampF(Number(params.get('hi')) || F_MAX)));
  if (state.mode === 'eq' && !params.has('lo') && Number($('lo').value) < 2000) {
    $('lo').value = '2000';
    $('hi').value = '20000';
  }
  if (params.has('anchor')) $('anchor').value = String(Math.round(clampF(Number(params.get('anchor')) || 1000)));
  if (params.has('top')) $('top').value = String(Math.max(1, Math.min(500, Number(params.get('top')) || 50)));
  state.group = params.get('group') === '1';
  if (params.has('minn')) state.minN = Math.max(1, Number(params.get('minn')) || 1);
  state.flattenDiamond = params.get('flat') === '1';
  if (params.has('top5')) state.showTop5 = params.get('top5') !== '0';
  if (params.has('solo')) state.solo = params.get('solo') === '1';
}

function syncAllUI() {
  syncBandUI();
  syncPresets();
  syncGroupUI();
  syncModeUI();
  syncBiasUI();
  syncCatUI();
  syncOverlayUI();
  syncFlattenUI();
  syncPicked();
  updateHint();
  syncAllPressed();
}

async function loadPeqdb() {
  const [catalog, meta, health] = await Promise.all([
    fetch('/api/catalog').then((r) => {
      if (!r.ok) throw new Error(`catalog ${r.status}`);
      return r.json();
    }),
    fetch('/api/meta').then((r) => (r.ok ? r.json() : Promise.reject(new Error(`meta ${r.status}`)))),
    fetch('/api/health').then((r) => (r.ok ? r.json() : {})).catch(() => ({})),
  ]);
  const buf = await fetch('/api/data').then((r) => {
    if (!r.ok) throw new Error(`data ${r.status}`);
    return r.arrayBuffer();
  });
  peqdbStore.index = catalog;
  peqdbStore.meta = meta;
  peqdbStore.buf = buf;
  peqdbStore.catalog = [];
  for (const [cat, sources] of Object.entries(catalog))
    for (const [source, models] of Object.entries(sources))
      for (const [model, variants] of Object.entries(models))
        for (const [variant, [start, count]] of Object.entries(variants))
          peqdbStore.catalog.push({ cat, source, model, variant, start, count, ds: 'peqdb' });
  peqdbStore.loaded = true;
  state.autoeqAvailable = Boolean(health.autoeq);
}

async function boot() {
  readTokens();
  applyDeepLinks();
  wireControls();
  syncAllUI();
  try {
    await loadPeqdb();
    await loadTargets();
    syncFlattenUI();
    await switchDs(state.ds, { initial: true });
  } catch (err) {
    $('sub').textContent = `load failed — ${err.message}`;
    $('status').textContent = err.message;
    $('picked').textContent = 'catalogue unavailable';
    $('picked').classList.add('empty');
  }
  window.__dbg = { state, levelAt, report };
}

window.__dbg = { state, levelAt, report };
boot();
