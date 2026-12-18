import { describe, expect, it } from 'vitest';
import { decompressPalmDocRecord, MobiError, palmDocTextLength } from '../src/connectors/kindle-mobi.js';

/** A minimal MOBI header (record-0-relative offsets) carrying the given Extra Record Data Flags. */
function makeMobiHeader(extraFlags: number): Buffer {
  const header = Buffer.alloc(0xe4);
  header.write('MOBI', 0, 'ascii');
  header.writeUInt32BE(0xe4, 4); // header length
  header.writeUInt32BE(6, 0x58); // mobi version (>= 5 required for extra flags to apply)
  header.writeUInt16BE(extraFlags, 0xe2);
  return header;
}

/** Build a synthetic PalmDB file with a PalmDOC header and the given text records. */
function makeMobi(opts: {
  compression: number;
  textRecords: Buffer[];
  declaredTextLength?: number;
  encryption?: number;
  extraFlags?: number;
}): Buffer {
  const mobiHeader = opts.extraFlags ? makeMobiHeader(opts.extraFlags) : Buffer.alloc(0);
  const recordCount = opts.textRecords.length + 1; // +1 for the PalmDOC header record
  const headerLen = 78;
  const tableLen = recordCount * 8;
  const firstOffset = headerLen + tableLen;

  const palmDocHeader = Buffer.concat([Buffer.alloc(16), mobiHeader]);
  palmDocHeader.writeUInt16BE(opts.compression, 0);
  palmDocHeader.writeUInt32BE(
    opts.declaredTextLength ?? opts.textRecords.reduce((n, r) => n + r.length, 0),
    4
  );
  palmDocHeader.writeUInt16BE(opts.textRecords.length, 8);
  palmDocHeader.writeUInt16BE(4096, 10);
  palmDocHeader.writeUInt16BE(opts.encryption ?? 0, 12);

  const records = [palmDocHeader, ...opts.textRecords];
  const offsets: number[] = [];
  let cursor = firstOffset;
  for (const r of records) {
    offsets.push(cursor);
    cursor += r.length;
  }

  const out = Buffer.alloc(cursor);
  out.writeUInt16BE(recordCount, 76);
  offsets.forEach((off, i) => out.writeUInt32BE(off, headerLen + i * 8));
  records.forEach((r, i) => r.copy(out, offsets[i]));
  return out;
}

describe('decompressPalmDocRecord', () => {
  it('passes through literal bytes (0x00 and 0x09..0x7F)', () => {
    expect(decompressPalmDocRecord(Buffer.from([0x00, 0x41, 0x42]))).toEqual(Buffer.from([0x00, 0x41, 0x42]));
  });

  it('expands a literal run (0x01..0x08: copy next c bytes)', () => {
    expect(decompressPalmDocRecord(Buffer.from([0x03, 0x61, 0x62, 0x63]))).toEqual(Buffer.from('abc'));
  });

  it('expands space+char tokens (>= 0xC0)', () => {
    // 0xC1 -> space + 'A'
    expect(decompressPalmDocRecord(Buffer.from([0xc1])).toString()).toBe(' A');
  });

  it('follows back-references, including overlapping copies', () => {
    // "ABC" then copy 3 bytes from distance 3 -> "ABCABC"
    // encoding: c = 0x80 | hi, next = lo; distance = ((c&0x3F)<<8|next) >> 3, length = (next&7)+3
    const dist3len3 = [0x80, (3 << 3) | (3 - 3)];
    expect(decompressPalmDocRecord(Buffer.from([0x41, 0x42, 0x43, ...dist3len3])).toString()).toBe('ABCABC');
    // Overlapping copy: "a" then copy(dist 1, len 5) -> "aaaaaa"
    const dist1len5 = [0x80, (1 << 3) | (5 - 3)];
    expect(decompressPalmDocRecord(Buffer.from([0x61, ...dist1len5])).toString()).toBe('aaaaaa');
  });

  it('rejects truncated back-references', () => {
    expect(() => decompressPalmDocRecord(Buffer.from([0x80]))).toThrow(MobiError);
  });
});

