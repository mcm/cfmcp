import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, extname, join, resolve as resolvePath } from "node:path";
import { homedir } from "node:os";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  CLASS_IDS,
  CLASS_NAMES,
  MINECRAFT_GAME_ID,
  MOD_LOADERS,
  RELEASE_TYPES,
  SORT_FIELDS,
  type CfFile,
  type CfMod,
  type CurseForgeClient,
  type ModLoader,
  type ProjectClass,
  type SortField,
} from "./curseforge.js";
import { curseForgeFingerprint } from "./fingerprint.js";
import { compareVersions, fileBrief, fileDetail, fileEnvironment, htmlToText, isMinecraftVersion, modBrief, modDetail } from "./format.js";
import type { ModpackIndexClient, MpiProject } from "./modpackindex.js";
import {
  fileSupports,
  inferTarget,
  modNames,
  resolveDependencies,
  resolveProject,
  resolveProjects,
  selectFile,
  type DependencyGraph,
  type Stability,
  type Target,
} from "./resolve.js";
import { readRemoteZipEntry, readZipEntry } from "./zip.js";

// ---------- shared schema pieces ----------

const projectClass = z
  .enum(Object.keys(CLASS_IDS) as [ProjectClass, ...ProjectClass[]])
  .describe("Project type: mods, modpacks, resourcepacks, shaders, datapacks, worlds, customization, addons, plugins");
const loader = z
  .enum(Object.keys(MOD_LOADERS) as [ModLoader, ...ModLoader[]])
  .describe("Mod loader: forge, neoforge, fabric, quilt (also any, cauldron, liteloader)");
const gameVersion = z.string().describe('Minecraft version, exactly as CurseForge lists it, e.g. "1.20.1" or "1.21.1"');
const identifier = z
  .union([z.string(), z.number()])
  .describe('Project id (e.g. 238222), slug (e.g. "jei") or curseforge.com project URL');
const stability = z
  .enum(["release", "beta", "alpha"])
  .default("release")
  .describe("Least stable release type to accept. Falls back to less stable files (and says so) only when nothing else exists.");
const modEntry = z.union([
  identifier,
  z.object({
    project: identifier,
    fileId: z.number().int().optional().describe("Pin this exact file instead of auto-selecting one"),
  }),
]);

// ---------- helpers ----------

type ToolResult = { content: Array<{ type: "text"; text: string }>; isError?: boolean };

function ok(value: unknown): ToolResult {
  return { content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }] };
}

function wrap<A>(fn: (args: A) => Promise<unknown>) {
  return async (args: A): Promise<ToolResult> => {
    try {
      return ok(await fn(args));
    } catch (err) {
      return { content: [{ type: "text", text: `Error: ${err instanceof Error ? err.message : String(err)}` }], isError: true };
    }
  };
}

function classId(type?: ProjectClass): number | undefined {
  return type ? CLASS_IDS[type] : undefined;
}

function expandHome(p: string): string {
  return p.startsWith("~/") || p === "~" ? join(homedir(), p.slice(1)) : p;
}

function fileRef(f: CfFile | null) {
  if (!f) return undefined;
  return { fileId: f.id, fileName: f.fileName, releaseType: RELEASE_TYPES[f.releaseType] ?? f.releaseType, date: f.fileDate.slice(0, 10) };
}

function normalizeEntries(entries: Array<z.infer<typeof modEntry>>) {
  return entries.map((e) => (typeof e === "object" ? { input: String(e.project).trim(), fileId: e.fileId } : { input: String(e).trim(), fileId: undefined as number | undefined }));
}

interface ListCheck {
  target: Target;
  entries: Array<{ input: string; mod?: CfMod; file: CfFile | null; status: string; note?: string }>;
  graph: DependencyGraph;
  notFound: string[];
  duplicates: string[];
}

/** Shared logic for check_mod_list and build_modpack_manifest. */
async function checkList(
  cf: CurseForgeClient,
  rawEntries: Array<z.infer<typeof modEntry>>,
  target: Target,
  includeOptional: boolean,
): Promise<ListCheck> {
  const entries = normalizeEntries(rawEntries);
  const { byInput, notFound } = await resolveProjects(
    cf,
    entries.map((e) => e.input),
    CLASS_IDS.mods,
  );

  const seen = new Map<number, string>();
  const duplicates: string[] = [];
  const out: ListCheck["entries"] = [];
  await Promise.all(
    entries.map(async (e) => {
      const mod = byInput.get(e.input);
      if (!mod) return;
      if (seen.has(mod.id)) {
        duplicates.push(`${e.input} (same project as ${seen.get(mod.id)})`);
        return;
      }
      seen.set(mod.id, e.input);
      if (e.fileId !== undefined) {
        const file = await cf.getFile(mod.id, e.fileId);
        if (!file) {
          out.push({ input: e.input, mod, file: null, status: "pinned-file-not-found" });
          return;
        }
        const sup = fileSupports(file, mod, target);
        out.push({ input: e.input, mod, file, status: sup.ok ? "ok" : "pinned-file-incompatible", note: sup.reason });
        return;
      }
      const choice = await selectFile(cf, mod, target);
      out.push({ input: e.input, mod, file: choice.file, status: choice.file ? "ok" : "no-compatible-file", note: choice.note });
    }),
  );
  // Keep the caller's order.
  const order = new Map(entries.map((e, i) => [e.input, i]));
  out.sort((a, b) => (order.get(a.input) ?? 0) - (order.get(b.input) ?? 0));

  const graph = await resolveDependencies(
    cf,
    out.filter((e) => e.mod).map((e) => ({ mod: e.mod!, file: e.file })),
    target,
    { includeOptional },
  );
  return { target, entries: out, graph, notFound, duplicates };
}

