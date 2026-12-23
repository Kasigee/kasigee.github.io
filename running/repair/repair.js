import { parseFitOrZip } from './fit-parser.js';
import {
  buildArmidaleParkrunDemo,
  buildRepairedGpx,
  computeOriginalMovingTotals,
  cumulativeDistances,
  detectGaps,
  ensureEndpoints,
  estimateRunningBaseline,
  estimateStopFromDailyHr,
  estimateStopFromPace,
  interpolate1D,
  interpolatePolyline,
  parseDailyHrJsonOrCsv,
  parseGpxText,
  pathDistanceM,
  spliceFriendTrack,
} from './gpx-io.js';

const MODE_LABELS = {
  routed: 'Paths',
  offtrack: 'Off-track',
  straight: 'Straight',
  friend: 'Mate',
};

const MODE_HINTS = {
  routed: 'Snap to paths: click the map to drop draggable via-points; click a pin to remove it.',
  offtrack: 'Off-track: click straight through trees, fields, or bush trails (no road snapping). Drag pins to refine.',
  straight: 'Straight line: direct point-to-point chord between the pause and resume fixes.',
  friend: "Mate's GPX/FIT: upload a partner's file and fine-tune the clock offset slider to match timestamps.",
};

const state = {
  runName: '',
  origTrack: [],
  session: null,
  dailyHr: [],
  gaps: [],
  selectedGapIdx: -1,
  friendTrack: null,
  friendName: '',
  baseline: { speedMps: 3.0, paceSecKm: 333, hr: 135 },
  imagery: 'street',
  lastExport: null,
};

// Formatting helpers
const fmtPace = (secPerKm) => {
  if (!Number.isFinite(secPerKm) || secPerKm <= 0 || secPerKm > 3600) return '—';
  const m = Math.floor(secPerKm / 60);
  const s = secPerKm - m * 60;
  return `${m}:${s.toFixed(1).padStart(4, '0')}/km`;
};
const fmtMMSS = (sec) => {
  if (!Number.isFinite(sec) || sec < 0) return '—';
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.round(sec - h * 3600 - m * 60);
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${m}:${String(s).padStart(2, '0')}`;
};
const fmtClock = (unix) =>
  new Date(unix * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
const escapeHtml = (s) =>
  String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

// Leaflet map initialization
const el = (id) => document.getElementById(id);
const map = typeof L !== 'undefined' ? L.map('map', { zoomControl: true }).setView([-30.4867, 151.643], 15) : null;
const streetLayer = map
  ? L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      attribution: '&copy; OpenStreetMap contributors',
    })
  : null;
const satLayer = map
  ? L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', {
      maxZoom: 19,
      attribution: 'Tiles &copy; Esri &mdash; Source: Esri, Maxar, Earthstar Geographics',
    })
  : null;

const layerOrig = map ? L.layerGroup().addTo(map) : null;
const layerGaps = map ? L.layerGroup().addTo(map) : null;
const layerPins = map ? L.layerGroup().addTo(map) : null;
if (streetLayer && map) streetLayer.addTo(map);

function setImagery(mode) {
  state.imagery = mode;
  if (map && streetLayer && satLayer) {
    if (mode === 'sat') {
      if (map.hasLayer(streetLayer)) map.removeLayer(streetLayer);
      if (!map.hasLayer(satLayer)) satLayer.addTo(map);
    } else {
      if (map.hasLayer(satLayer)) map.removeLayer(satLayer);
      if (!map.hasLayer(streetLayer)) streetLayer.addTo(map);
    }
  }
  el('btnLayerStreet').setAttribute('aria-pressed', String(mode === 'street'));
  el('btnLayerSat').setAttribute('aria-pressed', String(mode === 'sat'));
}

// Decode Valhalla precision-6 polyline
function decodePolyline6(encoded) {
  const coords = [];
  let idx = 0;
  let lat = 0;
  let lon = 0;
  while (idx < encoded.length) {
    for (const isLon of [false, true]) {
      let shift = 0;
      let result = 0;
      while (true) {
        const b = encoded.charCodeAt(idx++) - 63;
        result |= (b & 0x1f) << shift;
        shift += 5;
        if (b < 0x20) break;
      }
      const d = result & 1 ? ~(result >> 1) : result >> 1;
      if (isLon) lon += d;
      else lat += d;
    }
    coords.push([lat / 1e6, lon / 1e6]);
  }
  return coords;
}

// Fetch pedestrian route (OSRM primary, Valhalla fallback)
async function fetchPedestrianRoute(nodes) {
  const coordStr = nodes.map((p) => `${p[1].toFixed(6)},${p[0].toFixed(6)}`).join(';');
  try {
    const res = await fetch(
      `https://routing.openstreetmap.de/routed-foot/route/v1/foot/${coordStr}?overview=full&geometries=geojson&steps=true`
    );
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (data.code === 'Ok' && data.routes && data.routes.length) {
      const r = data.routes[0];
      const rawPts = r.geometry.coordinates.map((c) => [c[1], c[0]]);
      const streets = [];
      for (const leg of r.legs || []) {
        for (const st of leg.steps || []) {
          const name = (st.name || '').trim();
          if (name && (!streets.length || streets[streets.length - 1] !== name)) streets.push(name);
        }
      }
      return {
        ok: true,
        source: 'OSRM foot',
        pts: ensureEndpoints(rawPts, nodes[0], nodes[nodes.length - 1]),
        streets,
      };
    }
    throw new Error('No OSRM route');
  } catch (_err) {
    // Fallback to Valhalla pedestrian costing
    const res2 = await fetch('https://valhalla1.openstreetmap.de/route', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        locations: nodes.map((p) => ({ lat: p[0], lon: p[1] })),
        costing: 'pedestrian',
      }),
    });
    if (!res2.ok) throw new Error(`Valhalla HTTP ${res2.status}`);
    const vd = await res2.json();
    const leg = vd.trip.legs[0];
    const streets = [];
    for (const m of leg.maneuvers || []) {
      for (const name of m.street_names || []) {
        if (name && (!streets.length || streets[streets.length - 1] !== name)) streets.push(name);
      }
    }
    return {
      ok: true,
      source: 'Valhalla foot',
      pts: ensureEndpoints(decodePolyline6(leg.shape), nodes[0], nodes[nodes.length - 1]),
      streets,
    };
  }
}

