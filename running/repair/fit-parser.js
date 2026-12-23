// Pure JS zero-dependency parser for Garmin .FIT and .zip activity files.
// Runs in browsers and Node 24+ using standard DataView + DecompressionStream.

const FIT_EPOCH_OFFSET_SEC = 631065600;
const SEMICIRCLES_TO_DEG = 180.0 / 2 ** 31;

const BASE_TYPES = new Map([
  [0x00, { size: 1, invalid: 0xff, read: (v, p) => v.getUint8(p) }],
  [0x01, { size: 1, invalid: 0x7f, read: (v, p) => v.getInt8(p) }],
  [0x02, { size: 1, invalid: 0xff, read: (v, p) => v.getUint8(p) }],
  [0x83, { size: 2, invalid: 0x7fff, read: (v, p, le) => v.getInt16(p, le) }],
  [0x84, { size: 2, invalid: 0xffff, read: (v, p, le) => v.getUint16(p, le) }],
  [0x85, { size: 4, invalid: 0x7fffffff, read: (v, p, le) => v.getInt32(p, le) }],
  [0x86, { size: 4, invalid: 0xffffffff, read: (v, p, le) => v.getUint32(p, le) }],
  [0x88, { size: 4, invalid: null, read: (v, p, le) => v.getFloat32(p, le) }],
  [0x89, { size: 8, invalid: null, read: (v, p, le) => v.getFloat64(p, le) }],
  [0x0a, { size: 1, invalid: 0x00, read: (v, p) => v.getUint8(p) }],
  [0x8b, { size: 2, invalid: 0x0000, read: (v, p, le) => v.getUint16(p, le) }],
  [0x8c, { size: 4, invalid: 0x00000000, read: (v, p, le) => v.getUint32(p, le) }],
  [0x0d, { size: 1, invalid: 0xff, read: (v, p) => v.getUint8(p) }],
]);

const EVENT_TYPE_NAMES = {
  0: 'start',
  1: 'stop',
  4: 'stop_all',
  8: 'stop_disable',
  9: 'stop_disable_all',
};

function isZip(bytes) {
  return (
    bytes.length >= 4 &&
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    bytes[2] === 0x03 &&
    bytes[3] === 0x04
  );
}

async function inflateRaw(compressedBytes) {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('This browser cannot decompress .zip files. Upload the extracted .fit file instead.');
  }
  const stream = new Blob([compressedBytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  const buf = await new Response(stream).arrayBuffer();
  return new Uint8Array(buf);
}

async function extractFitFromZip(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // Locate End of Central Directory (0x06054b50) walking backwards from the tail.
  const minOffset = Math.max(0, bytes.length - 65557);
  let eocdPos = -1;
  for (let i = bytes.length - 22; i >= minOffset; i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocdPos = i;
      break;
    }
  }
  if (eocdPos < 0) {
    throw new Error('Invalid ZIP archive: end of central directory not found.');
  }

  const totalEntries = view.getUint16(eocdPos + 10, true);
  const cdOffset = view.getUint32(eocdPos + 16, true);
  const decoder = new TextDecoder('utf-8');

  let pos = cdOffset;
  const entries = [];
  for (let i = 0; i < totalEntries; i++) {
    if (pos + 46 > bytes.length || view.getUint32(pos, true) !== 0x02014b50) {
      break;
    }
    const method = view.getUint16(pos + 10, true);
    const compressedSize = view.getUint32(pos + 20, true);
    const uncompressedSize = view.getUint32(pos + 24, true);
    const nameLen = view.getUint16(pos + 28, true);
    const extraLen = view.getUint16(pos + 30, true);
    const commentLen = view.getUint16(pos + 32, true);
    const localHeaderOffset = view.getUint32(pos + 42, true);
    const entryName = decoder.decode(bytes.subarray(pos + 46, pos + 46 + nameLen));
    entries.push({ entryName, method, compressedSize, uncompressedSize, localHeaderOffset });
    pos += 46 + nameLen + extraLen + commentLen;
  }

  const candidates = entries.filter((e) => !e.entryName.endsWith('/'));
  if (!candidates.length) {
    throw new Error('ZIP archive contains no files.');
  }
  const chosen =
    candidates.find((e) => e.entryName.toLowerCase().endsWith('.fit')) ||
    candidates.sort((a, b) => b.uncompressedSize - a.uncompressedSize)[0];

  const lh = chosen.localHeaderOffset;
  if (lh + 30 > bytes.length || view.getUint32(lh, true) !== 0x04034b50) {
    throw new Error('Invalid ZIP local file header.');
  }
  const localNameLen = view.getUint16(lh + 26, true);
  const localExtraLen = view.getUint16(lh + 28, true);
  const dataStart = lh + 30 + localNameLen + localExtraLen;
  const dataEnd = dataStart + chosen.compressedSize;
  if (dataEnd > bytes.length) {
    throw new Error('ZIP archive entry is truncated.');
  }
  const payload = bytes.subarray(dataStart, dataEnd);
  if (chosen.method === 0) return payload;
  if (chosen.method === 8) return await inflateRaw(payload);
  throw new Error(`Unsupported ZIP compression method (${chosen.method}).`);
}

