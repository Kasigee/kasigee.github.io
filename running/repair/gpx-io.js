// Zero-dependency GPX I/O, geometry, gap detection, HR/pace unpause estimation,
// friend-track splicing, and SportUNE public parkrun demo generator.
// Works in modern browsers and Node 24+.

const GPX_NS = 'http://www.topografix.com/GPX/1/1';
const GPXTPX_NS = 'http://www.garmin.com/xmlschemas/TrackPointExtension/v1';

export function haversineM(lat1, lon1, lat2, lon2) {
  const R = 6371000.0;
  const r = Math.PI / 180.0;
  const dp = (lat2 - lat1) * r;
  const dl = (lon2 - lon1) * r;
  const a =
    Math.sin(dp / 2.0) ** 2 +
    Math.cos(lat1 * r) * Math.cos(lat2 * r) * Math.sin(dl / 2.0) ** 2;
  return 2.0 * R * Math.asin(Math.min(1.0, Math.sqrt(a)));
}

export function cumulativeDistances(pts) {
  const out = [0];
  for (let i = 1; i < pts.length; i++) {
    out.push(out[i - 1] + haversineM(pts[i - 1][0], pts[i - 1][1], pts[i][0], pts[i][1]));
  }
  return out;
}

export function pathDistanceM(pts) {
  if (!pts || pts.length < 2) return 0;
  const d = cumulativeDistances(pts);
  return d[d.length - 1];
}

export function interpolate1D(xs, ys, x) {
  if (!xs.length || !ys.length) return null;
  if (x <= xs[0]) return ys[0];
  if (x >= xs[xs.length - 1]) return ys[ys.length - 1];
  for (let i = 0; i < xs.length - 1; i++) {
    if (xs[i] <= x && x <= xs[i + 1]) {
      const span = xs[i + 1] - xs[i];
      const f = span > 0 ? (x - xs[i]) / span : 0;
      return ys[i] + f * (ys[i + 1] - ys[i]);
    }
  }
  return ys[ys.length - 1];
}

export function interpolatePolyline(pts, dists, u) {
  if (!pts.length) return [0, 0];
  if (pts.length === 1 || u <= 0) return pts[0];
  const total = dists[dists.length - 1];
  if (total <= 0 || u >= 1) return pts[pts.length - 1];
  const target = u * total;
  for (let i = 0; i < dists.length - 1; i++) {
    if (dists[i] <= target && target <= dists[i + 1]) {
      const seg = dists[i + 1] - dists[i];
      const f = seg > 0 ? (target - dists[i]) / seg : 0;
      return [
        pts[i][0] + f * (pts[i + 1][0] - pts[i][0]),
        pts[i][1] + f * (pts[i + 1][1] - pts[i][1]),
      ];
    }
  }
  return pts[pts.length - 1];
}

export function ensureEndpoints(pts, start, end) {
  const out = pts.map((p) => [Number(p[0]), Number(p[1])]);
  if (!out.length) return [[start[0], start[1]], [end[0], end[1]]];
  if (haversineM(start[0], start[1], out[0][0], out[0][1]) > 1.0) {
    out.unshift([start[0], start[1]]);
  } else {
    out[0] = [start[0], start[1]];
  }
  const last = out[out.length - 1];
  if (haversineM(end[0], end[1], last[0], last[1]) > 1.0) {
    out.push([end[0], end[1]]);
  } else {
    out[out.length - 1] = [end[0], end[1]];
  }
  return out;
}

export function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]
    : 0.5 * (sorted[mid - 1] + sorted[mid]);
}

