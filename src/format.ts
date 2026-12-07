import {
  CLASS_NAMES,
  MOD_LOADER_NAMES,
  MOD_STATUS,
  RELATION_TYPES,
  RELEASE_TYPES,
  type CfFile,
  type CfMod,
} from "./curseforge.js";

const LOADER_TAGS = new Set(["Forge", "NeoForge", "Fabric", "Quilt", "LiteLoader", "Cauldron", "Rift", "Risugami's ModLoader"]);
const ENV_TAGS = new Set(["Client", "Server"]);
const JAVA_TAG = /^Java \d+$/;

export function isMinecraftVersion(v: string): boolean {
  return /^\d+(\.\d+)+(-Snapshot)?$/i.test(v) || /^\d+w\d+[a-z]$/i.test(v);
}

/** Compare two dotted version strings numerically (descending-friendly). */
export function compareVersions(a: string, b: string): number {
  const pa = a.split(/[.-]/).map((x) => (/^\d+$/.test(x) ? Number(x) : NaN));
  const pb = b.split(/[.-]/).map((x) => (/^\d+$/.test(x) ? Number(x) : NaN));
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] ?? 0;
    const y = pb[i] ?? 0;
    if (Number.isNaN(x) || Number.isNaN(y)) return a.localeCompare(b);
    if (x !== y) return x - y;
  }
  return 0;
}

export function splitGameVersions(tags: string[]) {
  const minecraft: string[] = [];
  const loaders: string[] = [];
  const environments: string[] = [];
  const other: string[] = [];
  for (const t of tags) {
    if (LOADER_TAGS.has(t)) loaders.push(t);
    else if (ENV_TAGS.has(t)) environments.push(t);
    else if (isMinecraftVersion(t)) minecraft.push(t);
    else if (!JAVA_TAG.test(t)) other.push(t);
  }
  minecraft.sort((a, b) => compareVersions(b, a));
  return { minecraft, loaders, environments, other };
}

/** "client", "server", "both" or "unknown" based on the file's environment tags. */
export function fileEnvironment(f: CfFile): string {
  const env = splitGameVersions(f.gameVersions).environments;
  const c = env.includes("Client");
  const s = env.includes("Server");
  if (c && s) return "both";
  if (c) return "client-only";
  if (s) return "server-only";
  return "unknown";
}

export function projectUrl(m: CfMod): string | undefined {
  return m.links?.websiteUrl || undefined;
}

/** Supported Minecraft versions per loader, derived from latestFilesIndexes. */
export function supportMatrix(m: CfMod, maxVersionsPerLoader = 12): Record<string, string[]> {
  const byLoader = new Map<string, Set<string>>();
  for (const idx of m.latestFilesIndexes ?? []) {
    if (!isMinecraftVersion(idx.gameVersion)) continue;
    const loader = idx.modLoader != null ? (MOD_LOADER_NAMES[idx.modLoader] ?? String(idx.modLoader)) : "Unspecified";
    if (!byLoader.has(loader)) byLoader.set(loader, new Set());
    byLoader.get(loader)!.add(idx.gameVersion);
  }
  const out: Record<string, string[]> = {};
  for (const [loader, set] of byLoader) {
    const sorted = [...set].sort((a, b) => compareVersions(b, a));
    out[loader] = sorted.length > maxVersionsPerLoader ? [...sorted.slice(0, maxVersionsPerLoader), `…(+${sorted.length - maxVersionsPerLoader} older)`] : sorted;
  }
  return out;
}

function dropEmpty<T extends Record<string, unknown>>(o: T): Partial<T> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(o)) {
    if (v === undefined || v === null) continue;
    if (Array.isArray(v) && v.length === 0) continue;
    out[k] = v;
  }
  return out as Partial<T>;
}

/** Short form used in search results and lists. */
export function modBrief(m: CfMod) {
  return dropEmpty({
    id: m.id,
    name: m.name,
    slug: m.slug,
    type: m.classId != null ? (CLASS_NAMES[m.classId] ?? `class ${m.classId}`) : undefined,
    summary: m.summary,
    downloads: m.downloadCount,
    authors: m.authors?.map((a) => a.name),
    categories: m.categories?.map((c) => c.name),
    updated: m.dateModified?.slice(0, 10),
    status: m.status !== 4 ? (MOD_STATUS[m.status] ?? m.status) : undefined,
    supports: supportMatrix(m, 6),
    url: projectUrl(m),
  });
}

