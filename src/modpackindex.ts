import { Limiter, requestJson, TtlCache } from "./http.js";

/**
 * Client for Modpack Index (https://www.modpackindex.com), which tracks which mods are in which
 * CurseForge modpacks. It uses its own ids; `curse_info.curse_id` links back to CurseForge.
 */

export interface MpiProject {
  id: number;
  name: string;
  slug: string;
  type?: string;
  summary?: string;
  url?: string;
  curse_info?: { curse_id: number } | null;
  download_count?: number;
  page_url?: string;
  latest_release_date?: string;
  last_modified?: string;
  minecraft_versions?: Array<{ name?: string; version?: string } | string>;
  modrinth_info?: unknown;
}

interface MpiPage<T> {
  data: T[];
  meta?: { current_page: number; last_page: number; per_page: number; total: number };
}

const MIN = 60_000;

export class ModpackIndexClient {
  readonly baseUrl = (process.env.MODPACK_INDEX_BASE_URL?.trim() || "https://www.modpackindex.com/api/v1").replace(/\/+$/, "");
  private limiter = new Limiter(4);
  private cache = new TtlCache();

  private get<T>(path: string, ttlMs: number): Promise<T | null> {
    return this.cache.get(path, ttlMs, () =>
      this.limiter.run(() => requestJson<T>(this.baseUrl + path, { allow404: true, timeoutMs: 45_000 })),
    );
  }

  /** Map a CurseForge project id to a Modpack Index id. */
  async lookupCurseForge(curseId: number, type: "mod" | "modpack"): Promise<MpiProject | null> {
    const res = await this.get<{ data: MpiProject }>(`/lookup/curseforge/${curseId}?type=${type}`, 24 * 60 * MIN);
    return res?.data ?? null;
  }

  async getModpackMods(mpiModpackId: number): Promise<MpiProject[]> {
    const res = await this.get<{ data: MpiProject[] }>(`/modpack/${mpiModpackId}/mods`, 6 * 60 * MIN);
    return res?.data ?? [];
  }

  async getModpack(mpiModpackId: number): Promise<MpiProject | null> {
    const res = await this.get<{ data: MpiProject }>(`/modpack/${mpiModpackId}`, 6 * 60 * MIN);
    return res?.data ?? null;
  }

  async getModpacksForMod(mpiModId: number, page = 1, limit = 100): Promise<MpiPage<MpiProject>> {
    const res = await this.get<MpiPage<MpiProject>>(`/mod/${mpiModId}/modpacks?limit=${limit}&page=${page}`, 6 * 60 * MIN);
    return res ?? { data: [] };
  }

  async totalModpacks(): Promise<number | null> {
    const res = await this.get<MpiPage<MpiProject>>(`/modpacks?limit=1`, 24 * 60 * MIN);
    return res?.meta?.total ?? null;
  }

  async modpackCountForMod(mpiModId: number): Promise<number | null> {
    const res = await this.get<MpiPage<MpiProject>>(`/mod/${mpiModId}/modpacks?limit=1`, 24 * 60 * MIN);
    return res?.meta?.total ?? null;
  }
}
