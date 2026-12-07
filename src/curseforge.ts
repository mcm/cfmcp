import { Limiter, requestJson, TtlCache } from "./http.js";

export const MINECRAFT_GAME_ID = 432;

/** Minecraft project classes (CurseForge "classId"). */
export const CLASS_IDS = {
  mods: 6,
  modpacks: 4471,
  resourcepacks: 12,
  shaders: 6552,
  datapacks: 6945,
  worlds: 17,
  customization: 4546,
  addons: 4559,
  plugins: 5,
} as const;
export type ProjectClass = keyof typeof CLASS_IDS;

export const CLASS_NAMES: Record<number, string> = Object.fromEntries(
  Object.entries(CLASS_IDS).map(([k, v]) => [v, k]),
);

export const MOD_LOADERS = {
  any: 0,
  forge: 1,
  cauldron: 2,
  liteloader: 3,
  fabric: 4,
  quilt: 5,
  neoforge: 6,
} as const;
export type ModLoader = keyof typeof MOD_LOADERS;
export const MOD_LOADER_NAMES: Record<number, string> = {
  0: "Any",
  1: "Forge",
  2: "Cauldron",
  3: "LiteLoader",
  4: "Fabric",
  5: "Quilt",
  6: "NeoForge",
};

export const SORT_FIELDS = {
  featured: 1,
  popularity: 2,
  lastUpdated: 3,
  name: 4,
  author: 5,
  totalDownloads: 6,
  category: 7,
  gameVersion: 8,
  earlyAccess: 9,
  featuredReleased: 10,
  releasedDate: 11,
  rating: 12,
} as const;
export type SortField = keyof typeof SORT_FIELDS;

export const RELEASE_TYPES: Record<number, string> = { 1: "release", 2: "beta", 3: "alpha" };

export const RELATION_TYPES: Record<number, string> = {
  1: "embeddedLibrary",
  2: "optionalDependency",
  3: "requiredDependency",
  4: "tool",
  5: "incompatible",
  6: "include",
};

export const MOD_STATUS: Record<number, string> = {
  1: "new",
  2: "changesRequired",
  3: "underSoftReview",
  4: "approved",
  5: "rejected",
  6: "changesMade",
  7: "inactive",
  8: "abandoned",
  9: "deleted",
  10: "underReview",
};

// ---- Raw API types (only the fields we use) ----

export interface CfCategory {
  id: number;
  gameId: number;
  name: string;
  slug: string;
  url?: string;
  classId?: number;
  parentCategoryId?: number;
  isClass?: boolean;
  displayIndex?: number;
}

export interface CfFileIndex {
  gameVersion: string;
  fileId: number;
  filename: string;
  releaseType: number;
  gameVersionTypeId?: number;
  modLoader?: number | null;
}

export interface CfMod {
  id: number;
  gameId: number;
  name: string;
  slug: string;
  links?: { websiteUrl?: string; wikiUrl?: string; issuesUrl?: string; sourceUrl?: string };
  summary: string;
  status: number;
  downloadCount: number;
  thumbsUpCount?: number;
  rating?: number | null;
  isFeatured?: boolean;
  primaryCategoryId?: number;
  categories?: CfCategory[];
  classId?: number;
  authors?: Array<{ id: number; name: string; url?: string }>;
  logo?: { thumbnailUrl?: string; url?: string } | null;
  mainFileId?: number;
  latestFiles?: CfFile[];
  latestFilesIndexes?: CfFileIndex[];
  dateCreated?: string;
  dateModified?: string;
  dateReleased?: string;
  allowModDistribution?: boolean | null;
  gamePopularityRank?: number;
  isAvailable?: boolean;
}

export interface CfFile {
  id: number;
  gameId: number;
  modId: number;
  isAvailable: boolean;
  displayName: string;
  fileName: string;
  releaseType: number;
  fileStatus: number;
  hashes?: Array<{ value: string; algo: number }>;
  fileDate: string;
  fileLength: number;
  downloadCount: number;
  fileSizeOnDisk?: number;
  downloadUrl?: string | null;
  gameVersions: string[];
  sortableGameVersions?: Array<{ gameVersionName: string; gameVersion: string; gameVersionTypeId?: number }>;
  dependencies: Array<{ modId: number; relationType: number }>;
  alternateFileId?: number;
  isServerPack?: boolean;
  serverPackFileId?: number | null;
  fileFingerprint?: number;
  modules?: Array<{ name: string; fingerprint: number }>;
}

export interface Pagination {
  index: number;
  pageSize: number;
  resultCount: number;
  totalCount: number;
}