// Fetch DEM elevation along polyline and smoothly offset-blend to ele1..ele2
async function updateGapElevation(gap) {
  const pts = gap.activePts;
  if (!pts || pts.length < 2) {
    gap.activeEles = [gap.ele1, gap.ele2];
    gap.eleSource = 'linear';
    return;
  }
  const dists = cumulativeDistances(pts);
  const totalD = dists[dists.length - 1] || 1;
  const uCoords = dists.map((d) => d / totalD);
  const linearEles = uCoords.map((u) => gap.ele1 + (gap.ele2 - gap.ele1) * u);

  if (gap.mode === 'friend' && gap.activeEles && gap.activeEles.length === pts.length) {
    gap.eleSource = "mate's track";
    return;
  }

  try {
    const nSample = Math.min(pts.length, 40);
    const sampleU =
      pts.length <= 40 ? uCoords : Array.from({ length: nSample }, (_, i) => i / (nSample - 1));
    const samplePts =
      pts.length <= 40 ? pts : sampleU.map((u) => interpolatePolyline(pts, dists, u));
    const lats = samplePts.map((p) => p[0].toFixed(5)).join(',');
    const lons = samplePts.map((p) => p[1].toFixed(5)).join(',');
    const res = await fetch(`https://api.open-meteo.com/v1/elevation?latitude=${lats}&longitude=${lons}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const payload = await res.json();
    const elevs = payload.elevation;
    if (!Array.isArray(elevs) || elevs.length !== samplePts.length) throw new Error('length mismatch');
    const off0 = gap.ele1 - elevs[0];
    const off1 = gap.ele2 - elevs[elevs.length - 1];
    const blended = elevs.map((e, k) => e + (1 - sampleU[k]) * off0 + sampleU[k] * off1);
    gap.activeEles = uCoords.map((u) => interpolate1D(sampleU, blended, u));
    gap.eleSource = 'Open-Meteo DEM blended';
  } catch (_err) {
    gap.activeEles = linearEles;
    gap.eleSource = 'linear interpolation';
  }
}

async function computeRoutedForGap(gap) {
  gap.mode = 'routed';
  el('routeStatus').textContent = 'Routing…';
  try {
    const nodes = [gap.start, ...gap.viaPts, gap.end];
    const result = await fetchPedestrianRoute(nodes);
    gap.activePts = result.pts;
    gap.streets = result.streets;
    gap.routeSource = result.source;
    el('routeStatus').textContent = `${result.source} · ${pathDistanceM(result.pts).toFixed(0)} m`;
  } catch (_err) {
    gap.activePts = ensureEndpoints([gap.start, ...gap.viaPts, gap.end], gap.start, gap.end);
    gap.streets = [];
    gap.routeSource = 'offline chord';
    el('routeStatus').textContent = 'Routing offline (chord)';
  }
  await updateGapElevation(gap);
  renderAll();
}

async function updateOfftrackForGap(gap) {
  gap.mode = 'offtrack';
  gap.activePts = ensureEndpoints([gap.start, ...gap.freehandPts, gap.end], gap.start, gap.end);
  gap.streets = [];
  gap.routeSource = 'manual off-track';
  el('routeStatus').textContent = `Off-track · ${pathDistanceM(gap.activePts).toFixed(0)} m`;
  await updateGapElevation(gap);
  renderAll();
}

async function updateStraightForGap(gap) {
  gap.mode = 'straight';
  gap.activePts = [gap.start, gap.end];
  gap.streets = [];
  gap.routeSource = 'straight line';
  el('routeStatus').textContent = `Straight · ${gap.straightM.toFixed(0)} m`;
  await updateGapElevation(gap);
  renderAll();
}

function applyFriendToGap(gap) {
  gap.mode = 'friend';
  if (!state.friendTrack) {
    el('friendStatus').textContent = "Drop a mate's .gpx, .fit, or .zip above to match timestamps.";
    return false;
  }
  const res = spliceFriendTrack(gap, state.friendTrack, gap.friendOffsetS, gap.keepOwnHr);
  if (!res.ok) {
    el('friendStatus').textContent = res.reason;
    el('routeStatus').textContent = 'No match';
    return false;
  }
  gap.activePts = res.pts;
  gap.activeEles = res.eles;
  gap.friendHrs = res.hrs;
  gap.eleSource = "mate's track";
  gap.routeSource = `mate (${res.matchedCount} pts)`;
  el('friendStatus').textContent = `Matched ${res.matchedCount} trackpoints from ${state.friendName} (offset ${gap.friendOffsetS} s).`;
  el('routeStatus').textContent = `Mate · ${pathDistanceM(gap.activePts).toFixed(0)} m`;
  return true;
}

// Rendering
function fitFullRun() {
  if (!map || !state.origTrack.length) return;
  const bounds = L.latLngBounds(state.origTrack.map((p) => [p.lat, p.lon]));
  state.gaps.forEach((g) => (g.activePts || []).forEach((pt) => bounds.extend(pt)));
  map.fitBounds(bounds.pad(0.08));
}

function fitSelectedGap() {
  const g = state.gaps[state.selectedGapIdx];
  if (!map || !g) return;
  const bounds = L.latLngBounds([g.start, g.end, ...(g.activePts || [])]);
  map.fitBounds(bounds.pad(0.35));
}

function drawMap() {
  if (!map || !layerOrig || !layerGaps || !layerPins) return;
  layerOrig.clearLayers();
  layerGaps.clearLayers();
  layerPins.clearLayers();
  el('mapEmpty').hidden = state.origTrack.length > 0;
  if (!state.origTrack.length) return;

  const gapSet = new Set(state.gaps.map((g) => g.afterRecIdx));
  let seg = [];
  for (let i = 0; i < state.origTrack.length; i++) {
    seg.push([state.origTrack[i].lat, state.origTrack[i].lon]);
    if (gapSet.has(i) && i < state.origTrack.length - 1) {
      if (seg.length >= 2) {
        L.polyline(seg, { color: '#0284c7', weight: 4, opacity: 0.9 }).addTo(layerOrig);
      }
      seg = [];
    }
  }
  if (seg.length >= 2) {
    L.polyline(seg, { color: '#0284c7', weight: 4, opacity: 0.9 }).addTo(layerOrig);
  }

  state.gaps.forEach((g, idx) => {
    const isSel = idx === state.selectedGapIdx;
    // Reference straight line when zoomed or unselected
    L.polyline([g.start, g.end], {
      color: '#e2525c',
      weight: isSel ? 2 : 1.5,
      dashArray: '5 5',
      opacity: g.mode === 'straight' ? 0.35 : 0.65,
    }).addTo(layerGaps);

    if (g.enabled) {
      const color =
        g.mode === 'friend'
          ? '#7a4fcf'
          : g.mode === 'offtrack'
            ? '#d97706'
            : g.mode === 'straight'
              ? '#e2525c'
              : '#0d9488';
      const line = L.polyline(g.activePts, {
        color,
        weight: isSel ? 5.5 : 4,
        opacity: 0.95,
      }).addTo(layerGaps);
      line.on('click', (ev) => {
        L.DomEvent.stopPropagation(ev);
        state.selectedGapIdx = idx;
        renderAll();
      });
    }

    L.circleMarker(g.start, {
      radius: isSel ? 7 : 5,
      color: '#ffffff',
      weight: 2,
      fillColor: '#e2525c',
      fillOpacity: 1,
    })
      .bindTooltip(`Gap #${g.gapIndex} pause · ${fmtClock(g.tPause)}`)
      .addTo(layerGaps);

    L.circleMarker(g.end, {
      radius: isSel ? 7 : 5,
      color: '#ffffff',
      weight: 2,
      fillColor: '#0d9488',
      fillOpacity: 1,
    })
      .bindTooltip(`Gap #${g.gapIndex} resume · ${fmtClock(g.tResume)}`)
      .addTo(layerGaps);

    if (isSel) {
      const ptsList = g.mode === 'routed' ? g.viaPts : g.mode === 'offtrack' ? g.freehandPts : [];
      const cls = g.mode === 'offtrack' ? 'rr-pin rr-pin-offtrack' : 'rr-pin';
      ptsList.forEach((pt, pi) => {
        const icon = L.divIcon({
          className: '',
          html: `<div class="${cls}">${pi + 1}</div>`,
          iconSize: [22, 22],
          iconAnchor: [11, 11],
        });
        const marker = L.marker(pt, { draggable: true, icon })
          .bindTooltip(`${g.mode === 'offtrack' ? 'Trail point' : 'Via'} #${pi + 1} (drag to move, click to remove)`)
          .addTo(layerPins);
        marker.on('dragend', (ev) => {
          const ll = ev.target.getLatLng();
          ptsList[pi] = [ll.lat, ll.lng];
          if (g.mode === 'routed') computeRoutedForGap(g);
          else updateOfftrackForGap(g);
        });
        marker.on('click', (ev) => {
          L.DomEvent.stopPropagation(ev);
          ptsList.splice(pi, 1);
          if (g.mode === 'routed') computeRoutedForGap(g);
          else updateOfftrackForGap(g);
        });
      });
    }
  });
}

