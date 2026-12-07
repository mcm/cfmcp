/**
 * CurseForge file fingerprint: MurmurHash2 (32-bit, seed 1) over the file bytes with
 * whitespace bytes (tab, LF, CR, space) removed.
 */
export function curseForgeFingerprint(input: Uint8Array): number {
  // Strip whitespace bytes.
  let len = 0;
  const buf = new Uint8Array(input.length);
  for (let i = 0; i < input.length; i++) {
    const b = input[i];
    if (b !== 9 && b !== 10 && b !== 13 && b !== 32) buf[len++] = b;
  }

  const m = 0x5bd1e995;
  let h = (1 ^ len) >>> 0;
  let i = 0;
  while (len - i >= 4) {
    let k = buf[i] | (buf[i + 1] << 8) | (buf[i + 2] << 16) | (buf[i + 3] << 24);
    k = Math.imul(k, m);
    k ^= k >>> 24;
    k = Math.imul(k, m);
    h = Math.imul(h, m) ^ k;
    i += 4;
  }
  switch (len - i) {
    case 3:
      h ^= buf[i + 2] << 16;
    // falls through
    case 2:
      h ^= buf[i + 1] << 8;
    // falls through
    case 1:
      h ^= buf[i];
      h = Math.imul(h, m);
  }
  h ^= h >>> 13;
  h = Math.imul(h, m);
  h ^= h >>> 15;
  return h >>> 0;
}
