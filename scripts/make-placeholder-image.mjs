// Writes the placeholder token image: a plain 256×256 square in one colour,
// with no text and no number (every token shares one image; the name carries
// the number). It stands in until the final Bench image is uploaded before
// mainnet's first token (docs/creator-withdrawal-model.md, Token metadata).
//
// Node's zlib only. The committed PNG is the reference: its SHA-256 is pinned
// in app/lib/server/token-metadata.ts and its bytes are embedded in
// permanent-storage-fake.dev.ts, and a test checks all three agree. Another
// zlib may compress differently, so after regenerating, update both.
//
// Usage: node scripts/make-placeholder-image.mjs [out.png]
import { writeFileSync } from "node:fs";
import { crc32, deflateSync } from "node:zlib";

const SIZE = 256;
/** A neutral grey, so nobody mistakes it for the final image. */
const COLOUR = [0x80, 0x80, 0x80];
const out = process.argv[2] ?? "assets/token-image-placeholder.png";

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

const header = Buffer.alloc(13);
header.writeUInt32BE(SIZE, 0); // width
header.writeUInt32BE(SIZE, 4); // height
header[8] = 8; // bit depth
header[9] = 2; // colour type: RGB
header[10] = 0; // compression: deflate
header[11] = 0; // filter method
header[12] = 0; // no interlace

// Each row: filter byte 0 (none), then RGB per pixel.
const row = Buffer.alloc(1 + SIZE * 3);
for (let x = 0; x < SIZE; x++) row.set(COLOUR, 1 + x * 3);
const pixels = Buffer.concat(Array.from({ length: SIZE }, () => row));

const png = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  chunk("IHDR", header),
  chunk("IDAT", deflateSync(pixels, { level: 9 })),
  chunk("IEND", Buffer.alloc(0)),
]);
writeFileSync(out, png);
console.log(`[make-placeholder-image] wrote ${out} (${png.length} bytes)`);