function renderKpisAndExport() {
  const hasRun = state.origTrack.length >= 2;
  el('btnRescan').disabled = !hasRun;
  el('btnZoomGap').disabled = state.selectedGapIdx < 0;
  el('btnZoomAll').disabled = !hasRun;
  el('btnExport').disabled = !hasRun;

  if (!hasRun) {
    el('kpiOrigDist').textContent = '—';
    el('kpiOrigSub').textContent = 'No run loaded';
    el('kpiNewDist').textContent = '—';
    el('kpiNewDelta').textContent = 'Waiting for file';
    el('kpiNewTime').textContent = '—';
    el('kpiNewPace').textContent = '—';
    return;
  }

  const orig = computeOriginalMovingTotals(state.origTrack, state.gaps, state.session);
  let addedM = 0;
  let addedMovingS = 0;
  let addedStoppedS = 0;
  let activeCount = 0;
  for (const g of state.gaps) {
    if (!g.enabled) continue;
    activeCount++;
    addedM += pathDistanceM(g.activePts);
    const stopS = Math.max(0, Math.min(Math.floor(g.dtGapS - 5), Math.round(g.stopS || 0)));
    addedStoppedS += stopS;
    addedMovingS += g.dtGapS - stopS;
  }
  const newDistM = orig.distanceM + addedM;
  const newMoveS = orig.timerS + addedMovingS;

  el('kpiOrigDist').textContent = `${(orig.distanceM / 1000).toFixed(2)} km`;
  el('kpiOrigSub').textContent = `${fmtMMSS(orig.timerS)} · ${fmtPace(orig.timerS / (orig.distanceM / 1000 || 1))}`;
  el('kpiNewDist').textContent = `${(newDistM / 1000).toFixed(2)} km`;
  el('kpiNewDelta').textContent = addedM > 0 ? `+${addedM.toFixed(0)} m across ${activeCount} gap${activeCount === 1 ? '' : 's'}` : 'No gaps patched';
  el('kpiNewTime').textContent = fmtMMSS(newMoveS);
  el('kpiTimeSub').textContent = addedStoppedS > 0 ? `${addedStoppedS} s kept paused` : 'All gap time moving';
  el('kpiNewPace').textContent = fmtPace(newMoveS / (newDistM / 1000 || 1));
  el('kpiPaceSub').textContent = `Baseline ${fmtPace(state.baseline.paceSecKm)}`;
  el('exportSummary').textContent =
    `${state.origTrack.length} original points + ${activeCount} patched gap${activeCount === 1 ? '' : 's'} → ` +
    `${(newDistM / 1000).toFixed(2)} km (${fmtMMSS(newMoveS)} moving). Ready for GPX 1.1 download.`;
}