function parseGpxNodeRegex(xmlText) {
  const records = [];
  const trkptRe = /<trkpt\b([^>]*)>([\s\S]*?)<\/trkpt>/gi;
  let match;
  while ((match = trkptRe.exec(xmlText)) !== null) {
    const attrs = match[1];
    const body = match[2];
    const latM = attrs.match(/\blat=["']([^"']+)["']/i);
    const lonM = attrs.match(/\blon=["']([^"']+)["']/i);
    const timeM = body.match(/<time[^>]*>([^<]+)<\/time>/i);
    if (!latM || !lonM || !timeM) continue;
    const lat = parseFloat(latM[1]);
    const lon = parseFloat(lonM[1]);
    const tMs = Date.parse(timeM[1].trim());
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || !Number.isFinite(tMs)) continue;
    const eleM = body.match(/<ele[^>]*>([^<]+)<\/ele>/i);
    const hrM = body.match(/<(?:[a-z0-9_-]+:)?hr[^>]*>([^<]+)<\/(?:[a-z0-9_-]+:)?hr>/i);
    const cadM = body.match(/<(?:[a-z0-9_-]+:)?cad[^>]*>([^<]+)<\/(?:[a-z0-9_-]+:)?cad>/i);
    const ele = eleM ? parseFloat(eleM[1]) : null;
    const hr = hrM ? parseFloat(hrM[1]) : null;
    const cadRaw = cadM ? parseFloat(cadM[1]) : null;
    records.push({
      t: tMs / 1000.0,
      lat,
      lon,
      ele: Number.isFinite(ele) ? ele : null,
      dist: null,
      spd: null,
      hr: Number.isFinite(hr) ? hr : null,
      // gpxtpx:cad stores rpm; convert to running steps/min when <= 125
      cad: Number.isFinite(cadRaw) ? (cadRaw <= 125 ? cadRaw * 2.0 : cadRaw) : null,
    });
  }
  return records;
}

export function parseGpxText(xmlText, filename = '') {
  let records = [];
  if (typeof DOMParser !== 'undefined') {
    const doc = new DOMParser().parseFromString(xmlText, 'application/xml');
    if (doc.querySelector('parsererror')) {
      throw new Error('Could not parse GPX XML. Make sure the file is a valid .gpx export.');
    }
    const nodes = doc.querySelectorAll('trkpt');
    nodes.forEach((el) => {
      const lat = parseFloat(el.getAttribute('lat'));
      const lon = parseFloat(el.getAttribute('lon'));
      const timeEl = el.querySelector('time');
      if (!Number.isFinite(lat) || !Number.isFinite(lon) || !timeEl) return;
      const tMs = Date.parse(timeEl.textContent.trim());
      if (!Number.isFinite(tMs)) return;
      const eleEl = el.querySelector('ele');
      const hrEl = el.querySelector('hr') || el.getElementsByTagNameNS('*', 'hr')[0];
      const cadEl = el.querySelector('cad') || el.getElementsByTagNameNS('*', 'cad')[0];
      const ele = eleEl ? parseFloat(eleEl.textContent) : null;
      const hr = hrEl ? parseFloat(hrEl.textContent) : null;
      const cadRaw = cadEl ? parseFloat(cadEl.textContent) : null;
      records.push({
        t: tMs / 1000.0,
        lat,
        lon,
        ele: Number.isFinite(ele) ? ele : null,
        dist: null,
        spd: null,
        hr: Number.isFinite(hr) ? hr : null,
        cad: Number.isFinite(cadRaw) ? (cadRaw <= 125 ? cadRaw * 2.0 : cadRaw) : null,
      });
    });
  } else {
    records = parseGpxNodeRegex(xmlText);
  }

  if (records.length < 2) {
    throw new Error('GPX file contains fewer than two timestamped trackpoints.');
  }
  records.sort((a, b) => a.t - b.t);

  // Fill cumulative distance & instantaneous speed when absent (GPX files).
  let cumDist = 0;
  let totalTimerS = 0;
  for (let i = 0; i < records.length; i++) {
    if (i > 0) {
      const dt = records[i].t - records[i - 1].t;
      const d = haversineM(records[i - 1].lat, records[i - 1].lon, records[i].lat, records[i].lon);
      if (dt > 0 && dt <= 10) {
        cumDist += d;
        totalTimerS += dt;
        records[i].spd = d / dt;
      }
    }
    records[i].dist = cumDist;
  }

  return {
    sourceFormat: 'gpx',
    name: filename,
    records,
    events: [],
    session: {
      totalDistanceM: cumDist,
      totalTimerS,
      totalElapsedS: records[records.length - 1].t - records[0].t,
    },
  };
}