/** Full form used by get_project. */
export function modDetail(m: CfMod) {
  return dropEmpty({
    id: m.id,
    name: m.name,
    slug: m.slug,
    type: m.classId != null ? (CLASS_NAMES[m.classId] ?? `class ${m.classId}`) : undefined,
    classId: m.classId,
    gameId: m.gameId,
    summary: m.summary,
    status: MOD_STATUS[m.status] ?? m.status,
    downloads: m.downloadCount,
    thumbsUp: m.thumbsUpCount,
    popularityRank: m.gamePopularityRank,
    authors: m.authors?.map((a) => ({ id: a.id, name: a.name })),
    primaryCategoryId: m.primaryCategoryId,
    categories: m.categories?.map((c) => ({ id: c.id, name: c.name })),
    links: m.links ? dropEmpty(m.links as Record<string, unknown>) : undefined,
    created: m.dateCreated,
    modified: m.dateModified,
    released: m.dateReleased,
    mainFileId: m.mainFileId,
    allowModDistribution: m.allowModDistribution,
    supports: supportMatrix(m, 40),
    latestFiles: m.latestFiles
      ?.slice()
      .sort((a, b) => b.id - a.id)
      .slice(0, 8)
      .map(fileBrief),
  });
}

export function fileBrief(f: CfFile) {
  const gv = splitGameVersions(f.gameVersions);
  return dropEmpty({
    id: f.id,
    displayName: f.displayName,
    fileName: f.fileName,
    releaseType: RELEASE_TYPES[f.releaseType] ?? f.releaseType,
    date: f.fileDate,
    minecraft: gv.minecraft,
    loaders: gv.loaders,
    environment: fileEnvironment(f),
  });
}

export function fileDetail(f: CfFile, modNames?: Map<number, string>) {
  const gv = splitGameVersions(f.gameVersions);
  return dropEmpty({
    id: f.id,
    modId: f.modId,
    displayName: f.displayName,
    fileName: f.fileName,
    releaseType: RELEASE_TYPES[f.releaseType] ?? f.releaseType,
    date: f.fileDate,
    sizeBytes: f.fileLength,
    downloads: f.downloadCount,
    available: f.isAvailable,
    minecraft: gv.minecraft,
    loaders: gv.loaders,
    environment: fileEnvironment(f),
    javaVersions: f.gameVersions.filter((t) => JAVA_TAG.test(t)),
    otherTags: gv.other,
    sha1: f.hashes?.find((h) => h.algo === 1)?.value,
    fingerprint: f.fileFingerprint,
    downloadUrl: f.downloadUrl ?? (f.isAvailable ? "(third-party download disabled by author)" : undefined),
    isServerPack: f.isServerPack || undefined,
    serverPackFileId: f.serverPackFileId || undefined,
    dependencies: f.dependencies.map((d) =>
      dropEmpty({ modId: d.modId, name: modNames?.get(d.modId), relation: RELATION_TYPES[d.relationType] ?? d.relationType }),
    ),
  });
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", "#39": "'" };

/** Crude but dependable HTML → plain text for descriptions and changelogs. */
export function htmlToText(html: string, maxChars = 6000): string {
  let s = html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, "")
    .replace(/<img[^>]*alt="([^"]*)"[^>]*>/gi, (_, alt) => (alt ? `[image: ${alt}]` : ""))
    .replace(/<a [^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, (_, href, text) => {
      const t = text.replace(/<[^>]+>/g, "").trim();
      return t && t !== href ? `${t} (${href})` : href;
    })
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<li[^>]*>/gi, "\n- ")
    .replace(/<h[1-6][^>]*>/gi, "\n\n## ")
    .replace(/<\/(p|div|h[1-6]|ul|ol|table|tr)>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&(#\d+|#x[0-9a-f]+|\w+);/gi, (m, e: string) => {
      if (e[0] === "#") {
        const code = e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
        return Number.isFinite(code) ? String.fromCodePoint(code) : m;
      }
      return ENTITIES[e.toLowerCase()] ?? m;
    })
    .replace(/[ \t]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (s.length > maxChars) s = s.slice(0, maxChars) + `\n…(truncated, ${s.length - maxChars} more chars)`;
  return s;
}