function renderGapList() {
  const list = el('gapList');
  el('gapCountPill').textContent = `${state.gaps.length} gap${state.gaps.length === 1 ? '' : 's'}`;
  if (!state.origTrack.length) {
    list.innerHTML = '<p class="rr-empty-copy">No run loaded yet. Pauses shorter than your threshold stay untouched.</p>';
    return;
  }
  if (!state.gaps.length) {
    list.innerHTML = '<p class="rr-empty-copy">No spatial gaps found at these thresholds. Try lowering Min jump (m) if a short gap was missed.</p>';
    return;
  }
  list.innerHTML = '';
  state.gaps.forEach((g, idx) => {
    const dM = pathDistanceM(g.activePts);
    const runS = Math.max(1, g.dtGapS - (g.stopS || 0));
    const card = document.createElement('div');
    card.className = 'rr-gap-card' + (idx === state.selectedGapIdx ? ' active' : '');
    card.innerHTML = `
      <div class="rr-gap-top">
        <label>
          <input type="checkbox" ${g.enabled ? 'checked' : ''}>
          <span>Gap #${g.gapIndex} · ${fmtClock(g.tPause)}</span>
        </label>
        <span class="rr-badge rr-badge-${g.mode}">${MODE_LABELS[g.mode]}</span>
      </div>
      <div class="rr-gap-sub">
        <span>${g.dtGapS.toFixed(0)} s · ${dM.toFixed(0)} m</span>
        <span>${fmtPace(runS / (dM / 1000 || 1))}</span>
      </div>
    `;
    card.querySelector('input').addEventListener('change', (ev) => {
      ev.stopPropagation();
      g.enabled = ev.target.checked;
      renderAll();
    });
    card.addEventListener('click', () => {
      state.selectedGapIdx = idx;
      renderAll();
      fitSelectedGap();
    });
    list.appendChild(card);
  });
}