function modWarnings(mod: CfMod, file: CfFile | null): string[] {
  const w: string[] = [];
  if (mod.status !== 4) w.push(`${mod.name}: project status is "${({ 7: "inactive", 8: "abandoned", 9: "deleted" } as Record<number, string>)[mod.status] ?? mod.status}"`);
  if (mod.allowModDistribution === false) w.push(`${mod.name}: author disabled third-party distribution (downloadUrl is null; launchers must download it via CurseForge)`);
  if (file) {
    const env = fileEnvironment(file);
    if (env === "client-only") w.push(`${mod.name}: file is tagged client-only (leave out of a server pack)`);
    if (env === "server-only") w.push(`${mod.name}: file is tagged server-only`);
  }
  return w;
}

/** Loader versions for a Minecraft version, best first (recommended, latest, then newest). */
async function loaderVersions(cf: CurseForgeClient, gameVersion: string, loader?: string) {
  let ls = (await cf.getModLoaders(gameVersion, true)).filter((l) => l.gameVersion === gameVersion);
  if (loader) ls = ls.filter((l) => l.name.toLowerCase().startsWith(`${loader}-`));
  const suffix = `-${gameVersion}`;
  const ver = (name: string) => {
    const v = name.replace(/^[a-z]+-/i, "");
    return v.endsWith(suffix) ? v.slice(0, -suffix.length) : v;
  };
  const rows = ls
    .map((l) => ({ ...l, loader: l.name.split("-")[0].toLowerCase(), version: ver(l.name) }))
    .sort((x, y) => x.loader.localeCompare(y.loader) || compareVersions(y.version, x.version));
  // CurseForge leaves stale latest/recommended flags on old builds: keep only the newest flagged one per loader.
  const seenRec = new Set<string>();
  const seenLatest = new Set<string>();
  for (const r of rows) {
    if (r.recommended) r.recommended = !seenRec.has(r.loader) && !!seenRec.add(r.loader);
    if (r.latest) r.latest = !seenLatest.has(r.loader) && !!seenLatest.add(r.loader);
  }
  return rows;
}

/** The loader version to use by default: recommended, else latest, else newest. */
function defaultLoader<T extends { recommended: boolean; latest: boolean }>(rows: T[]): T | undefined {
  return rows.find((r) => r.recommended) ?? rows.find((r) => r.latest) ?? rows[0];
}

// ---------- registration ----------

