// Minimal ZIP builder for multiple files (no compression).
// Avoids extra dependencies; good enough for report bundles.

import { Buffer } from 'node:buffer';

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function u16(n) {
  const b = Buffer.alloc(2);
  b.writeUInt16LE(n & 0xffff, 0);
  return b;
}

function u32(n) {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n >>> 0, 0);
  return b;
}

export function zipFiles(entries) {
  const files = Array.isArray(entries) ? entries : [];
  if (!files.length) throw new Error('ZIP: no hay archivos');

  let offset = 0;
  const locals = [];
  const centrals = [];

  for (const e of files) {
    const name = Buffer.from(String(e?.name || ''), 'utf8');
    if (!name.length) continue;
    const data = Buffer.isBuffer(e?.bytes) ? e.bytes : Buffer.from(String(e?.bytes ?? ''), 'utf8');
    const crc = crc32(data);
    const size = data.length;

    const localHeader = Buffer.concat([
      u32(0x04034b50),
      u16(20),
      u16(0),
      u16(0),
      u16(0),
      u16(0),
      u32(crc),
      u32(size),
      u32(size),
      u16(name.length),
      u16(0),
      name
    ]);

    const localRecord = Buffer.concat([localHeader, data]);
    locals.push(localRecord);

    const centralHeader = Buffer.concat([
      u32(0x02014b50),
      u16(20),
      u16(20),
      u16(0),
      u16(0),
      u16(0),
      u16(0),
      u32(crc),
      u32(size),
      u32(size),
      u16(name.length),
      u16(0),
      u16(0),
      u16(0),
      u16(0),
      u32(0),
      u32(offset),
      name
    ]);
    centrals.push(centralHeader);

    offset += localRecord.length;
  }

  const centralDir = Buffer.concat(centrals);
  const centralOffset = offset;
  const eocd = Buffer.concat([
    u32(0x06054b50),
    u16(0),
    u16(0),
    u16(centrals.length),
    u16(centrals.length),
    u32(centralDir.length),
    u32(centralOffset),
    u16(0)
  ]);

  return Buffer.concat([...locals, centralDir, eocd]);
}
