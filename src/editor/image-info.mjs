// Read bounded raster headers without decoding pixels. Unknown/malformed dimensions
// are ordinary files: neither the browser preview nor model image path decodes them.
export function imageInfo(b) {
  let mime, width, height;
  try {
    if (b.length >= 24 && b.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10])) && b.toString('ascii', 12, 16) === 'IHDR') {
      mime = 'image/png'; width = b.readUInt32BE(16); height = b.readUInt32BE(20);
    } else if (b.length >= 10 && /^GIF8[79]a$/.test(b.toString('ascii', 0, 6))) {
      mime = 'image/gif'; width = b.readUInt16LE(6); height = b.readUInt16LE(8);
    } else if (b.length >= 4 && b[0] === 255 && b[1] === 216) {
      for (let i = 2; i + 3 < b.length;) {
        if (b[i++] !== 255) return null;
        while (b[i] === 255) i++;
        const marker = b[i++];
        if (marker === 0xda || marker === 0xd9) break;
        if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
        const length = b.readUInt16BE(i);
        if (length < 2 || i + length > b.length) return null;
        if ([0xc0,0xc1,0xc2,0xc3,0xc5,0xc6,0xc7,0xc9,0xca,0xcb,0xcd,0xce,0xcf].includes(marker)) {
          if (length < 8) return null;
          mime = 'image/jpeg'; height = b.readUInt16BE(i + 3); width = b.readUInt16BE(i + 5); break;
        }
        i += length;
      }
    } else if (b.length >= 20 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') {
      for (let i = 12; i + 8 <= b.length;) {
        const type = b.toString('ascii', i, i + 4), length = b.readUInt32LE(i + 4), start = i + 8;
        if (start + length > b.length) return null;
        if (type === 'VP8X' && length >= 10) {
          width = b.readUIntLE(start + 4, 3) + 1; height = b.readUIntLE(start + 7, 3) + 1;
        } else if (type === 'VP8 ' && length >= 10 && b.subarray(start + 3, start + 6).equals(Buffer.from([0x9d,0x01,0x2a]))) {
          width = b.readUInt16LE(start + 6) & 0x3fff; height = b.readUInt16LE(start + 8) & 0x3fff;
        } else if (type === 'VP8L' && length >= 5 && b[start] === 0x2f) {
          const bits = b.readUInt32LE(start + 1);
          width = (bits & 0x3fff) + 1; height = ((bits >>> 14) & 0x3fff) + 1;
        }
        if (width && height) { mime = 'image/webp'; break; }
        i = start + length + (length & 1);
      }
    }
  } catch { return null; }
  return mime && width > 0 && height > 0 ? { mime, width, height } : null;
}

export function previewableImage(bytes) {
  const info = imageInfo(bytes);
  return info && info.width <= 8000 && info.height <= 8000 && info.width * info.height <= 32000000 ? info : null;
}