function renderHrChart(gap) {
  const svg = el('hrChart');
  if (!gap || !state.origTrack.length) {
    svg.innerHTML = '<text x="180" y="64" text-anchor="middle" font-size="11" fill="currentColor" opacity="0.55">HR timeline appears when a gap is selected</text>';
    return;
  }
  const wStart = gap.tPause - 180;
  const wEnd = gap.tResume + 180;
  const wSpan = Math.max(wEnd - wStart, 1);
  const px = (t) => 34 + ((t - wStart) / wSpan) * 314;

  const actWin = state.origTrack.filter((p) => p.t >= wStart && p.t <= wEnd && p.hr != null);
  const dayWin = state.dailyHr.filter((d) => d.t >= wStart && d.t <= wEnd);
  const allHr = [...actWin.map((p) => p.hr), ...dayWin.map((d) => d.hr)];
  const minHr = allHr.length ? Math.max(40, Math.floor((Math.min(...allHr) - 8) / 10) * 10) : 80;
  const maxHr = allHr.length ? Math.min(210, Math.ceil((Math.max(...allHr) + 8) / 10) * 10) : 170;
  const spanHr = Math.max(maxHr - minHr, 20);
  const py = (hr) => 102 - ((hr - minHr) / spanHr) * 86;

  const gx1 = px(gap.tPause);
  const gr = px(gap.tPause + (gap.stopS || 0));
  const gx2 = px(gap.tResume);
  const parts = [
    `<rect x="${gx1.toFixed(1)}" y="14" width="${Math.max(1.5, gr - gx1).toFixed(1)}" height="88" fill="#e2525c" opacity="0.20"/>`,
    `<rect x="${gr.toFixed(1)}" y="14" width="${Math.max(2, gx2 - gr).toFixed(1)}" height="88" fill="#0d9488" opacity="0.16"/>`,
  ];

  const ticks = [minHr, Math.round((minHr + maxHr) / 2), maxHr];
  for (const bpm of ticks) {
    const y = py(bpm).toFixed(1);
    parts.push(`<line x1="34" y1="${y}" x2="348" y2="${y}" stroke="currentColor" stroke-opacity="0.14" stroke-width="1"/>`);
    parts.push(`<text x="29" y="${Number(y) + 3}" text-anchor="end" font-size="9.5" fill="currentColor" opacity="0.6">${bpm}</text>`);
  }

  const beforePts = actWin.filter((p) => p.t <= gap.tPause).map((p) => `${px(p.t).toFixed(1)},${py(p.hr).toFixed(1)}`).join(' ');
  const afterPts = actWin.filter((p) => p.t >= gap.tResume).map((p) => `${px(p.t).toFixed(1)},${py(p.hr).toFixed(1)}`).join(' ');
  if (beforePts) parts.push(`<polyline points="${beforePts}" fill="none" stroke="#0284c7" stroke-width="2"/>`);
  if (afterPts) parts.push(`<polyline points="${afterPts}" fill="none" stroke="#0284c7" stroke-width="2"/>`);

  if (dayWin.length >= 2) {
    const dp = dayWin.map((d) => `${px(d.t).toFixed(1)},${py(d.hr).toFixed(1)}`).join(' ');
    parts.push(`<polyline points="${dp}" fill="none" stroke="#d97706" stroke-width="1.6" stroke-dasharray="3 2"/>`);
  }
  for (const d of dayWin) {
    const inside = d.t > gap.tPause && d.t < gap.tResume;
    parts.push(`<circle cx="${px(d.t).toFixed(1)}" cy="${py(d.hr).toFixed(1)}" r="${inside ? 3.8 : 2.6}" fill="${inside ? '#0d9488' : '#d97706'}"/>`);
  }

  parts.push(`<text x="${((gx1 + gx2) / 2).toFixed(1)}" y="114" text-anchor="middle" font-size="9" fill="currentColor" opacity="0.65">${fmtClock(gap.tPause)} – ${fmtClock(gap.tResume)}</text>`);
  svg.innerHTML = parts.join('');
}