function decodeFitBytes(bytes, name = '') {
  if (bytes.length < 14) {
    throw new Error('File is too small to be a valid .FIT binary.');
  }
  const magic = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]);
  if (magic !== '.FIT') {
    throw new Error('File header does not match Garmin .FIT format.');
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const hdrSize = bytes[0];
  const dataSize = view.getUint32(4, true);
  let pos = hdrSize;
  const end = Math.min(bytes.length, hdrSize + dataSize);

  const defs = new Map();
  const records = [];
  const events = [];
  const sessions = [];
  let lastTimestamp = 0;

  while (pos < end) {
    const rh = bytes[pos++];

    if ((rh & 0x80) === 0 && (rh & 0x40) !== 0) {
      const hasDev = (rh & 0x20) !== 0;
      const lnum = rh & 0x0f;
      if (pos + 5 > end) break;
      const le = bytes[pos + 1] === 0;
      const gnum = view.getUint16(pos + 2, le);
      const nfields = bytes[pos + 4];
      pos += 5;
      if (pos + 3 * nfields > end) break;
      const fields = [];
      let fieldByteLen = 0;
      for (let i = 0; i < nfields; i++) {
        const fnum = bytes[pos + 3 * i];
        const fsize = bytes[pos + 3 * i + 1];
        const btype = bytes[pos + 3 * i + 2];
        fields.push([fnum, fsize, btype]);
        fieldByteLen += fsize;
      }
      pos += 3 * nfields;
      let devSize = 0;
      if (hasDev) {
        if (pos >= end) break;
        const ndev = bytes[pos++];
        if (pos + 3 * ndev > end) break;
        for (let i = 0; i < ndev; i++) {
          devSize += bytes[pos + 1];
          pos += 3;
        }
      }
      defs.set(lnum, { le, gnum, fields, skipLen: fieldByteLen + devSize, devSize });
      continue;
    }

    let lnum;
    if ((rh & 0x80) !== 0) {
      lnum = (rh >> 5) & 0x03;
      const offset = rh & 0x1f;
      if (lastTimestamp > 0) {
        let cand = (lastTimestamp & ~0x1f) + offset;
        if (cand < lastTimestamp) cand += 32;
        lastTimestamp = cand;
      }
    } else {
      lnum = rh & 0x0f;
    }

    const def = defs.get(lnum);
    if (!def) break;

    if (def.gnum !== 18 && def.gnum !== 20 && def.gnum !== 21) {
      pos += def.skipLen;
      continue;
    }

    const raw = new Map();
    for (const [fnum, fsize, btype] of def.fields) {
      if (pos + fsize > end) {
        pos = end;
        break;
      }
      const spec = BASE_TYPES.get(btype);
      if (spec && fsize === spec.size) {
        const val = spec.read(view, pos, def.le);
        if (spec.invalid === null || val !== spec.invalid) {
          if (Number.isFinite(val)) raw.set(fnum, val);
        }
      }
      pos += fsize;
    }
    pos += def.devSize;

    let ts = raw.has(253) ? raw.get(253) : null;
    if (ts !== null) {
      lastTimestamp = ts;
    } else if (lastTimestamp > 0) {
      ts = lastTimestamp;
    }

    if (def.gnum === 18) {
      sessions.push({
        totalElapsedS: raw.has(7) ? raw.get(7) / 1000.0 : null,
        totalTimerS: raw.has(8) ? raw.get(8) / 1000.0 : null,
        totalDistanceM: raw.has(9) ? raw.get(9) / 100.0 : null,
      });
    } else if (def.gnum === 21 && ts !== null) {
      const event = raw.has(0) ? raw.get(0) : null;
      const eventType = raw.has(1) ? raw.get(1) : null;
      events.push({
        t: ts + FIT_EPOCH_OFFSET_SEC,
        event,
        eventType,
        eventTypeName: eventType !== null ? EVENT_TYPE_NAMES[eventType] || String(eventType) : null,
      });
    } else if (def.gnum === 20 && ts !== null) {
      if (!raw.has(0) || !raw.has(1)) continue;
      const eleRaw = raw.has(78) ? raw.get(78) : raw.has(2) ? raw.get(2) : null;
      const spdRaw = raw.has(73) ? raw.get(73) : raw.has(6) ? raw.get(6) : null;
      const fracCad = raw.has(53) ? raw.get(53) / 128.0 : 0;
      records.push({
        t: ts + FIT_EPOCH_OFFSET_SEC,
        lat: raw.get(0) * SEMICIRCLES_TO_DEG,
        lon: raw.get(1) * SEMICIRCLES_TO_DEG,
        dist: raw.has(5) ? raw.get(5) / 100.0 : null,
        ele: eleRaw !== null ? eleRaw / 5.0 - 500.0 : null,
        spd: spdRaw !== null ? spdRaw / 1000.0 : null,
        hr: raw.has(3) ? raw.get(3) : null,
        cad: raw.has(4) ? 2.0 * (raw.get(4) + fracCad) : null,
      });
    }
  }

  records.sort((a, b) => a.t - b.t);
  const session = sessions[0] || { totalDistanceM: null, totalTimerS: null, totalElapsedS: null };

  return {
    sourceFormat: 'fit',
    name,
    records,
    events,
    session,
  };
}

export async function parseFitOrZip(arrayBuffer, filename = '') {
  const input = arrayBuffer instanceof Uint8Array ? arrayBuffer : new Uint8Array(arrayBuffer);
  const fitBytes = isZip(input) ? await extractFitFromZip(input) : input;
  return decodeFitBytes(fitBytes, filename);
}
