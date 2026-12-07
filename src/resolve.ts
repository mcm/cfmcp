import {
  CLASS_IDS,
  MOD_LOADER_NAMES,
  MOD_LOADERS,
  RELATION_TYPES,
  RELEASE_TYPES,
  type CfFile,
  type CfMod,
  type CurseForgeClient,
  type ModLoader,
} from "./curseforge.js";
import { splitGameVersions } from "./format.js";

export type Stability = "release" | "beta" | "alpha";
const STABILITY_MAX: Record<Stability, number> = { release: 1, beta: 2, alpha: 3 };

export interface Target {
  gameVersion?: string;
  loader?: ModLoader;
  /** Least stable release type to accept before falling back. Default "release". */
  stability?: Stability;
}

// ---------- identifiers ----------

const URL_CLASS: Record<string, number> = {
  "mc-mods": CLASS_IDS.mods,
  modpacks: CLASS_IDS.modpacks,
  "texture-packs": CLASS_IDS.resourcepacks,
  "resource-packs": CLASS_IDS.resourcepacks,
  shaders: CLASS_IDS.shaders,
  "data-packs": CLASS_IDS.datapacks,
  worlds: CLASS_IDS.worlds,
  customization: CLASS_IDS.customization,
  "mc-addons": CLASS_IDS.addons,
  "bukkit-plugins": CLASS_IDS.plugins,
};

export interface ParsedId {
  raw: string;
  id?: number;
  slug?: string;
  classId?: number;
}