function renderSelectedControls() {
  const g = state.gaps[state.selectedGapIdx];
  const tabs = document.querySelectorAll('.rr-tabs button');
  tabs.forEach((btn) => {
    btn.disabled = !g;
    btn.setAttribute('aria-selected', String(Boolean(g && btn.dataset.mode === g.mode)));
  });

  ['extraRouted', 'extraOfftrack', 'extraStraight', 'extraFriend'].forEach((id) => {
    el(id).hidden = true;
  });

  if (!g) {
    el('modeDesc').textContent = 'Select a gap to pick how to rebuild it.';
    el('mapHint').textContent = 'Load a run or click the demo button above.';
    el('routeStatus').textContent = 'Idle';
    el('eleStatus').textContent = 'Elevation: —';
    el('stopSlider').disabled = true;
    el('btnAutoPace').disabled = true;
    el('btnAutoHr').disabled = true;
    el('gapPacePill').textContent = '—';
    renderHrChart(null);
    return;
  }

  el('modeDesc').textContent =
    `Gap #${g.gapIndex}: ${g.dtGapS.toFixed(0)} s (${fmtClock(g.tPause)} → ${fmtClock(g.tResume)}), straight ${g.straightM.toFixed(0)} m.`;
  el('mapHint').textContent = MODE_HINTS[g.mode];
  el('routeStatus').textContent = g.routeSource || MODE_LABELS[g.mode];

  if (g.mode === 'routed') {
    el('extraRouted').hidden = false;
    el('streetNames').textContent = g.streets && g.streets.length
      ? `Route: ${g.streets.join(' → ')} (${g.viaPts.length} via-point${g.viaPts.length === 1 ? '' : 's'})`
      : `Click on the map to drop draggable via-points (${g.viaPts.length} added).`;
  } else if (g.mode === 'offtrack') {
    el('extraOfftrack').hidden = false;
  } else if (g.mode === 'straight') {
    el('extraStraight').hidden = false;
  } else if (g.mode === 'friend') {
    el('extraFriend').hidden = false;
    el('friendOffsetSlider').value = String(g.friendOffsetS || 0);
    el('friendOffsetVal').textContent = `${g.friendOffsetS || 0} s`;
    el('keepOwnHr').checked = g.keepOwnHr !== false;
  }

  const distM = pathDistanceM(g.activePts);
  const maxStop = Math.max(0, Math.floor(g.dtGapS - 5));
  const stopS = Math.max(0, Math.min(maxStop, Math.round(g.stopS || 0)));
  g.stopS = stopS;
  const runS = Math.max(1, g.dtGapS - stopS);

  el('eleStatus').textContent =
    `Elevation: ${g.ele1.toFixed(0)} m → ${g.ele2.toFixed(0)} m (${g.eleSource || 'linear'})`;
  el('stopSlider').disabled = false;
  el('stopSlider').max = String(maxStop);
  el('stopSlider').value = String(stopS);
  el('stopVal').textContent = `${stopS} s`;
  el('gapPacePill').textContent = `${distM.toFixed(0)} m · ${fmtPace(runS / (distM / 1000 || 1))}`;
  el('btnAutoPace').disabled = false;
  el('btnAutoHr').disabled = state.dailyHr.length === 0;
  renderHrChart(g);
}

function renderAll() {
  drawMap();
  renderGapList();
  renderSelectedControls();
  renderKpisAndExport();
}

// Loaders
async function loadParsedActivity(parsed) {
  state.runName = parsed.name || 'Run';
  state.origTrack = parsed.records;
  state.session = parsed.session || null;
  state.baseline = estimateRunningBaseline(parsed.records);
  if (parsed.dailyHr && parsed.dailyHr.length) {
    state.dailyHr = parsed.dailyHr;
    el('dailyHrStatus').textContent = `Loaded ${parsed.dailyHr.length} synthetic 24/7 HR samples (try "Auto-detect from HR" on Gap #1).`;
  } else {
    state.dailyHr = [];
    el('dailyHrStatus').textContent = 'No daily HR loaded. Gap HR will interpolate between pause and resume bpm.';
  }
  rescanGaps();
}