interface Wrapped<T> {
  data: T;
  pagination?: Pagination;
}

export interface SearchParams {
  gameId?: number;
  classId?: number;
  categoryId?: number;
  categoryIds?: number[];
  gameVersion?: string;
  gameVersions?: string[];
  searchFilter?: string;
  sortField?: number;
  sortOrder?: "asc" | "desc";
  modLoaderType?: number;
  modLoaderTypes?: number[];
  authorId?: number;
  slug?: string;
  index?: number;
  pageSize?: number;
}

export interface FilesParams {
  gameVersion?: string;
  modLoaderType?: number;
  index?: number;
  pageSize?: number;
}

const MIN = 60_000;

export class CurseForgeClient {
  readonly baseUrl: string;
  readonly authenticated: boolean;
  private headers: Record<string, string>;
  private limiter = new Limiter(6);
  private cache = new TtlCache();

  constructor(token: string | undefined = process.env.CF_API_TOKEN) {
    const t = token?.trim();
    this.authenticated = !!t;
    this.baseUrl = (
      process.env.CF_API_BASE_URL?.trim() || (t ? "https://api.curseforge.com" : "https://api.curse.tools")
    ).replace(/\/+$/, "");
    this.headers = t ? { "x-api-key": t } : {};
  }

  private get<T>(path: string, ttlMs = 10 * MIN, allow404 = false): Promise<T | null> {
    return this.cache.get(`GET ${path}`, ttlMs, () =>
      this.limiter.run(() => requestJson<T>(this.baseUrl + path, { headers: this.headers, allow404 })),
    );
  }

  private post<T>(path: string, body: unknown, ttlMs = 10 * MIN): Promise<T | null> {
    return this.cache.get(`POST ${path} ${JSON.stringify(body)}`, ttlMs, () =>
      this.limiter.run(() => requestJson<T>(this.baseUrl + path, { method: "POST", body, headers: this.headers })),
    );
  }

  async search(p: SearchParams): Promise<{ data: CfMod[]; pagination?: Pagination }> {
    const q = new URLSearchParams();
    q.set("gameId", String(p.gameId ?? MINECRAFT_GAME_ID));
    if (p.classId !== undefined) q.set("classId", String(p.classId));
    if (p.categoryId !== undefined) q.set("categoryId", String(p.categoryId));
    if (p.categoryIds?.length) q.set("categoryIds", JSON.stringify(p.categoryIds));
    if (p.gameVersion) q.set("gameVersion", p.gameVersion);
    if (p.gameVersions?.length) q.set("gameVersions", JSON.stringify(p.gameVersions));
    if (p.searchFilter) q.set("searchFilter", p.searchFilter);
    if (p.sortField !== undefined) q.set("sortField", String(p.sortField));
    if (p.sortOrder) q.set("sortOrder", p.sortOrder);
    if (p.modLoaderType !== undefined) q.set("modLoaderType", String(p.modLoaderType));
    if (p.modLoaderTypes?.length) q.set("modLoaderTypes", JSON.stringify(p.modLoaderTypes));
    if (p.authorId !== undefined) q.set("authorId", String(p.authorId));
    if (p.slug) q.set("slug", p.slug);
    q.set("index", String(p.index ?? 0));
    q.set("pageSize", String(p.pageSize ?? 20));
    const res = await this.get<Wrapped<CfMod[]>>(`/v1/mods/search?${q}`, 5 * MIN);
    return { data: res?.data ?? [], pagination: res?.pagination };
  }

  async getMod(id: number): Promise<CfMod | null> {
    const res = await this.get<Wrapped<CfMod>>(`/v1/mods/${id}`, 10 * MIN, true);
    return res?.data ?? null;
  }

  /** Fetch many mods at once (batched by 50). Missing ids are silently dropped by the API. */
  async getMods(ids: number[]): Promise<CfMod[]> {
    const unique = [...new Set(ids)];
    const out: CfMod[] = [];
    const chunks: number[][] = [];
    for (let i = 0; i < unique.length; i += 50) chunks.push(unique.slice(i, i + 50));
    const results = await Promise.all(
      chunks.map((modIds) => this.post<Wrapped<CfMod[]>>("/v1/mods", { modIds, filterPcOnly: true })),
    );
    for (const r of results) out.push(...(r?.data ?? []));
    return out;
  }

