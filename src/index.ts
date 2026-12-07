#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { readFileSync } from "node:fs";
import { CurseForgeClient } from "./curseforge.js";
import { ModpackIndexClient } from "./modpackindex.js";
import { registerTools } from "./tools.js";

const INSTRUCTIONS = `CurseForge tools for finding Minecraft content and building modpacks.

Typical modpack workflow:
1. Settle on a Minecraft version and loader (list_minecraft_versions, list_mod_loaders). Popular modded targets include 1.20.1 (Forge) and 1.21.1 (NeoForge / Fabric).
2. Find mods with search_projects (filter by gameVersion + loader; use list_categories for themes). get_project shows which versions/loaders a mod supports.
3. Use find_companion_mods / get_modpack_contents on popular packs for ideas, add-ons and integrations.
4. Run check_mod_list on the whole list after each change: it finds incompatible mods, missing required dependencies, declared conflicts and optional add-ons.
5. build_modpack_manifest produces a CurseForge manifest.json with exact file ids.

Projects can be referenced by numeric id, slug or curseforge.com URL everywhere.`;

const cf = new CurseForgeClient();
const mpi = new ModpackIndexClient();

const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };

const server = new McpServer({ name: "cfmcp", version }, { instructions: INSTRUCTIONS });
registerTools(server, cf, mpi);

await server.connect(new StdioServerTransport());
console.error(
  `cfmcp ${version} running on stdio — CurseForge API: ${cf.baseUrl} (${cf.authenticated ? "authenticated with CF_API_TOKEN" : "no CF_API_TOKEN, using unauthenticated proxy"})`,
);