async function rescanGaps() {
  if (!state.origTrack.length) return;
  const minDtS = Math.max(5, Number(el('minDtInput').value) || 10);
  const minDistM = Math.max(10, Number(el('minDistInput').value) || 30);
  state.gaps = detectGaps(state.origTrack, { minDtS, minDistM });
  state.selectedGapIdx = state.gaps.length ? 0 : -1;

  // Apply gentle defaults for the public SportUNE demo so both modes shine immediately.
  if (state.runName.includes('SportUNE demo') && state.gaps.length >= 2) {
    state.gaps[0].mode = 'routed';
    state.gaps[0].stopS = 40;
    state.gaps[1].mode = 'offtrack';
    state.gaps[1].freehandPts = [
      [-30.48715, 151.64695],
      [-30.48825, 151.64755],
    ];
    state.gaps[1].activePts = ensureEndpoints(
      [state.gaps[1].start, ...state.gaps[1].freehandPts, state.gaps[1].end],
      state.gaps[1].start,
      state.gaps[1].end
    );
    state.gaps[1].routeSource = 'demo off-track';
  }

  renderAll();
  fitFullRun();

  // Auto-route gaps in "routed" mode in the background.
  for (const g of state.gaps) {
    if (g.mode === 'routed') {
      await computeRoutedForGap(g);
    } else if (g.mode === 'offtrack') {
      await updateGapElevation(g);
    }
  }
  renderAll();
}

async function handlePrimaryFile(file) {
  if (!file) return;
  el('fileStatus').textContent = `Reading ${file.name} locally…`;
  try {
    const lower = file.name.toLowerCase();
    let parsed;
    if (lower.endsWith('.gpx')) {
      parsed = parseGpxText(await file.text(), file.name);
    } else if (lower.endsWith('.fit') || lower.endsWith('.zip')) {
      parsed = await parseFitOrZip(await file.arrayBuffer(), file.name);
    } else {
      throw new Error('Please choose a .fit, .zip, or .gpx activity file.');
    }
    if (parsed.records.length < 2) {
      throw new Error('No GPS trackpoints found in that file.');
    }
    await loadParsedActivity(parsed);
    el('fileStatus').textContent =
      `Loaded ${file.name} · ${parsed.records.length} GPS points · ${state.gaps.length} gap${state.gaps.length === 1 ? '' : 's'} detected (local only).`;
  } catch (err) {
    el('fileStatus').textContent = `Could not load file: ${err.message}`;
  }
}

// Event bindings
el('primaryFile').addEventListener('change', (ev) => handlePrimaryFile(ev.target.files[0]));
el('btnDemo').addEventListener('click', async () => {
  const demo = buildArmidaleParkrunDemo();
  await loadParsedActivity(demo);
  el('fileStatus').textContent =
    'Loaded synthetic Armidale Parkrun (SportUNE) demo · Gap #1 snaps to paths (with HR dip), Gap #2 traces off-track through the trees.';
});
el('btnRescan').addEventListener('click', () => rescanGaps());
el('btnLayerStreet').addEventListener('click', () => setImagery('street'));
el('btnLayerSat').addEventListener('click', () => setImagery('sat'));
el('btnQuickSat').addEventListener('click', () => setImagery('sat'));
el('btnZoomGap').addEventListener('click', () => fitSelectedGap());
el('btnZoomAll').addEventListener('click', () => fitFullRun());

// Drag-and-drop on load card
const dz = el('dropZone');
dz.addEventListener('dragover', (ev) => {
  ev.preventDefault();
  dz.classList.add('dragover');
});
dz.addEventListener('dragleave', () => dz.classList.remove('dragover'));
dz.addEventListener('drop', (ev) => {
  ev.preventDefault();
  dz.classList.remove('dragover');
  if (ev.dataTransfer?.files?.length) handlePrimaryFile(ev.dataTransfer.files[0]);
});

// Map click adds via-points (routed) or freehand waypoints (offtrack)
if (map) {
  map.on('click', (ev) => {
    const g = state.gaps[state.selectedGapIdx];
    if (!g) return;
    if (g.mode === 'routed') {
      g.viaPts.push([ev.latlng.lat, ev.latlng.lng]);
      computeRoutedForGap(g);
    } else if (g.mode === 'offtrack') {
      g.freehandPts.push([ev.latlng.lat, ev.latlng.lng]);
      updateOfftrackForGap(g);
    }
  });
}

// Mode tab clicks
document.querySelectorAll('.rr-tabs button').forEach((btn) => {
  btn.addEventListener('click', () => {
    const g = state.gaps[state.selectedGapIdx];
    if (!g) return;
    const mode = btn.dataset.mode;
    if (mode === 'routed') computeRoutedForGap(g);
    else if (mode === 'offtrack') updateOfftrackForGap(g);
    else if (mode === 'straight') updateStraightForGap(g);
    else if (mode === 'friend') {
      applyFriendToGap(g);
      renderAll();
    }
  });
});