export function parseDailyHrJsonOrCsv(text) {
  const trimmed = (text || '').trim();
  if (!trimmed) return [];
  const out = [];

  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    const parsed = JSON.parse(trimmed);
    const list = Array.isArray(parsed)
      ? parsed
      : Array.isArray(parsed.heartRateValues)
        ? parsed.heartRateValues
        : Array.isArray(parsed.samples)
          ? parsed.samples
          : [];
    for (const item of list) {
      if (Array.isArray(item) && item.length >= 2 && item[0] != null && item[1] != null) {
        const rawT = Number(item[0]);
        const hr = Number(item[1]);
        if (Number.isFinite(rawT) && Number.isFinite(hr) && hr >= 30 && hr <= 230) {
          out.push({ t: rawT > 1e11 ? rawT / 1000.0 : rawT, hr });
        }
      } else if (item && typeof item === 'object') {
        const rawT = item.t ?? item.timestamp ?? item.timestampGMT ?? item.time;
        const hr = Number(item.hr ?? item.heartRate ?? item.value);
        if (rawT == null || !Number.isFinite(hr) || hr < 30 || hr > 230) continue;
        const numT = typeof rawT === 'string' && !/^\d+(\.\d+)?$/.test(rawT.trim())
          ? Date.parse(rawT) / 1000.0
          : Number(rawT) > 1e11
            ? Number(rawT) / 1000.0
            : Number(rawT);
        if (Number.isFinite(numT)) out.push({ t: numT, hr });
      }
    }
  } else {
    const lines = trimmed.split(/\r?\n/);
    for (const line of lines) {
      const cols = line.split(',').map((s) => s.trim());
      if (cols.length < 2) continue;
      const hr = parseFloat(cols[1]);
      if (!Number.isFinite(hr) || hr < 30 || hr > 230) continue;
      let t;
      if (/^\d+(\.\d+)?$/.test(cols[0])) {
        const v = Number(cols[0]);
        t = v > 1e11 ? v / 1000.0 : v;
      } else {
        t = Date.parse(cols[0]) / 1000.0;
      }
      if (Number.isFinite(t)) out.push({ t, hr });
    }
  }

  out.sort((a, b) => a.t - b.t);
  return out;
}

export function detectGaps(records, { minDtS = 10, minDistM = 30 } = {}) {
  const gaps = [];
  for (let i = 0; i < records.length - 1; i++) {
    const r1 = records[i];
    const r2 = records[i + 1];
    const dtGapS = r2.t - r1.t;
    const straightM = haversineM(r1.lat, r1.lon, r2.lat, r2.lon);
    if (dtGapS > minDtS && straightM >= minDistM) {
      const ele1 = r1.ele != null ? r1.ele : 0;
      const ele2 = r2.ele != null ? r2.ele : ele1;
      gaps.push({
        gapIndex: gaps.length + 1,
        afterRecIdx: i,
        tPause: r1.t,
        tResume: r2.t,
        dtGapS,
        start: [r1.lat, r1.lon],
        end: [r2.lat, r2.lon],
        ele1,
        ele2,
        hr1: r1.hr != null ? r1.hr : null,
        hr2: r2.hr != null ? r2.hr : null,
        straightM,
        enabled: true,
        mode: 'routed', // 'routed' | 'offtrack' | 'straight' | 'friend'
        viaPts: [],
        freehandPts: [],
        stopS: 0,
        activePts: [[r1.lat, r1.lon], [r2.lat, r2.lon]],
        activeEles: [ele1, ele2],
        friendHrs: null,
        friendOffsetS: 0,
        keepOwnHr: true,
        streets: [],
        routeSource: 'straight',
        eleSource: 'linear',
      });
    }
  }
  return gaps;
}

export function estimateRunningBaseline(records) {
  const speeds = [];
  const hrs = [];
  for (let i = 0; i < records.length; i++) {
    let spd = records[i].spd;
    if (spd == null && i > 0) {
      const dt = records[i].t - records[i - 1].t;
      if (dt > 0 && dt <= 10) {
        spd = haversineM(records[i - 1].lat, records[i - 1].lon, records[i].lat, records[i].lon) / dt;
      }
    }
    if (spd != null && spd > 2.0 && spd < 8.0) {
      speeds.push(spd);
      if (records[i].hr != null && records[i].hr >= 50) {
        hrs.push(records[i].hr);
      }
    }
  }
  const speedMps = median(speeds) ?? 3.0;
  const hr = median(hrs) ?? 135;
  return {
    speedMps,
    paceSecKm: 1000.0 / speedMps,
    hr,
  };
}

export function estimateStopFromPace(gap, distM, baselineSpeedMps) {
  if (!Number.isFinite(baselineSpeedMps) || baselineSpeedMps <= 0) return 0;
  const expectedRunS = distM / baselineSpeedMps;
  const stop = Math.round(gap.dtGapS - expectedRunS);
  const maxStop = Math.max(0, Math.floor(gap.dtGapS - 5));
  return Math.max(0, Math.min(maxStop, stop));
}