describe('palmDocTextLength', () => {
  it('returns the declared length for uncompressed text', () => {
    const mobi = makeMobi({ compression: 1, textRecords: [Buffer.from('hello world')] });
    expect(palmDocTextLength(mobi)).toBe(11);
  });

  it('decompresses PalmDOC records and sums the text length', () => {
    // record 1: "ABC" + backref(dist 3, len 3) = "ABCABC"; record 2: literal run "def"
    const rec1 = Buffer.from([0x41, 0x42, 0x43, 0x80, 3 << 3]);
    const rec2 = Buffer.from([0x03, 0x64, 0x65, 0x66]);
    const mobi = makeMobi({ compression: 2, textRecords: [rec1, rec2], declaredTextLength: 9 });
    expect(palmDocTextLength(mobi)).toBe(9);
  });

  it('trusts the declared length for HUFF/CDIC (position space, no decompression)', () => {
    const mobi = makeMobi({ compression: 17480, textRecords: [Buffer.from('x')], declaredTextLength: 45055 });
    expect(palmDocTextLength(mobi)).toBe(45055);
  });

  it('trusts the declared length for DRM-encrypted content (store purchases)', () => {
    // Live-verified against a DRM'd store book: pos values fit this declared length.
    const mobi = makeMobi({ compression: 2, encryption: 2, textRecords: [Buffer.from([0x41])], declaredTextLength: 45055 });
    expect(palmDocTextLength(mobi)).toBe(45055);
  });

  it('strips a trailing index entry (extra flags bit 1) before decompressing', () => {
    // literal run "abc" (0x03,0x61,0x62,0x63) + a self-terminating 1-byte trailing entry (0x81 -> size 1)
    const rec = Buffer.from([0x03, 0x61, 0x62, 0x63, 0x81]);
    const mobi = makeMobi({ compression: 2, textRecords: [rec], declaredTextLength: 3, extraFlags: 0b10 });
    expect(palmDocTextLength(mobi)).toBe(3);
  });

  it('strips trailing multibyte-overlap bytes (extra flags bit 0) before decompressing', () => {
    // literal run "abc" + 1 multibyte overlap byte (low 2 bits 00 -> strip 1 byte)
    const rec = Buffer.from([0x03, 0x61, 0x62, 0x63, 0x00]);
    const mobi = makeMobi({ compression: 2, textRecords: [rec], declaredTextLength: 3, extraFlags: 0b01 });
    expect(palmDocTextLength(mobi)).toBe(3);
  });

  it('strips both a trailing entry and multibyte overlap, in order, when both flags are set', () => {
    // literal run "abc" + 1 multibyte overlap byte + a 1-byte trailing entry (stripped first, outermost)
    const rec = Buffer.from([0x03, 0x61, 0x62, 0x63, 0x00, 0x81]);
    const mobi = makeMobi({ compression: 2, textRecords: [rec], declaredTextLength: 3, extraFlags: 0b11 });
    expect(palmDocTextLength(mobi)).toBe(3);
  });

  it('reads a trailing entry whose size spans two bytes (extra flags bit 1)', () => {
    // "abc" + a 131-byte trailer payload + the size entry [0x81, 0x05], which reads back as 133
    // (the high bit on 0x81 terminates the backwards read, so both bytes belong to the count).
    // A decoder that used only the final byte would strip 5 bytes, leave trailer bytes behind and
    // return 131 here instead of 3.
    const trailer = Buffer.alloc(131, 0x41);
    const rec = Buffer.concat([Buffer.from([0x03, 0x61, 0x62, 0x63]), trailer, Buffer.from([0x81, 0x05])]);
    const mobi = makeMobi({ compression: 2, textRecords: [rec], declaredTextLength: 3, extraFlags: 0b10 });
    expect(palmDocTextLength(mobi)).toBe(3);
  });

  it('rejects when the decompressed length diverges wildly from the header', () => {
    const mobi = makeMobi({
      compression: 2,
      textRecords: [Buffer.from([0x41])], // decompresses to 1 byte
      declaredTextLength: 1_000_000,
    });
    expect(() => palmDocTextLength(mobi)).toThrow(/diverges/);
  });
});