  /** Find a project by slug. Slugs are only unique within a class, so pass classId when known. */
  async getModBySlug(slug: string, classId?: number, gameId = MINECRAFT_GAME_ID): Promise<CfMod | null> {
    const res = await this.search({ gameId, classId, slug, pageSize: 50 });
    const matches = res.data.filter((m) => m.slug.toLowerCase() === slug.toLowerCase());
    if (!matches.length) return null;
    // Prefer mods, then modpacks, when ambiguous.
    const pref = [CLASS_IDS.mods, CLASS_IDS.modpacks];
    matches.sort((a, b) => {
      const ia = pref.indexOf(a.classId as 6 | 4471);
      const ib = pref.indexOf(b.classId as 6 | 4471);
      return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
    });
    return matches[0];
  }

  async getDescription(id: number): Promise<string | null> {
    const res = await this.get<Wrapped<string>>(`/v1/mods/${id}/description`, 30 * MIN, true);
    return res?.data ?? null;
  }

  async getFiles(modId: number, p: FilesParams = {}): Promise<{ data: CfFile[]; pagination?: Pagination }> {
    const q = new URLSearchParams();
    if (p.gameVersion) q.set("gameVersion", p.gameVersion);
    if (p.modLoaderType !== undefined) q.set("modLoaderType", String(p.modLoaderType));
    q.set("index", String(p.index ?? 0));
    q.set("pageSize", String(p.pageSize ?? 50));
    const res = await this.get<Wrapped<CfFile[]>>(`/v1/mods/${modId}/files?${q}`, 5 * MIN, true);
    return { data: res?.data ?? [], pagination: res?.pagination };
  }

  async getFile(modId: number, fileId: number): Promise<CfFile | null> {
    const res = await this.get<Wrapped<CfFile>>(`/v1/mods/${modId}/files/${fileId}`, 30 * MIN, true);
    return res?.data ?? null;
  }

  async getFilesByIds(fileIds: number[]): Promise<CfFile[]> {
    const unique = [...new Set(fileIds)];
    const out: CfFile[] = [];
    for (let i = 0; i < unique.length; i += 50) {
      const r = await this.post<Wrapped<CfFile[]>>("/v1/mods/files", { fileIds: unique.slice(i, i + 50) });
      out.push(...(r?.data ?? []));
    }
    return out;
  }

  async getChangelog(modId: number, fileId: number): Promise<string | null> {
    const res = await this.get<Wrapped<string>>(`/v1/mods/${modId}/files/${fileId}/changelog`, 60 * MIN, true);
    return res?.data ?? null;
  }

  async getCategories(gameId = MINECRAFT_GAME_ID, classId?: number, classesOnly = false): Promise<CfCategory[]> {
    const q = new URLSearchParams({ gameId: String(gameId) });
    if (classId !== undefined) q.set("classId", String(classId));
    if (classesOnly) q.set("classesOnly", "true");
    const res = await this.get<Wrapped<CfCategory[]>>(`/v1/categories?${q}`, 6 * 60 * MIN);
    return res?.data ?? [];
  }

  async getMinecraftVersions(): Promise<
    Array<{ versionString: string; gameVersionTypeId?: number; approved?: boolean; dateModified?: string }>
  > {
    const res = await this.get<Wrapped<Array<{ versionString: string; gameVersionTypeId?: number; approved?: boolean; dateModified?: string }>>>(
      "/v1/minecraft/version?sortDescending=true",
      6 * 60 * MIN,
    );
    return res?.data ?? [];
  }

  async getModLoaders(version?: string, includeAll = false): Promise<
    Array<{ name: string; gameVersion: string; latest: boolean; recommended: boolean; dateModified: string }>
  > {
    const q = new URLSearchParams();
    if (version) q.set("version", version);
    if (includeAll) q.set("includeAll", "true");
    const res = await this.get<Wrapped<Array<{ name: string; gameVersion: string; latest: boolean; recommended: boolean; dateModified: string }>>>(
      `/v1/minecraft/modloader?${q}`,
      60 * MIN,
    );
    return res?.data ?? [];
  }

  async matchFingerprints(fingerprints: number[], gameId = MINECRAFT_GAME_ID): Promise<{
    exactMatches: Array<{ id: number; file: CfFile; latestFiles?: CfFile[] }>;
    exactFingerprints: number[];
    unmatchedFingerprints: number[];
  }> {
    const res = await this.post<
      Wrapped<{
        exactMatches: Array<{ id: number; file: CfFile; latestFiles?: CfFile[] }>;
        exactFingerprints: number[];
        unmatchedFingerprints: number[];
      }>
    >(`/v1/fingerprints/${gameId}`, { fingerprints });
    return res?.data ?? { exactMatches: [], exactFingerprints: [], unmatchedFingerprints: fingerprints };
  }
}