export function estimateStopFromDailyHr(gap, dailyHr, baselineHr = 135) {
  const anchors = [];
  if (gap.hr1 != null) anchors.push({ t: gap.tPause, hr: gap.hr1 });
  for (const d of dailyHr || []) {
    if (d.t > gap.tPause && d.t < gap.tResume) anchors.push(d);
  }
  if (gap.hr2 != null) anchors.push({ t: gap.tResume, hr: gap.hr2 });
  anchors.sort((a, b) => a.t - b.t);

  if (anchors.length < 2) {
    return { found: false, stopS: 0, tRestart: gap.tPause, minHr: null, thresholdHr: null };
  }
  const thresholdHr = Math.max(105, baselineHr - 20);
  let minIdx = 0;
  for (let i = 1; i < anchors.length; i++) {
    if (anchors[i].hr < anchors[minIdx].hr) minIdx = i;
  }
  const minHr = anchors[minIdx].hr;
  const endHr = anchors[anchors.length - 1].hr;
  if (minHr < thresholdHr && endHr > minHr + 12) {
    const midHr = 0.5 * (minHr + endHr);
    for (let k = minIdx; k < anchors.length - 1; k++) {
      const a = anchors[k];
      const b = anchors[k + 1];
      if (a.hr <= midHr && midHr <= b.hr && b.hr > a.hr) {
        const tRestart = a.t + ((midHr - a.hr) / (b.hr - a.hr)) * (b.t - a.t);
        const maxStop = Math.max(0, Math.floor(gap.dtGapS - 5));
        const stopS = Math.max(0, Math.min(maxStop, Math.round(tRestart - gap.tPause)));
        return { found: true, stopS, tRestart: gap.tPause + stopS, minHr, thresholdHr };
      }
    }
  }
  return { found: false, stopS: 0, tRestart: gap.tPause, minHr, thresholdHr };
}

export function spliceFriendTrack(gap, friendRecords, offsetS = 0, keepOwnHr = true) {
  if (!friendRecords || !friendRecords.length) {
    return { ok: false, reason: 'No mate track loaded.', matchedCount: 0 };
  }
  const t1 = gap.tPause + offsetS;
  const t2 = gap.tResume + offsetS;
  const sliced = friendRecords.filter((p) => p.t >= t1 && p.t <= t2);
  if (sliced.length < 2) {
    return {
      ok: false,
      reason: `Only ${sliced.length} matching point(s) in window. Adjust clock offset or check dates.`,
      matchedCount: sliced.length,
    };
  }
  const pts = [gap.start, ...sliced.map((p) => [p.lat, p.lon]), gap.end];
  const eles = [
    gap.ele1,
    ...sliced.map((p) => (p.ele != null ? p.ele : gap.ele1)),
    gap.ele2,
  ];
  const hrs = keepOwnHr
    ? null
    : [gap.hr1, ...sliced.map((p) => (p.hr != null ? p.hr : null)), gap.hr2];
  return {
    ok: true,
    pts,
    eles,
    hrs,
    matchedCount: sliced.length,
  };
}

export function interpolateGapHr(timestamps, gap, dailyHr = []) {
  const anchors = [];
  if (gap.hr1 != null) anchors.push([gap.tPause, gap.hr1]);
  for (const d of dailyHr || []) {
    if (d.t > gap.tPause && d.t < gap.tResume) anchors.push([d.t, d.hr]);
  }
  if (gap.hr2 != null) anchors.push([gap.tResume, gap.hr2]);
  anchors.sort((a, b) => a[0] - b[0]);
  if (!anchors.length) return timestamps.map(() => null);
  const xs = anchors.map((a) => a[0]);
  const ys = anchors.map((a) => a[1]);
  return timestamps.map((t) => Math.round(interpolate1D(xs, ys, t)));
}

export function computeOriginalMovingTotals(origTrack, gaps, session = null) {
  const gapIdxSet = new Set(gaps.map((g) => g.afterRecIdx));
  let havNoGapM = 0;
  let timerNoGapS = 0;
  for (let i = 0; i < origTrack.length - 1; i++) {
    if (gapIdxSet.has(i)) continue;
    const dt = origTrack[i + 1].t - origTrack[i].t;
    if (dt > 0 && dt <= 10) {
      timerNoGapS += dt;
      havNoGapM += haversineM(
        origTrack[i].lat,
        origTrack[i].lon,
        origTrack[i + 1].lat,
        origTrack[i + 1].lon
      );
    }
  }
  const distanceM =
    session && session.totalDistanceM != null && session.totalDistanceM > 0
      ? session.totalDistanceM
      : havNoGapM;
  const timerS =
    session && session.totalTimerS != null && session.totalTimerS > 0
      ? session.totalTimerS
      : timerNoGapS;
  return { distanceM, havNoGapM, timerS };
}

