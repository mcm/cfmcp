import { inflateRawSync } from "node:zlib";

/** Reads bytes [start, end) of an archive. */
type ReadRange = (start: number, end: number) => Promise<Buffer>;

const U32_MAX = 0xffffffff;

/**
 * Minimal zip reader that extracts one named entry by reading only the central directory and
 * that entry. Works on anything that can serve byte ranges (memory or HTTP Range requests).
 */
async function extractEntry(read: ReadRange, size: number, name: string): Promise<Buffer | null> {
  const tailStart = Math.max(0, size - 65_557);
  const tail = await read(tailStart, size);
  let eocd = -1;
  for (let i = tail.length - 22; i >= 0; i--) {
    if (tail.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("Not a zip file (no end of central directory)");
  let entries = tail.readUInt16LE(eocd + 10);
  let cdSize = tail.readUInt32LE(eocd + 12);
  let cdOffset = tail.readUInt32LE(eocd + 16);

  if (cdOffset === U32_MAX || cdSize === U32_MAX || entries === 0xffff) {
    const loc = eocd - 20;
    if (loc >= 0 && tail.readUInt32LE(loc) === 0x07064b50) {
      const z64Offset = Number(tail.readBigUInt64LE(loc + 8));
      const z64 = await read(z64Offset, z64Offset + 56);
      entries = Number(z64.readBigUInt64LE(32));
      cdSize = Number(z64.readBigUInt64LE(40));
      cdOffset = Number(z64.readBigUInt64LE(48));
    }
  }

  const cd = cdOffset >= tailStart ? tail.subarray(cdOffset - tailStart, cdOffset - tailStart + cdSize) : await read(cdOffset, cdOffset + cdSize);
  let p = 0;
  for (let n = 0; n < entries && p + 46 <= cd.length; n++) {
    if (cd.readUInt32LE(p) !== 0x02014b50) break;
    const method = cd.readUInt16LE(p + 10);
    let compSize = cd.readUInt32LE(p + 20);
    const uncompSize = cd.readUInt32LE(p + 24);
    const nameLen = cd.readUInt16LE(p + 28);
    const extraLen = cd.readUInt16LE(p + 30);
    const commentLen = cd.readUInt16LE(p + 32);
    let localOffset = cd.readUInt32LE(p + 42);
    const entryName = cd.toString("utf8", p + 46, p + 46 + nameLen);

    if (entryName === name || entryName.replace(/^\.\//, "") === name) {
      // Zip64 extended info: fields appear only for values that overflowed, in this order.
      if (compSize === U32_MAX || localOffset === U32_MAX) {
        let e = p + 46 + nameLen;
        const end = e + extraLen;
        while (e + 4 <= end) {
          const id = cd.readUInt16LE(e);
          const len = cd.readUInt16LE(e + 2);
          if (id === 0x0001) {
            let q = e + 4;
            if (uncompSize === U32_MAX) q += 8;
            if (compSize === U32_MAX) {
              compSize = Number(cd.readBigUInt64LE(q));
              q += 8;
            }
            if (localOffset === U32_MAX) localOffset = Number(cd.readBigUInt64LE(q));
            break;
          }
          e += 4 + len;
        }
      }
      const header = await read(localOffset, localOffset + 30);
      const start = localOffset + 30 + header.readUInt16LE(26) + header.readUInt16LE(28);
      const data = await read(start, start + compSize);
      if (method === 0) return data;
      if (method === 8) return inflateRawSync(data);
      throw new Error(`Unsupported zip compression method ${method}`);
    }
    p += 46 + nameLen + extraLen + commentLen;
  }
  return null;
}

export function readZipEntry(zip: Uint8Array, name: string): Promise<Buffer | null> {
  const buf = Buffer.from(zip.buffer, zip.byteOffset, zip.byteLength);
  return extractEntry(async (s, e) => buf.subarray(s, e), buf.length, name);
}

/**
 * Extract one entry from a remote zip using HTTP Range requests. Returns undefined (not null)
 * if the server does not honour ranges, so the caller can fall back to a full download.
 */
export async function readRemoteZipEntry(url: string, size: number, name: string): Promise<Buffer | null | undefined> {
  let rangeUnsupported = false;
  // Resolve redirects first: some CDNs (edge.forgecdn.net) reject ranged requests before redirecting.
  try {
    const head = await fetch(url, { method: "HEAD", signal: AbortSignal.timeout(30_000) });
    if (head.ok) url = head.url;
  } catch {
    /* fall through with the original URL */
  }
  const read: ReadRange = async (start, end) => {
    if (end <= start) return Buffer.alloc(0);
    const res = await fetch(url, { headers: { range: `bytes=${start}-${end - 1}` }, signal: AbortSignal.timeout(60_000) });
    if (res.status !== 206) {
      rangeUnsupported = true;
      await res.body?.cancel();
      throw new Error(`range request not honoured (HTTP ${res.status})`);
    }
    return Buffer.from(await res.arrayBuffer());
  };
  try {
    return await extractEntry(read, size, name);
  } catch (err) {
    if (rangeUnsupported) return undefined;
    throw err;
  }
}