el('btnReroute').addEventListener('click', () => {
  const g = state.gaps[state.selectedGapIdx];
  if (g) computeRoutedForGap(g);
});
el('btnClearVia').addEventListener('click', () => {
  const g = state.gaps[state.selectedGapIdx];
  if (!g) return;
  g.viaPts = [];
  computeRoutedForGap(g);
});
el('btnUndoFree').addEventListener('click', () => {
  const g = state.gaps[state.selectedGapIdx];
  if (!g || !g.freehandPts.length) return;
  g.freehandPts.pop();
  updateOfftrackForGap(g);
});
el('btnClearFree').addEventListener('click', () => {
  const g = state.gaps[state.selectedGapIdx];
  if (!g) return;
  g.freehandPts = [];
  updateOfftrackForGap(g);
});

// Friend GPX / FIT splice
el('friendFile').addEventListener('change', async (ev) => {
  const f = ev.target.files[0];
  if (!f) return;
  el('friendStatus').textContent = `Reading ${f.name}…`;
  try {
    const lower = f.name.toLowerCase();
    const parsed = lower.endsWith('.gpx')
      ? parseGpxText(await f.text(), f.name)
      : await parseFitOrZip(await f.arrayBuffer(), f.name);
    state.friendTrack = parsed.records;
    state.friendName = f.name;
    const g = state.gaps[state.selectedGapIdx];
    if (g) {
      applyFriendToGap(g);
      renderAll();
    }
  } catch (err) {
    el('friendStatus').textContent = `Could not read partner file: ${err.message}`;
  }
});

el('friendOffsetSlider').addEventListener('input', (ev) => {
  const g = state.gaps[state.selectedGapIdx];
  if (!g) return;
  g.friendOffsetS = Number(ev.target.value);
  el('friendOffsetVal').textContent = `${g.friendOffsetS} s`;
  if (state.friendTrack) {
    applyFriendToGap(g);
    renderAll();
  }
});

el('keepOwnHr').addEventListener('change', (ev) => {
  const g = state.gaps[state.selectedGapIdx];
  if (!g) return;
  g.keepOwnHr = ev.target.checked;
  if (state.friendTrack) {
    applyFriendToGap(g);
    renderAll();
  }
});

// Stop time & HR auto-detect
el('stopSlider').addEventListener('input', (ev) => {
  const g = state.gaps[state.selectedGapIdx];
  if (!g) return;
  g.stopS = Number(ev.target.value);
  renderAll();
});

el('btnAutoPace').addEventListener('click', () => {
  const g = state.gaps[state.selectedGapIdx];
  if (!g) return;
  g.stopS = estimateStopFromPace(g, pathDistanceM(g.activePts), state.baseline.speedMps);
  renderAll();
});

el('btnAutoHr').addEventListener('click', () => {
  const g = state.gaps[state.selectedGapIdx];
  if (!g) return;
  const est = estimateStopFromDailyHr(g, state.dailyHr, state.baseline.hr);
  if (est.found) {
    g.stopS = est.stopS;
    el('dailyHrStatus').textContent =
      `HR dip to ${est.minHr} bpm (< ${Math.round(est.thresholdHr)} bpm) detected — estimated ${est.stopS} s stopped.`;
  } else {
    el('dailyHrStatus').textContent =
      `No deep HR rest dip found inside Gap #${g.gapIndex} (threshold ${Math.round(est.thresholdHr || 0)} bpm). Keeping ${g.stopS} s.`;
  }
  renderAll();
});

el('dailyHrFile').addEventListener('change', async (ev) => {
  const f = ev.target.files[0];
  if (!f) return;
  try {
    const samples = parseDailyHrJsonOrCsv(await f.text());
    if (!samples.length) throw new Error('No valid timestamp/HR pairs found.');
    state.dailyHr = samples;
    el('dailyHrStatus').textContent = `Loaded ${samples.length} daily HR samples from ${f.name}.`;
    renderAll();
  } catch (err) {
    el('dailyHrStatus').textContent = `Could not parse daily HR file: ${err.message}`;
  }
});

// Export GPX
el('btnExport').addEventListener('click', () => {
  if (!state.origTrack.length) return;
  const baseName = (state.runName || 'run').replace(/\.(fit|zip|gpx)$/i, '').replace(/[^a-zA-Z0-9_-]+/g, '_');
  const out = buildRepairedGpx({
    origTrack: state.origTrack,
    gaps: state.gaps,
    dailyHr: state.dailyHr,
    name: `${state.runName} (Repaired)`,
  });
  state.lastExport = out;
  const blob = new Blob([out.xml], { type: 'application/gpx+xml' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `${baseName}_repaired.gpx`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  el('exportSummary').textContent =
    `Downloaded ${baseName}_repaired.gpx · ${out.pointCount} points · ${(out.totalHaversineM / 1000).toFixed(2)} km track length.`;
});

// Keep Leaflet tiles crisp after layout/font settle
window.addEventListener('load', () => map?.invalidateSize());
window.addEventListener('resize', () => map?.invalidateSize());
renderAll();
