// Minimal ZIP reader for a single entry.
// Supports stored (0) and deflate (8). Uses central directory for robustness.

import zlib from 'node:zlib';

function u16(buf, off) {
  return buf.readUInt16LE(off);
}

function u32(buf, off) {
  return buf.readUInt32LE(off);
}

function findEocd(buf) {
  // EOCD signature: 0x06054b50
  // EOCD can have a comment up to 65535 bytes.
  const max = Math.max(0, buf.length - 22 - 0xffff);
  for (let i = buf.length - 22; i >= max; i--) {
    if (buf[i] === 0x50 && buf[i + 1] === 0x4b && buf[i + 2] === 0x05 && buf[i + 3] === 0x06) return i;
  }
  return -1;
}

export function unzipSingleFile(zipBytes) {
  const buf = Buffer.isBuffer(zipBytes) ? zipBytes : Buffer.from(zipBytes || '');
  const eocd = findEocd(buf);
  if (eocd < 0) throw new Error('ZIP inválido (EOCD no encontrado)');

  const totalEntries = u16(buf, eocd + 10);
  const cdSize = u32(buf, eocd + 12);
  const cdOffset = u32(buf, eocd + 16);
  if (!totalEntries) throw new Error('ZIP vacío');
  if (cdOffset + cdSize > buf.length) throw new Error('ZIP inválido (central directory fuera de rango)');

  // Iterate central directory entries; pick the first XML entry (SUNAT CDR) if present.
  let off = cdOffset;
  const entries = [];
  for (let i = 0; i < totalEntries; i++) {
    const sig = u32(buf, off);
    if (sig !== 0x02014b50) break;

    const compression = u16(buf, off + 10);
    const compSize = u32(buf, off + 20);
    const uncompSize = u32(buf, off + 24);
    const nameLen = u16(buf, off + 28);
    const extraLen = u16(buf, off + 30);
    const commentLen = u16(buf, off + 32);
    const localOffset = u32(buf, off + 42);
    const nameStart = off + 46;
    const name = buf.slice(nameStart, nameStart + nameLen).toString('utf8');

    entries.push({ name, compression, compSize, uncompSize, localOffset });
    off = nameStart + nameLen + extraLen + commentLen;
  }

  if (!entries.length) throw new Error('ZIP inválido (sin entries)');

  const pick =
    entries.find((e) => String(e.name).toLowerCase().endsWith('.xml') && e.uncompSize > 0) ||
    entries.find((e) => String(e.name).toLowerCase().endsWith('.xml')) ||
    entries.find((e) => e.uncompSize > 0) ||
    entries[0];

  const { name, compression, compSize, uncompSize, localOffset } = pick;

  // Local file header signature: 0x04034b50
  const localSig = u32(buf, localOffset);
  if (localSig !== 0x04034b50) throw new Error('ZIP inválido (local header)');
  const localNameLen = u16(buf, localOffset + 26);
  const localExtraLen = u16(buf, localOffset + 28);
  const dataStart = localOffset + 30 + localNameLen + localExtraLen;
  const dataEnd = dataStart + compSize;
  if (dataEnd > buf.length) throw new Error('ZIP inválido (data fuera de rango)');

  const comp = buf.slice(dataStart, dataEnd);

  if (compression === 0) {
    return { fileName: name, fileBytes: comp, uncompressedSize: comp.length };
  }
  if (compression === 8) {
    const out = zlib.inflateRawSync(comp);
    if (uncompSize && out.length !== uncompSize) {
      // Ignore mismatch.
    }
    return { fileName: name, fileBytes: out, uncompressedSize: out.length };
  }

  throw new Error(`ZIP: compresión no soportada (${compression})`);
}
