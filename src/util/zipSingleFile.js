// Minimal ZIP builder for a single file (no compression).
// Avoids extra dependencies; good enough for SUNAT-style payloads.

import { Buffer } from 'node:buffer';

function crc32(buf) {
  // Table-driven CRC32 (IEEE 802.3)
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

export function zipSingleFile(fileName, fileBytes) {
  const name = Buffer.from(String(fileName || ''), 'utf8');
  const data = Buffer.isBuffer(fileBytes) ? fileBytes : Buffer.from(String(fileBytes ?? ''), 'utf8');

  const crc = crc32(data);
  const size = data.length;

  // Local file header
  const localHeader = Buffer.concat([
    u32(0x04034b50),
    u16(20), // version needed
    u16(0), // flags
    u16(0), // compression (store)
    u16(0), // mod time
    u16(0), // mod date
    u32(crc),
    u32(size),
    u32(size),
    u16(name.length),
    u16(0), // extra len
    name
  ]);

  const localOffset = 0;
  const localRecord = Buffer.concat([localHeader, data]);

  // Central directory header
  const centralHeader = Buffer.concat([
    u32(0x02014b50),
    u16(20), // version made by
    u16(20), // version needed
    u16(0),
    u16(0),
    u16(0),
    u16(0),
    u32(crc),
    u32(size),
    u32(size),
    u16(name.length),
    u16(0), // extra
    u16(0), // comment
    u16(0), // disk
    u16(0), // internal attrs
    u32(0), // external attrs
    u32(localOffset),
    name
  ]);

  const centralDir = centralHeader;
  const centralOffset = localRecord.length;

  const eocd = Buffer.concat([
    u32(0x06054b50),
    u16(0),
    u16(0),
    u16(1),
    u16(1),
    u32(centralDir.length),
    u32(centralOffset),
    u16(0) // comment
  ]);

  return Buffer.concat([localRecord, centralDir, eocd]);
}