export function registerTools(server: McpServer, cf: CurseForgeClient, mpi: ModpackIndexClient) {
  const readOnly = { readOnlyHint: true, openWorldHint: true } as const;

  server.registerTool(
    "search_projects",
    {
      title: "Search CurseForge projects",
      description:
        "Search CurseForge for Minecraft mods, modpacks, resource packs, shaders, data packs and more. Filter by Minecraft version, mod loader and category, sort by popularity/downloads/updated. Returns compact results with ids, slugs, download counts and the versions/loaders each project supports.",
      inputSchema: {
        query: z.string().optional().describe("Free-text search"),
        type: projectClass.default("mods"),
        gameVersion: gameVersion.optional(),
        loader: loader.optional(),
        loaders: z.array(loader).max(5).optional().describe("Match any of several loaders (instead of loader)"),
        categoryIds: z.array(z.number().int()).max(10).optional().describe("Category ids from list_categories (matches any)"),
        authorId: z.number().int().optional(),
        sortBy: z
          .enum(Object.keys(SORT_FIELDS) as [SortField, ...SortField[]])
          .default("popularity")
          .describe("popularity, totalDownloads, lastUpdated, releasedDate, name, rating, featured, …"),
        sortOrder: z.enum(["asc", "desc"]).default("desc"),
        pageSize: z.number().int().min(1).max(50).default(20),
        index: z.number().int().min(0).max(9999).default(0).describe("Offset of the first result (index + pageSize must be ≤ 10000)"),
        gameId: z.number().int().default(MINECRAFT_GAME_ID).describe("CurseForge game id (432 = Minecraft)"),
      },
      annotations: readOnly,
    },
    wrap(async (a) => {
      const res = await cf.search({
        gameId: a.gameId,
        classId: a.gameId === MINECRAFT_GAME_ID ? classId(a.type) : undefined,
        searchFilter: a.query,
        gameVersion: a.gameVersion,
        modLoaderType: a.loader && a.loader !== "any" && !a.loaders?.length ? MOD_LOADERS[a.loader] : undefined,
        modLoaderTypes: a.loaders?.length ? a.loaders.map((l) => MOD_LOADERS[l]) : undefined,
        categoryIds: a.categoryIds,
        authorId: a.authorId,
        sortField: SORT_FIELDS[a.sortBy],
        sortOrder: a.sortOrder,
        pageSize: a.pageSize,
        index: a.index,
      });
      return {
        total: res.pagination?.totalCount,
        index: a.index,
        returned: res.data.length,
        results: res.data.map(modBrief),
      };
    }),
  );

  server.registerTool(
    "get_project",
    {
      title: "Get a CurseForge project",
      description:
        "Get full details for one mod/modpack/etc. by id, slug or URL: authors, categories, links, status, distribution permission, the Minecraft versions supported per loader, recent files, and optionally the description as plain text.",
      inputSchema: {
        project: identifier,
        type: projectClass.optional().describe("Helps disambiguate slugs that exist in several project types"),
        includeDescription: z.boolean().default(false),
        descriptionMaxChars: z.number().int().min(200).max(50000).default(6000),
      },
      annotations: readOnly,
    },
    wrap(async (a) => {
      const mod = await resolveProject(cf, a.project, classId(a.type));
      const detail: Record<string, unknown> = modDetail(mod);
      if (a.includeDescription) {
        const html = await cf.getDescription(mod.id);
        detail.description = html ? htmlToText(html, a.descriptionMaxChars) : null;
      }
      return detail;
    }),
  );

  server.registerTool(
    "get_projects",
    {
      title: "Get several CurseForge projects",
      description: "Look up many projects at once by id, slug or URL. Returns the compact form for each plus any that were not found.",
      inputSchema: {
        projects: z.array(identifier).min(1).max(200),
        type: projectClass.optional(),
      },
      annotations: readOnly,
    },
    wrap(async (a) => {
      const { byInput, notFound } = await resolveProjects(cf, a.projects, classId(a.type));
      return {
        results: [...byInput.entries()].map(([input, m]) => ({ input, ...modBrief(m) })),
        notFound,
      };
    }),
  );

  server.registerTool(
    "list_project_files",
    {
      title: "List a project's files",
      description:
        "List files (versions) of a project, newest first, optionally filtered by Minecraft version, loader and release type. Use to see what versions exist or to choose a specific file to pin.",
      inputSchema: {
        project: identifier,
        type: projectClass.optional(),
        gameVersion: gameVersion.optional(),
        loader: loader.optional(),
        releaseTypes: z.array(z.enum(["release", "beta", "alpha"])).optional().describe("Only these release types (filtered client-side)"),
        pageSize: z.number().int().min(1).max(50).default(20),
        index: z.number().int().min(0).default(0),
      },
      annotations: readOnly,
    },
    wrap(async (a) => {
      const mod = await resolveProject(cf, a.project, classId(a.type));
      const res = await cf.getFiles(mod.id, {
        gameVersion: a.gameVersion,
        modLoaderType: a.loader && a.loader !== "any" ? MOD_LOADERS[a.loader] : undefined,
        index: a.index,
        pageSize: a.pageSize,
      });
      let files = res.data.slice().sort((x, y) => y.id - x.id);
      if (a.releaseTypes?.length) files = files.filter((f) => a.releaseTypes!.includes(RELEASE_TYPES[f.releaseType] as Stability));
      return {
        project: { id: mod.id, name: mod.name, slug: mod.slug },
        total: res.pagination?.totalCount,
        index: a.index,
        files: files.map((f) => ({ ...fileBrief(f), dependencies: f.dependencies.length || undefined, isServerPack: f.isServerPack || undefined })),
      };
    }),
  );

  server.registerTool(
    "get_file",
    {
      title: "Get a file",
      description:
        "Get one file of a project: versions, loaders, client/server environment, hashes, download URL, server pack id, and dependencies (with names). Optionally include the changelog as text.",
      inputSchema: {
        project: identifier,
        fileId: z.number().int(),
        includeChangelog: z.boolean().default(false),
        changelogMaxChars: z.number().int().min(200).max(50000).default(4000),
      },
      annotations: readOnly,
    },
    wrap(async (a) => {
      const mod = await resolveProject(cf, a.project);
      const file = await cf.getFile(mod.id, a.fileId);
      if (!file) throw new Error(`File ${a.fileId} not found in project ${mod.name} (${mod.id})`);
      const names = await modNames(cf, file.dependencies.map((d) => d.modId));
      const out: Record<string, unknown> = { project: { id: mod.id, name: mod.name, slug: mod.slug }, ...fileDetail(file, names) };
      if (a.includeChangelog) {
        const html = await cf.getChangelog(mod.id, file.id);
        out.changelog = html ? htmlToText(html, a.changelogMaxChars) : null;
      }
      return out;
    }),
  );

  server.registerTool(
    "find_compatible_file",
    {
      title: "Find the best file for a version + loader",
      description:
        "Pick the newest file of a project that works with a Minecraft version and loader (preferring releases). Understands that Quilt loads Fabric mods and NeoForge 1.20.1 loads Forge mods. Returns the file with its dependencies.",
      inputSchema: {
        project: identifier,
        type: projectClass.optional(),
        gameVersion,
        loader: loader.optional().describe("Required for mods; ignored for resource packs, shaders, etc."),
        stability,
      },
      annotations: readOnly,
    },
    wrap(async (a) => {
      const mod = await resolveProject(cf, a.project, classId(a.type) ?? CLASS_IDS.mods);
      const choice = await selectFile(cf, mod, { gameVersion: a.gameVersion, loader: a.loader, stability: a.stability });
      if (!choice.file) {
        return {
          project: { id: mod.id, name: mod.name, slug: mod.slug },
          compatible: false,
          note: choice.note,
          supports: modDetail(mod).supports,
        };
      }
      const names = await modNames(cf, choice.file.dependencies.map((d) => d.modId));
      return {
        project: { id: mod.id, name: mod.name, slug: mod.slug },
        compatible: true,
        note: choice.note,
        file: fileDetail(choice.file, names),
      };
    }),
  );

  server.registerTool(
    "get_dependencies",
    {
      title: "Resolve a mod's dependencies",
      description:
        "Resolve the full dependency tree of a mod for a Minecraft version + loader (or for a specific file): every required dependency (recursively) with the file to use, plus optional dependencies, declared incompatibilities and embedded libraries.",
      inputSchema: {
        project: identifier,
        fileId: z.number().int().optional().describe("Start from this exact file. If gameVersion/loader are omitted they are inferred from it."),
        gameVersion: gameVersion.optional(),
        loader: loader.optional(),
        stability,
        includeOptional: z.boolean().default(false).describe("Also resolve optional dependencies (recursively)"),
        maxDepth: z.number().int().min(1).max(20).default(10),
      },
      annotations: readOnly,
    },
    wrap(async (a) => {
      const mod = await resolveProject(cf, a.project, CLASS_IDS.mods);
      let target: Target = { gameVersion: a.gameVersion, loader: a.loader, stability: a.stability };
      let root: CfFile | null;
      let note: string | undefined;
      if (a.fileId !== undefined) {
        root = await cf.getFile(mod.id, a.fileId);
        if (!root) throw new Error(`File ${a.fileId} not found in ${mod.name}`);
        const inferred = inferTarget(root);
        target = { gameVersion: a.gameVersion ?? inferred.gameVersion, loader: a.loader ?? inferred.loader, stability: a.stability };
      } else {
        if (!a.gameVersion) throw new Error("Provide gameVersion (and loader for mods), or a fileId to infer them from.");
        const choice = await selectFile(cf, mod, target);
        root = choice.file;
        note = choice.note;
        if (!root) throw new Error(`${mod.name} has no file for ${[a.gameVersion, a.loader].filter(Boolean).join(" + ")}`);
      }
      const graph = await resolveDependencies(cf, [{ mod, file: root }], target, { includeOptional: a.includeOptional, maxDepth: a.maxDepth });
      const relIds = [...graph.optional, ...graph.incompatible, ...graph.embedded].map((r) => r.to);
      const names = await modNames(cf, relIds, [...graph.nodes.values()].map((n) => n.mod));
      const nm = (id: number) => names.get(id) ?? String(id);
      const required = [...graph.nodes.values()]
        .filter((n) => n.depth > 0)
        .sort((x, y) => x.depth - y.depth)
        .map((n) => ({
          id: n.mod.id,
          name: n.mod.name,
          slug: n.mod.slug,
          depth: n.depth,
          requiredBy: [...n.requiredBy].map(nm),
          file: fileRef(n.file),
          environment: n.file ? fileEnvironment(n.file) : undefined,
          note: n.note ?? (n.file ? undefined : "no compatible file found"),
        }));
      const dedupe = (rels: typeof graph.optional) =>
        Object.values(
          rels.reduce<Record<number, { id: number; name: string; declaredBy: string[] }>>((acc, r) => {
            (acc[r.to] ??= { id: r.to, name: nm(r.to), declaredBy: [] }).declaredBy.push(nm(r.from));
            return acc;
          }, {}),
        );
      return {
        target: { gameVersion: target.gameVersion, loader: target.loader },
        root: { id: mod.id, name: mod.name, file: fileRef(root), note },
        required,
        optional: dedupe(graph.optional).filter((o) => !graph.nodes.has(o.id) || a.includeOptional),
        incompatible: dedupe(graph.incompatible),
        embedded: dedupe(graph.embedded),
        unavailable: graph.unavailable.map((r) => ({ id: r.to, requiredBy: nm(r.from) })),
        truncated: graph.truncated || undefined,
      };
    }),
  );

  server.registerTool(
    "check_mod_list",
    {
      title: "Check a modpack's mod list",
      description:
        "Validate a whole list of mods for one Minecraft version + loader. For each mod it picks (or verifies a pinned) compatible file, then reports mods with no compatible file, required dependencies missing from the list (with the file to add), declared incompatibilities between mods in the list, optional add-ons other mods suggest, duplicates, and warnings (client-only, abandoned, distribution disabled). Use this repeatedly while building a pack.",
      inputSchema: {
        gameVersion,
        loader,
        mods: z.array(modEntry).min(1).max(500).describe('Ids, slugs, URLs, or {project, fileId} to pin a file. E.g. ["jei", 238222, {"project": "create", "fileId": 5838779}]'),
        stability,
        includeOptional: z.boolean().default(false).describe("Treat optional dependencies as required when resolving"),
      },
      annotations: readOnly,
    },
    wrap(async (a) => {
      const target: Target = { gameVersion: a.gameVersion, loader: a.loader, stability: a.stability };
      const res = await checkList(cf, a.mods, target, a.includeOptional);
      const listed = new Set(res.entries.filter((e) => e.mod).map((e) => e.mod!.id));
      const nodes = [...res.graph.nodes.values()];
      const relIds = [...res.graph.optional, ...res.graph.incompatible].map((r) => r.to);
      const names = await modNames(cf, relIds, nodes.map((n) => n.mod));
      const nm = (id: number) => names.get(id) ?? String(id);
      const inPack = new Set(nodes.filter((n) => n.file || listed.has(n.mod.id)).map((n) => n.mod.id));

      const missing = nodes
        .filter((n) => !listed.has(n.mod.id))
        .sort((x, y) => x.depth - y.depth)
        .map((n) => ({
          id: n.mod.id,
          name: n.mod.name,
          slug: n.mod.slug,
          requiredBy: [...n.requiredBy].map(nm),
          file: fileRef(n.file),
          note: n.note ?? (n.file ? undefined : "no compatible file found for this dependency"),
        }));

      const conflicts = res.graph.incompatible
        .filter((r) => inPack.has(r.to))
        .map((r) => ({ mod: nm(r.from), incompatibleWith: nm(r.to), declaredBy: nm(r.from) }));

      const suggestions = Object.values(
        res.graph.optional
          .filter((r) => !inPack.has(r.to))
          .reduce<Record<number, { id: number; name: string; suggestedBy: string[] }>>((acc, r) => {
            (acc[r.to] ??= { id: r.to, name: nm(r.to), suggestedBy: [] }).suggestedBy.push(nm(r.from));
            return acc;
          }, {}),
      ).sort((x, y) => y.suggestedBy.length - x.suggestedBy.length);

      const warnings = nodes.flatMap((n) => modWarnings(n.mod, n.file));
      for (const u of res.graph.unavailable) warnings.push(`${nm(u.from)} requires project ${u.to}, which CurseForge no longer serves`);
      if (res.graph.truncated) warnings.push("dependency resolution stopped early (very large graph)");

      const problems = res.entries.filter((e) => e.status !== "ok");
      return {
        target: { gameVersion: a.gameVersion, loader: a.loader },
        summary: {
          requested: a.mods.length,
          resolved: res.entries.length,
          withCompatibleFile: res.entries.length - problems.length,
          problems: problems.length,
          missingDependencies: missing.length,
          conflicts: conflicts.length,
          notFound: res.notFound.length,
          duplicates: res.duplicates.length,
        },
        mods: res.entries.map((e) => ({
          input: e.input,
          id: e.mod?.id,
          name: e.mod?.name,
          status: e.status,
          file: fileRef(e.file),
          environment: e.file ? fileEnvironment(e.file) : undefined,
          note: e.note,
        })),
        missingDependencies: missing,
        conflicts,
        optionalSuggestions: suggestions.slice(0, 40),
        notFound: res.notFound,
        duplicates: res.duplicates,
        warnings,
      };
    }),
  );

  server.registerTool(
    "build_modpack_manifest",
    {
      title: "Build a CurseForge modpack manifest",
      description:
        "Resolve a mod list (adding missing required dependencies) and produce a CurseForge manifest.json (manifestType minecraftModpack) that the CurseForge app, Prism Launcher and others can import. Optionally writes it to disk. Run check_mod_list first to fix problems.",
      inputSchema: {
        name: z.string(),
        version: z.string().default("1.0.0"),
        author: z.string().default(""),
        gameVersion,
        loader: z.enum(["forge", "neoforge", "fabric", "quilt"]),
        loaderVersion: z.string().optional().describe('e.g. "47.3.0" for Forge or "0.16.9" for Fabric. Default: recommended, else latest, for the Minecraft version.'),
        mods: z.array(modEntry).min(1).max(1000),
        stability,
        includeDependencies: z.boolean().default(true).describe("Add required dependencies that are missing from the list"),
        outputPath: z.string().optional().describe("Write manifest.json here (a file path or a directory). ~ is expanded."),
      },
      annotations: { readOnlyHint: false, openWorldHint: true, destructiveHint: false },
    },
    wrap(async (a) => {
      const target: Target = { gameVersion: a.gameVersion, loader: a.loader, stability: a.stability };
      const res = await checkList(cf, a.mods, target, false);

      let loaderId: string;
      if (a.loaderVersion) loaderId = `${a.loader}-${a.loaderVersion.replace(new RegExp(`^${a.loader}-`), "")}`;
      else {
        const pick = defaultLoader(await loaderVersions(cf, a.gameVersion, a.loader));
        if (!pick) throw new Error(`CurseForge lists no ${a.loader} versions for Minecraft ${a.gameVersion}; pass loaderVersion explicitly.`);
        loaderId = `${a.loader}-${pick.version}`;
      }

      const files: Array<{ projectID: number; fileID: number; required: boolean }> = [];
      const skipped: Array<{ input: string; reason: string }> = [];
      const added: Array<{ id: number; name: string; fileId: number }> = [];
      for (const e of res.entries) {
        if (e.file && e.status === "ok") files.push({ projectID: e.mod!.id, fileID: e.file.id, required: true });
        else skipped.push({ input: e.input, reason: e.note ?? e.status });
      }
      const listed = new Set(res.entries.map((e) => e.mod?.id));
      if (a.includeDependencies) {
        for (const n of res.graph.nodes.values()) {
          if (listed.has(n.mod.id)) continue;
          if (n.file) {
            files.push({ projectID: n.mod.id, fileID: n.file.id, required: true });
            added.push({ id: n.mod.id, name: n.mod.name, fileId: n.file.id });
          } else skipped.push({ input: `${n.mod.name} (dependency)`, reason: n.note ?? "no compatible file" });
        }
      }

      const manifest = {
        minecraft: { version: a.gameVersion, modLoaders: [{ id: loaderId, primary: true }] },
        manifestType: "minecraftModpack",
        manifestVersion: 1,
        name: a.name,
        version: a.version,
        author: a.author,
        files,
        overrides: "overrides",
      };

      let writtenTo: string | undefined;
      if (a.outputPath) {
        let p = resolvePath(expandHome(a.outputPath));
        const st = await stat(p).catch(() => null);
        if (st?.isDirectory() || a.outputPath.endsWith("/")) p = join(p, "manifest.json");
        await mkdir(dirname(p), { recursive: true });
        await writeFile(p, JSON.stringify(manifest, null, 2) + "\n");
        writtenTo = p;
      }

      return {
        writtenTo,
        fileCount: files.length,
        addedDependencies: added,
        skipped,
        notFound: res.notFound,
        hint: "Zip manifest.json with an overrides/ folder (configs, scripts, etc.) to make an importable modpack.",
        manifest: writtenTo ? undefined : manifest,
      };
    }),
  );

  server.registerTool(
    "list_categories",
    {
      title: "List categories",
      description: "List CurseForge categories for a project type (e.g. Technology, Magic, Adventure for mods). Use the ids with search_projects.",
      inputSchema: { type: projectClass.default("mods"), gameId: z.number().int().default(MINECRAFT_GAME_ID) },
      annotations: readOnly,
    },
    wrap(async (a) => {
      const cats = await cf.getCategories(a.gameId, a.gameId === MINECRAFT_GAME_ID ? classId(a.type) : undefined);
      const byId = new Map(cats.map((c) => [c.id, c]));
      return cats
        .filter((c) => !c.isClass)
        .map((c) => {
          const parent = c.parentCategoryId !== undefined ? byId.get(c.parentCategoryId) : undefined;
          return { id: c.id, name: c.name, slug: c.slug, parent: parent && !parent.isClass ? parent.name : undefined };
        })
        .sort((x, y) => (x.parent ?? x.name).localeCompare(y.parent ?? y.name) || x.name.localeCompare(y.name));
    }),
  );

  server.registerTool(
    "list_minecraft_versions",
    {
      title: "List Minecraft versions",
      description: "List Minecraft versions known to CurseForge, newest first.",
      inputSchema: { includeSnapshots: z.boolean().default(false), limit: z.number().int().min(1).max(500).default(100) },
      annotations: readOnly,
    },
    wrap(async (a) => {
      const vs = (await cf.getMinecraftVersions())
        .map((v) => v.versionString)
        .filter((v) => (a.includeSnapshots ? true : /^\d+(\.\d+)+$/.test(v)))
        .sort((x, y) => (isMinecraftVersion(x) && isMinecraftVersion(y) ? compareVersions(y, x) : 0));
      return [...new Set(vs)].slice(0, a.limit);
    }),
  );

  server.registerTool(
    "list_mod_loaders",
    {
      title: "List mod loader versions",
      description: "List Forge/NeoForge/Fabric/Quilt loader versions CurseForge knows for a Minecraft version, marking recommended and latest.",
      inputSchema: {
        gameVersion,
        loader: z.enum(["forge", "neoforge", "fabric", "quilt"]).optional(),
        limit: z.number().int().min(1).max(500).default(10).describe("Max versions per loader"),
      },
      annotations: readOnly,
    },
    wrap(async (a) => {
      const ls = await loaderVersions(cf, a.gameVersion, a.loader);
      const perLoader = new Map<string, number>();
      return ls
        .filter((l) => {
          const n = (perLoader.get(l.loader) ?? 0) + 1;
          perLoader.set(l.loader, n);
          return n <= a.limit;
        })
        .map((l) => ({
          loader: l.loader,
          version: l.version,
          manifestId: `${l.loader}-${l.version}`,
          recommended: l.recommended || undefined,
          latest: l.latest || undefined,
          date: l.dateModified.slice(0, 10),
        }));
    }),
  );

  server.registerTool(
    "identify_mod_files",
    {
      title: "Identify local mod files",
      description:
        "Identify local .jar/.zip files (or every one in a folder, e.g. a mods/ directory) on CurseForge by fingerprint. Optionally report which have a newer compatible file for a target Minecraft version + loader.",
      inputSchema: {
        paths: z.array(z.string()).min(1).max(50).describe("Files or directories. ~ is expanded."),
        checkUpdates: z
          .object({ gameVersion, loader: loader.optional(), stability })
          .optional()
          .describe("Also look for the best file for this target"),
      },
      annotations: readOnly,
    },
    wrap(async (a) => {
      const files: string[] = [];
      for (const raw of a.paths) {
        const p = resolvePath(expandHome(raw));
        const st = await stat(p).catch(() => null);
        if (!st) throw new Error(`Not found: ${p}`);
        if (st.isDirectory()) {
          for (const name of await readdir(p)) if ([".jar", ".zip"].includes(extname(name).toLowerCase())) files.push(join(p, name));
        } else files.push(p);
      }
      if (files.length > 2000) throw new Error(`Too many files (${files.length}); narrow the paths.`);
      const prints = new Map<number, string[]>();
      for (const f of files) {
        const fp = curseForgeFingerprint(await readFile(f));
        prints.set(fp, [...(prints.get(fp) ?? []), f]);
      }
      const matched: unknown[] = [];
      const matchedFps = new Set<number>();
      const fps = [...prints.keys()];
      const results = [];
      for (let i = 0; i < fps.length; i += 500) results.push(await cf.matchFingerprints(fps.slice(i, i + 500)));
      const exact = results.flatMap((r) => r.exactMatches);
      const mods = new Map((await cf.getMods(exact.map((m) => m.id))).map((m) => [m.id, m]));
      for (const m of exact) {
        const fp = m.file.fileFingerprint!;
        matchedFps.add(fp);
        const mod = mods.get(m.id);
        let update: unknown;
        if (a.checkUpdates && mod) {
          const choice = await selectFile(cf, mod, a.checkUpdates);
          update = choice.file
            ? choice.file.id === m.file.id
              ? "up to date"
              : { ...fileRef(choice.file), newer: choice.file.id > m.file.id, note: choice.note }
            : choice.note ?? "no compatible file";
        }
        for (const path of prints.get(fp) ?? []) {
          matched.push({
            path,
            project: { id: m.id, name: mod?.name, slug: mod?.slug },
            file: fileBrief(m.file),
            update,
          });
        }
      }
      const unmatched = [...prints.entries()].filter(([fp]) => !matchedFps.has(fp)).flatMap(([, ps]) => ps);
      return { scanned: files.length, matched, unmatched };
    }),
  );

  // ---------- modpack contents & usage (Modpack Index + manifests) ----------

  async function modpackFromManifest(pack: CfMod, fileId?: number) {
    let file: CfFile | null;
    if (fileId !== undefined) file = await cf.getFile(pack.id, fileId);
    else {
      file = pack.mainFileId ? await cf.getFile(pack.id, pack.mainFileId) : null;
      if (!file || file.isServerPack) {
        const latest = (pack.latestFiles ?? []).filter((f) => !f.isServerPack).sort((x, y) => y.id - x.id)[0];
        file = latest ?? file;
      }
    }
    if (!file) throw new Error("Modpack file not found");
    if (!file.downloadUrl) throw new Error("This modpack file has no public download URL");
    let raw = await readRemoteZipEntry(file.downloadUrl, file.fileLength, "manifest.json");
    if (raw === undefined) {
      // Server ignored Range requests: download the whole archive (bounded).
      const maxBytes = Number(process.env.CFMCP_MAX_MODPACK_BYTES) || 250 * 1024 * 1024;
      if (file.fileLength > maxBytes) throw new Error(`Modpack file is ${Math.round(file.fileLength / 1e6)} MB (limit ${Math.round(maxBytes / 1e6)} MB)`);
      const res = await fetch(file.downloadUrl, { signal: AbortSignal.timeout(180_000) });
      if (!res.ok) throw new Error(`Download failed: HTTP ${res.status}`);
      raw = await readZipEntry(new Uint8Array(await res.arrayBuffer()), "manifest.json");
    }
    if (!raw) throw new Error("manifest.json not found in the modpack file");
    const manifest = JSON.parse(raw.toString("utf8").replace(/^﻿/, "")) as {
      minecraft?: { version?: string; modLoaders?: Array<{ id: string; primary?: boolean }> };
      name?: string;
      version?: string;
      author?: string;
      files?: Array<{ projectID: number; fileID: number; required?: boolean }>;
    };
    const entries = manifest.files ?? [];
    const mods = new Map((await cf.getMods(entries.map((f) => f.projectID))).map((m) => [m.id, m]));
    return {
      source: "modpack manifest (exact)",
      pack: { id: pack.id, name: pack.name, slug: pack.slug },
      file: { id: file.id, displayName: file.displayName, date: file.fileDate.slice(0, 10) },
      minecraft: manifest.minecraft?.version,
      modLoaders: manifest.minecraft?.modLoaders?.map((l) => l.id),
      count: entries.length,
      mods: entries
        .map((f) => {
          const m = mods.get(f.projectID);
          return {
            id: f.projectID,
            fileId: f.fileID,
            name: m?.name,
            slug: m?.slug,
            type: m?.classId !== undefined && m.classId !== CLASS_IDS.mods ? CLASS_NAMES[m.classId] : undefined,
            optional: f.required === false || undefined,
          };
        })
        .sort((x, y) => (x.name ?? "").localeCompare(y.name ?? "")),
    };
  }

  async function modpackFromIndex(pack: CfMod) {
    const mp = await mpi.lookupCurseForge(pack.id, "modpack");
    if (!mp) throw new Error(`${pack.name} is not tracked by Modpack Index`);
    const mods = await mpi.getModpackMods(mp.id);
    return {
      source: "Modpack Index (latest indexed version)",
      pack: { id: pack.id, name: pack.name, slug: pack.slug, modpackIndexUrl: mp.page_url },
      lastIndexed: mp.last_modified,
      count: mods.length,
      mods: mods
        .map((m) => ({ id: m.curse_info?.curse_id, name: m.name, downloads: m.download_count }))
        .sort((x, y) => x.name.localeCompare(y.name)),
    };
  }

  server.registerTool(
    "get_modpack_contents",
    {
      title: "List the mods in a modpack",
      description:
        "List the mods in a CurseForge modpack. By default reads the exact manifest.json from the pack's main (or a given) file; falls back to Modpack Index, which tracks pack contents. Useful for borrowing ideas from popular packs or checking what a pack already includes.",
      inputSchema: {
        modpack: identifier,
        fileId: z.number().int().optional().describe("A specific modpack file (version). Implies source=manifest."),
        source: z.enum(["auto", "manifest", "index"]).default("auto"),
      },
      annotations: readOnly,
    },
    wrap(async (a) => {
      const pack = await resolveProject(cf, a.modpack, CLASS_IDS.modpacks);
      if (pack.classId !== CLASS_IDS.modpacks) throw new Error(`${pack.name} is a ${CLASS_NAMES[pack.classId ?? 0] ?? "non-modpack"} project, not a modpack`);
      if (a.source === "index" && a.fileId === undefined) return modpackFromIndex(pack);
      try {
        return await modpackFromManifest(pack, a.fileId);
      } catch (err) {
        if (a.source === "manifest" || a.fileId !== undefined) throw err;
        const res = await modpackFromIndex(pack);
        return { ...res, manifestError: err instanceof Error ? err.message : String(err) };
      }
    }),
  );

  async function mpiModId(mod: CfMod): Promise<MpiProject> {
    const m = await mpi.lookupCurseForge(mod.id, "mod");
    if (!m) throw new Error(`${mod.name} is not tracked by Modpack Index`);
    return m;
  }

  server.registerTool(
    "find_modpacks_with_mod",
    {
      title: "Find modpacks that include a mod",
      description: "List CurseForge modpacks that include a given mod (via Modpack Index), with the total count. Shows how widely a mod is used.",
      inputSchema: {
        mod: identifier,
        page: z.number().int().min(1).default(1),
        limit: z.number().int().min(1).max(100).default(25),
        sortByDownloads: z.boolean().default(true).describe("Sort the returned page by download count"),
      },
      annotations: readOnly,
    },
    wrap(async (a) => {
      const mod = await resolveProject(cf, a.mod, CLASS_IDS.mods);
      const m = await mpiModId(mod);
      const page = await mpi.getModpacksForMod(m.id, a.page, a.limit);
      let packs = page.data.map((p) => ({ id: p.curse_info?.curse_id, name: p.name, downloads: p.download_count, latestRelease: p.latest_release_date?.slice(0, 10), url: p.url }));
      if (a.sortByDownloads) packs = packs.sort((x, y) => (y.downloads ?? 0) - (x.downloads ?? 0));
      return { mod: { id: mod.id, name: mod.name }, totalModpacks: page.meta?.total, page: page.meta?.current_page, lastPage: page.meta?.last_page, modpacks: packs };
    }),
  );

  server.registerTool(
    "find_companion_mods",
    {
      title: "Find mods commonly paired with a mod",
      description:
        "Sample modpacks that include a mod and report which other mods show up alongside it most often, with a lift score (how much more often than in packs generally). Good for finding add-ons, integrations and natural companions. Makes many Modpack Index requests; can take 20-60 seconds.",
      inputSchema: {
        mod: identifier,
        sample: z.number().int().min(5).max(80).default(25).describe("How many of the most-downloaded packs containing the mod to read"),
        top: z.number().int().min(5).max(80).default(30).describe("How many companions to return"),
        minShare: z.number().min(0).max(1).default(0.1).describe("Ignore mods in fewer than this share of sampled packs"),
        sortBy: z.enum(["lift", "count"]).default("lift"),
        pool: z
          .enum(["recent", "spread"])
          .default("recent")
          .describe("recent: sample from recently indexed packs (reflects current versions); spread: sample across the pack's whole history"),
      },
      annotations: readOnly,
    },
    wrap(async (a) => {
      const mod = await resolveProject(cf, a.mod, CLASS_IDS.mods);
      const m = await mpiModId(mod);
      const [first, totalPacks] = await Promise.all([mpi.getModpacksForMod(m.id, 1, 100), mpi.totalModpacks()]);
      const lastPage = first.meta?.last_page ?? 1;
      const fractions = a.pool === "recent" ? [1, 0.95, 0.9, 0.8, 0.7, 0.55] : [1, 0.85, 0.65, 0.45, 0.25, 0.05];
      const pages = lastPage <= 6 ? Array.from({ length: lastPage }, (_, i) => i + 1) : [...new Set(fractions.map((f) => Math.max(1, Math.round(lastPage * f))))];
      const results = await Promise.all(pages.map((p) => (p === 1 ? first : mpi.getModpacksForMod(m.id, p, 100))));
      const packs = new Map<number, MpiProject>();
      for (const r of results) for (const p of r.data) packs.set(p.id, p);
      const sampled = [...packs.values()].sort((x, y) => (y.download_count ?? 0) - (x.download_count ?? 0)).slice(0, a.sample);
      if (!sampled.length) return { mod: { id: mod.id, name: mod.name }, totalModpacks: 0, companions: [] };

      const lists = await Promise.all(sampled.map((p) => mpi.getModpackMods(p.id).catch(() => [] as MpiProject[])));
      const counts = new Map<number, { m: MpiProject; c: number }>();
      for (const list of lists)
        for (const x of list) {
          if (x.id === m.id) continue;
          const e = counts.get(x.id) ?? { m: x, c: 0 };
          e.c++;
          counts.set(x.id, e);
        }
      const k = sampled.length;
      const minCount = Math.max(2, Math.ceil(a.minShare * k));
      const pool = [...counts.values()].filter((e) => e.c >= minCount).sort((x, y) => y.c - x.c).slice(0, Math.min(120, a.top * 3));
      const rows = await Promise.all(
        pool.map(async (e) => {
          const packTotal = await mpi.modpackCountForMod(e.m.id).catch(() => null);
          const share = e.c / k;
          const base = packTotal != null && totalPacks ? packTotal / totalPacks : null;
          return {
            id: e.m.curse_info?.curse_id,
            name: e.m.name,
            summary: e.m.summary,
            inSampledPacks: `${e.c}/${k}`,
            share: Math.round(share * 100) / 100,
            lift: base ? Math.round((share / base) * 10) / 10 : null,
            packsOverall: packTotal,
          };
        }),
      );
      rows.sort((x, y) => (a.sortBy === "lift" ? (y.lift ?? 0) - (x.lift ?? 0) : 0) || y.share - x.share);
      return {
        mod: { id: mod.id, name: mod.name },
        totalModpacksWithMod: first.meta?.total,
        totalModpacksIndexed: totalPacks,
        sampledPacks: sampled.map((p) => p.name),
        note: "lift = share of sampled packs ÷ share of all indexed packs. High lift + decent share = strong companion; lift near 1 = generically popular.",
        companions: rows.slice(0, a.top),
      };
    }),
  );
}