/** Accepts a numeric id, a slug, or a curseforge.com project URL. */
export function parseIdentifier(input: string | number): ParsedId {
  const raw = String(input).trim();
  if (/^\d+$/.test(raw)) return { raw, id: Number(raw) };
  const m = raw.match(/curseforge\.com\/minecraft\/([^/]+)\/([^/?#]+)/i);
  if (m) return { raw, slug: decodeURIComponent(m[2]).toLowerCase(), classId: URL_CLASS[m[1].toLowerCase()] };
  return { raw, slug: raw.toLowerCase() };
}

export interface ResolvedProjects {
  /** Keyed by the raw identifier the caller supplied. */
  byInput: Map<string, CfMod>;
  notFound: string[];
}

export async function resolveProjects(
  cf: CurseForgeClient,
  inputs: Array<string | number>,
  defaultClassId?: number,
): Promise<ResolvedProjects> {
  const parsed = inputs.map(parseIdentifier);
  const ids = parsed.filter((p) => p.id !== undefined).map((p) => p.id!);
  const mods = ids.length ? await cf.getMods(ids) : [];
  const byId = new Map(mods.map((m) => [m.id, m]));
  const byInput = new Map<string, CfMod>();
  const notFound: string[] = [];

  await Promise.all(
    parsed.map(async (p) => {
      let mod: CfMod | null | undefined;
      if (p.id !== undefined) mod = byId.get(p.id) ?? (await cf.getMod(p.id));
      else if (p.slug) {
        mod = await cf.getModBySlug(p.slug, p.classId ?? defaultClassId);
        if (!mod && (p.classId ?? defaultClassId) !== undefined) mod = await cf.getModBySlug(p.slug);
      }
      if (mod) byInput.set(p.raw, mod);
      else notFound.push(p.raw);
    }),
  );
  return { byInput, notFound };
}

export async function resolveProject(cf: CurseForgeClient, input: string | number, defaultClassId?: number): Promise<CfMod> {
  const { byInput } = await resolveProjects(cf, [input], defaultClassId);
  const mod = byInput.get(String(input).trim());
  if (!mod) throw new Error(`No CurseForge project found for "${input}". Try search_projects to find the right id or slug.`);
  return mod;
}

// ---------- file selection ----------

/** Loader ids that can load mods for the target loader, best first. */
export function acceptedLoaders(loader: ModLoader | undefined, gameVersion?: string): number[] {
  switch (loader) {
    case undefined:
    case "any":
      return [];
    case "quilt":
      return [MOD_LOADERS.quilt, MOD_LOADERS.fabric];
    case "neoforge":
      // NeoForge for 1.20.1 is a Forge fork and still loads Forge mods.
      return gameVersion === "1.20.1" ? [MOD_LOADERS.neoforge, MOD_LOADERS.forge] : [MOD_LOADERS.neoforge];
    default:
      return [MOD_LOADERS[loader]];
  }
}

function loaderEnforced(mod: CfMod): boolean {
  return mod.classId === CLASS_IDS.mods || mod.classId === CLASS_IDS.modpacks || mod.classId === undefined;
}

/** How well a file matches the target loader: 0 = best, Infinity = incompatible. */
function fileLoaderRank(file: CfFile, accepted: number[]): number {
  if (!accepted.length) return 0;
  const tags = splitGameVersions(file.gameVersions).loaders;
  if (!tags.length) return 50; // untagged (common for very old files): allow, but rank low
  let best = Infinity;
  for (const t of tags) {
    const i = accepted.findIndex((id) => MOD_LOADER_NAMES[id] === t);
    if (i >= 0) best = Math.min(best, i);
  }
  return best;
}

export function fileSupports(file: CfFile, mod: CfMod | undefined, target: Target): { ok: boolean; reason?: string } {
  if (target.gameVersion && !file.gameVersions.includes(target.gameVersion)) {
    return { ok: false, reason: `file is for ${splitGameVersions(file.gameVersions).minecraft.join(", ") || "unknown versions"}, not ${target.gameVersion}` };
  }
  if (!mod || loaderEnforced(mod)) {
    const accepted = acceptedLoaders(target.loader, target.gameVersion);
    if (fileLoaderRank(file, accepted) === Infinity) {
      return { ok: false, reason: `file is for ${splitGameVersions(file.gameVersions).loaders.join(", ")}, not ${target.loader}` };
    }
  }
  return { ok: true };
}

export interface FileChoice {
  file: CfFile | null;
  note?: string;
}

interface Candidate {
  fileId: number;
  releaseType: number;
  loaderRank: number;
  file?: CfFile;
}

function pickCandidate(cands: Candidate[], stability: Stability): { cand?: Candidate; fellBack?: number } {
  if (!cands.length) return {};
  const max = STABILITY_MAX[stability];
  const byPreference = (a: Candidate, b: Candidate) => a.loaderRank - b.loaderRank || b.fileId - a.fileId;
  const preferred = cands.filter((c) => c.releaseType <= max).sort(byPreference);
  if (preferred.length) return { cand: preferred[0] };
  const rest = cands.slice().sort((a, b) => a.releaseType - b.releaseType || byPreference(a, b));
  return { cand: rest[0], fellBack: rest[0].releaseType };
}

/**
 * Pick the best file of a project for a Minecraft version + loader. Uses the project's
 * latestFilesIndexes first (cheap), then falls back to paging the files endpoint.
 */
export async function selectFile(cf: CurseForgeClient, mod: CfMod, target: Target): Promise<FileChoice> {
  const stability = target.stability ?? "release";
  const accepted = loaderEnforced(mod) ? acceptedLoaders(target.loader, target.gameVersion) : [];

  // 1) latestFilesIndexes
  const idxCands: Candidate[] = [];
  for (const idx of mod.latestFilesIndexes ?? []) {
    if (target.gameVersion && idx.gameVersion !== target.gameVersion) continue;
    let rank = 0;
    if (accepted.length) {
      if (idx.modLoader == null) rank = 50;
      else {
        const i = accepted.indexOf(idx.modLoader);
        if (i < 0) continue;
        rank = i;
      }
    }
    idxCands.push({ fileId: idx.fileId, releaseType: idx.releaseType, loaderRank: rank });
  }
  // Try candidates in preference order until one verifies (index entries without a loader need checking).
  const tried = new Set<number>();
  while (true) {
    const remaining = idxCands.filter((c) => !tried.has(c.fileId));
    const { cand, fellBack } = pickCandidate(remaining, stability);
    if (!cand) break;
    tried.add(cand.fileId);
    const file = await cf.getFile(mod.id, cand.fileId);
    if (file && fileSupports(file, mod, target).ok) {
      // If the index only gave a less-stable file, check the files endpoint for a stable one before falling back.
      if (fellBack) break;
      return { file };
    }
  }

  // 2) files endpoint
  const loaderQueries: Array<number | undefined> = accepted.length ? accepted : [undefined];
  const fileCands: Candidate[] = [];
  for (const lt of loaderQueries) {
    for (let index = 0; index < 400; index += 50) {
      const page = await cf.getFiles(mod.id, { gameVersion: target.gameVersion, modLoaderType: lt, index, pageSize: 50 });
      for (const f of page.data) {
        if (!fileSupports(f, mod, target).ok) continue;
        fileCands.push({ fileId: f.id, releaseType: f.releaseType, loaderRank: fileLoaderRank(f, accepted), file: f });
      }
      const total = page.pagination?.totalCount ?? 0;
      // Stop once we have a stable-enough candidate or run out of pages.
      if (fileCands.some((c) => c.releaseType <= STABILITY_MAX[stability]) || index + 50 >= total) break;
    }
  }
  const { cand, fellBack } = pickCandidate(fileCands, stability);
  if (!cand) {
    const what = [target.gameVersion, target.loader && target.loader !== "any" ? target.loader : undefined].filter(Boolean).join(" + ");
    return { file: null, note: `no file found for ${what || "the given filters"}` };
  }
  return {
    file: cand.file ?? (await cf.getFile(mod.id, cand.fileId)),
    note: fellBack ? `no ${stability} file available; using ${RELEASE_TYPES[fellBack]}` : undefined,
  };
}

/** Guess the target (Minecraft version + loader) a file was built for. */
export function inferTarget(file: CfFile): Target {
  const gv = splitGameVersions(file.gameVersions);
  const loaderName = gv.loaders[0]?.toLowerCase().replace(/\s/g, "") as ModLoader | undefined;
  return {
    gameVersion: gv.minecraft[0],
    loader: loaderName && loaderName in MOD_LOADERS ? loaderName : undefined,
  };
}

// ---------- dependency resolution ----------

export interface DepNode {
  mod: CfMod;
  file: CfFile | null;
  note?: string;
  depth: number;
  /** Mod ids that require this one. */
  requiredBy: Set<number>;
}

export interface Relation {
  from: number;
  to: number;
  relation: string;
}

export interface DependencyGraph {
  nodes: Map<number, DepNode>;
  optional: Relation[];
  incompatible: Relation[];
  embedded: Relation[];
  /** Required dependency ids CurseForge could not return (deleted / unavailable). */
  unavailable: Relation[];
  truncated: boolean;
}

/**
 * Breadth-first walk over required dependencies. `roots` are already-selected (mod, file)
 * pairs. Optional dependencies are recorded and only followed when includeOptional is set.
 */
export async function resolveDependencies(
  cf: CurseForgeClient,
  roots: Array<{ mod: CfMod; file: CfFile | null }>,
  target: Target,
  opts: { includeOptional?: boolean; maxDepth?: number; maxNodes?: number } = {},
): Promise<DependencyGraph> {
  const maxDepth = opts.maxDepth ?? 10;
  const maxNodes = opts.maxNodes ?? 400;
  const graph: DependencyGraph = { nodes: new Map(), optional: [], incompatible: [], embedded: [], unavailable: [], truncated: false };
  for (const r of roots) graph.nodes.set(r.mod.id, { mod: r.mod, file: r.file, depth: 0, requiredBy: new Set() });

  let frontier = roots.map((r) => r.mod.id);
  for (let depth = 1; frontier.length && depth <= maxDepth; depth++) {
    const toFetch = new Map<number, Set<number>>(); // dep id -> requirers
    for (const id of frontier) {
      const node = graph.nodes.get(id)!;
      for (const d of node.file?.dependencies ?? []) {
        const rel: Relation = { from: id, to: d.modId, relation: RELATION_TYPES[d.relationType] ?? String(d.relationType) };
        const follow = d.relationType === 3 || (opts.includeOptional && d.relationType === 2);
        if (d.relationType === 2) graph.optional.push(rel);
        else if (d.relationType === 5) graph.incompatible.push(rel);
        else if (d.relationType === 1 || d.relationType === 6) graph.embedded.push(rel);
        if (!follow) continue;
        const existing = graph.nodes.get(d.modId);
        if (existing) {
          existing.requiredBy.add(id);
          continue;
        }
        if (!toFetch.has(d.modId)) toFetch.set(d.modId, new Set());
        toFetch.get(d.modId)!.add(id);
      }
    }
    if (!toFetch.size) break;
    if (graph.nodes.size + toFetch.size > maxNodes) {
      graph.truncated = true;
      break;
    }
    const mods = await cf.getMods([...toFetch.keys()]);
    const found = new Map(mods.map((m) => [m.id, m]));
    const next: number[] = [];
    await Promise.all(
      [...toFetch.entries()].map(async ([depId, requirers]) => {
        const mod = found.get(depId) ?? (await cf.getMod(depId));
        if (!mod) {
          for (const r of requirers) graph.unavailable.push({ from: r, to: depId, relation: "requiredDependency" });
          return;
        }
        const choice = await selectFile(cf, mod, target);
        graph.nodes.set(depId, { mod, file: choice.file, note: choice.note, depth, requiredBy: requirers });
        next.push(depId);
      }),
    );
    frontier = next;
    if (depth === maxDepth && frontier.length) graph.truncated = true;
  }
  return graph;
}

/** Look up display names for a set of mod ids (best effort). */
export async function modNames(cf: CurseForgeClient, ids: number[], known: Iterable<CfMod> = []): Promise<Map<number, string>> {
  const names = new Map<number, string>();
  for (const m of known) names.set(m.id, m.name);
  const missing = [...new Set(ids)].filter((id) => !names.has(id));
  if (missing.length) for (const m of await cf.getMods(missing)) names.set(m.id, m.name);
  return names;
}