function escapeXml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function buildRepairedGpx({ origTrack, gaps, dailyHr = [], name = 'Repaired Run' }) {
  const gapByIdx = new Map();
  for (const g of gaps) {
    if (g.enabled) gapByIdx.set(g.afterRecIdx, g);
  }

  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<gpx version="1.1" creator="kasimirgregory.com Run Repair" xmlns="${GPX_NS}" xmlns:gpxtpx="${GPXTPX_NS}">`,
    `  <metadata><time>${new Date(origTrack[0].t * 1000).toISOString().replace('.000Z', 'Z')}</time></metadata>`,
    `  <trk><name>${escapeXml(name)}</name><type>running</type><trkseg>`,
  ];

  let pointCount = 0;
  let totalHaversineM = 0;
  let addedMovingS = 0;
  let addedStoppedS = 0;
  let addedDistM = 0;
  let prevLatLon = null;

  const pushPt = (lat, lon, ele, t, hr, cadSpm) => {
    lines.push(`    <trkpt lat="${lat.toFixed(7)}" lon="${lon.toFixed(7)}">`);
    if (ele != null && Number.isFinite(ele)) {
      lines.push(`      <ele>${ele.toFixed(2)}</ele>`);
    }
    const iso = new Date(Math.round(t) * 1000).toISOString().replace('.000Z', 'Z');
    lines.push(`      <time>${iso}</time>`);
    if (hr != null || cadSpm != null) {
      lines.push('      <extensions><gpxtpx:TrackPointExtension>');
      if (hr != null && Number.isFinite(hr)) {
        lines.push(`        <gpxtpx:hr>${Math.round(hr)}</gpxtpx:hr>`);
      }
      if (cadSpm != null && Number.isFinite(cadSpm)) {
        lines.push(`        <gpxtpx:cad>${Math.round(cadSpm / 2.0)}</gpxtpx:cad>`);
      }
      lines.push('      </gpxtpx:TrackPointExtension></extensions>');
    }
    lines.push('    </trkpt>');
    pointCount++;
    if (prevLatLon) {
      totalHaversineM += haversineM(prevLatLon[0], prevLatLon[1], lat, lon);
    }
    prevLatLon = [lat, lon];
  };

  for (let i = 0; i < origTrack.length; i++) {
    const p = origTrack[i];
    pushPt(p.lat, p.lon, p.ele, p.t, p.hr, p.cad);

    const g = gapByIdx.get(i);
    if (!g || i >= origTrack.length - 1) continue;

    const pts = g.activePts && g.activePts.length >= 2 ? g.activePts : [g.start, g.end];
    const dists = cumulativeDistances(pts);
    const totalD = dists[dists.length - 1];
    const uCoords = totalD > 0 ? dists.map((d) => d / totalD) : pts.map((_, k) => k / Math.max(pts.length - 1, 1));
    const eles =
      g.activeEles && g.activeEles.length === pts.length
        ? g.activeEles
        : pts.map((_, k) => g.ele1 + (g.ele2 - g.ele1) * uCoords[k]);

    const stopS = Math.max(0, Math.min(Math.floor(g.dtGapS - 5), Math.round(g.stopS || 0)));
    const tStartRun = g.tPause + stopS;
    const tEndRun = g.tResume;
    const runDur = tEndRun - tStartRun;

    addedDistM += totalD;
    addedStoppedS += stopS;
    addedMovingS += runDur;

    const synthTs = [];
    for (let t = Math.floor(tStartRun) + 1; t < Math.floor(tEndRun); t++) {
      synthTs.push(t);
    }

    let synthHrs;
    if (g.mode === 'friend' && !g.keepOwnHr && Array.isArray(g.friendHrs) && g.friendHrs.length === pts.length) {
      const fValid = uCoords.map((u, idx) => [u, g.friendHrs[idx]]).filter((pair) => pair[1] != null);
      const fu = fValid.map((pair) => pair[0]);
      const fh = fValid.map((pair) => pair[1]);
      synthHrs = synthTs.map((t) => {
        const u = runDur > 0 ? (t - tStartRun) / runDur : 0.5;
        return fu.length ? Math.round(interpolate1D(fu, fh, u)) : null;
      });
    } else {
      synthHrs = interpolateGapHr(synthTs, g, dailyHr);
    }

    for (let k = 0; k < synthTs.length; k++) {
      const t = synthTs[k];
      const u = runDur > 0 ? (t - tStartRun) / runDur : 0.5;
      const [lat, lon] = interpolatePolyline(pts, dists, u);
      const ele = interpolate1D(uCoords, eles, u);
      pushPt(lat, lon, ele, t, synthHrs[k], null);
    }
  }

  lines.push('  </trkseg></trk></gpx>');
  return {
    xml: lines.join('\n'),
    pointCount,
    totalHaversineM,
    addedMovingS,
    addedStoppedS,
    addedDistM,
  };
}

// Public synthetic SportUNE / Armidale parkrun demo loop (zero personal data).
// Demonstrates both a road/path bend (Gap #1, with a 40s HR rest dip) and an
// off-track "through the trees" parkland section (Gap #2, best traced on Satellite).
export function buildArmidaleParkrunDemo() {
  const startUnix = Math.floor(Date.UTC(2026, 11, 19, 21, 0, 0) / 1000); // Sun 08:00 AEDT
  const paceMps = 3.33; // ~5:00/km

  // Waypoints around public UNE campus / Clarks Rd / green fields & trees east of Clarks Rd.
  const segA = [
    [-30.48760, 151.64430],
    [-30.48640, 151.64355],
    [-30.48520, 151.64345],
    [-30.48410, 151.64395],
    [-30.48365, 151.64485],
  ];
  // Gap #1 (~330 m routed down Clarks Road, 139 s = 40 s HR rest dip + 99 s run at ~5:00/km)
  const segB = [
    [-30.48640, 151.64510],
    [-30.48645, 151.64575],
    [-30.48660, 151.64625],
  ];
  // Gap #2 (~355 m off-track across open green fields / trees east of Clarks Rd, 108 s at ~5:00/km)
  const segC = [
    [-30.48905, 151.64760],
    [-30.48935, 151.64665],
    [-30.48900, 151.64555],
    [-30.48830, 151.64485],
    [-30.48770, 151.64440],
  ];

  const records = [];
  let tCursor = startUnix;
  let distCursor = 0;

  const appendSegment = (waypoints, baseHr, hrDrift) => {
    const dists = cumulativeDistances(waypoints);
    const totalD = dists[dists.length - 1];
    const durS = Math.max(10, Math.round(totalD / paceMps));
    for (let s = 0; s <= durS; s++) {
      const u = s / durS;
      const [lat, lon] = interpolatePolyline(waypoints, dists, u);
      const ele = 986 + 6 * Math.sin(u * Math.PI) + 2 * Math.cos(lat * 400);
      const hr = Math.round(baseHr + hrDrift * u + 2 * Math.sin(s / 14));
      records.push({
        t: tCursor,
        lat,
        lon,
        ele,
        dist: distCursor + u * totalD,
        spd: paceMps,
        hr,
        cad: 174 + Math.round(2 * Math.sin(s / 18)),
      });
      if (s < durS) tCursor += 1;
    }
    distCursor += totalD;
  };

  appendSegment(segA, 134, 10);
  const gap1StartT = tCursor;
  tCursor += 139; // 40 s stationary + ~99 s running (~330 m down Clarks Rd)
  appendSegment(segB, 144, 4);
  const gap2StartT = tCursor;
  tCursor += 108; // ~355 m off-track through trees/fields at ~5:00/km
  appendSegment(segC, 148, 5);

  // Synthetic 1-minute daily HR series spanning the demo run,
  // including a clear rest dip during Gap #1 so "Auto-detect from HR" shows off.
  const dailyHr = [];
  for (let t = startUnix - 120; t <= tCursor + 120; t += 60) {
    let hr = 142;
    if (t < startUnix) {
      hr = 68;
    } else if (t >= gap1StartT && t <= gap1StartT + 50) {
      hr = 104;
    } else if (t > gap1StartT + 50 && t <= gap1StartT + 110) {
      hr = 118;
    } else if (t > gap1StartT + 110 && t < gap1StartT + 139) {
      hr = 138;
    } else if (t >= gap2StartT && t <= gap2StartT + 108) {
      hr = 147;
    } else if (t > tCursor) {
      hr = 112;
    } else {
      hr = 141 + Math.round(4 * Math.sin((t - startUnix) / 120));
    }
    dailyHr.push({ t, hr });
  }

  return {
    sourceFormat: 'demo',
    name: 'Armidale Parkrun (SportUNE demo)',
    records,
    events: [],
    session: {
      totalDistanceM: distCursor,
      totalTimerS: records.length,
      totalElapsedS: tCursor - startUnix,
    },
    dailyHr,
  };
}
