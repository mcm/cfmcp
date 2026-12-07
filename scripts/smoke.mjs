// Spawns the built server over stdio and exercises each tool. Usage: npm run smoke [toolName...]
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const only = new Set(process.argv.slice(2));
const transport = new StdioClientTransport({ command: process.execPath, args: ["dist/index.js"], env: { ...process.env }, stderr: "inherit" });
const client = new Client({ name: "smoke", version: "0" });
await client.connect(transport);

const { tools } = await client.listTools();
console.log(`tools (${tools.length}):`, tools.map((t) => t.name).join(", "));

const calls = [
  ["search_projects", { query: "create", gameVersion: "1.20.1", loader: "forge", pageSize: 3 }],
  ["get_project", { project: "jei", includeDescription: true, descriptionMaxChars: 300 }],
  ["get_project", { project: "https://www.curseforge.com/minecraft/modpacks/all-the-mods-10" }],
  ["get_projects", { projects: ["jei", 306612, "does-not-exist-xyz"] }],
  ["list_project_files", { project: "create", gameVersion: "1.20.1", pageSize: 3 }],
  ["get_file", { project: 238222, fileId: 10060882, includeChangelog: true, changelogMaxChars: 300 }],
  ["find_compatible_file", { project: "sodium", gameVersion: "1.21.1", loader: "quilt" }],
  ["get_dependencies", { project: "create-steam-n-rails", gameVersion: "1.20.1", loader: "forge" }],
  ["check_mod_list", { gameVersion: "1.20.1", loader: "forge", mods: ["create", "farmers-delight", "jei", "sodium", "rubidium", "embeddium", "jade", "jei"] }],
  ["build_modpack_manifest", { name: "Test", gameVersion: "1.20.1", loader: "forge", mods: ["create", "jei", "create-steam-n-rails"] }],
  ["list_categories", { type: "mods" }],
  ["list_minecraft_versions", { limit: 10 }],
  ["list_mod_loaders", { gameVersion: "1.21.1", loader: "neoforge", limit: 3 }],
  ["get_modpack_contents", { modpack: "all-the-mods-10" }],
  ["get_modpack_contents", { modpack: "all-the-mods-10", source: "index" }],
  ["find_modpacks_with_mod", { mod: "create", limit: 3 }],
  ["find_companion_mods", { mod: "create", sample: 15, top: 8 }],
  ["list_mod_loaders", { gameVersion: "1.21.1", limit: 2 }],
  ...(process.env.SMOKE_MODS_DIR
    ? [["identify_mod_files", { paths: [process.env.SMOKE_MODS_DIR], checkUpdates: { gameVersion: "1.20.1", loader: "forge" } }]]
    : []),
];

for (const [name, args] of calls) {
  if (only.size && !only.has(name)) continue;
  const t0 = Date.now();
  const res = await client.callTool({ name, arguments: args });
  const text = res.content?.[0]?.text ?? "";
  console.log(`\n=== ${name} ${JSON.stringify(args)} (${Date.now() - t0} ms)${res.isError ? " ERROR" : ""}\n${text.slice(0, 1500)}${text.length > 1500 ? ` …[${text.length} chars]` : ""}`);
}
await client.close();
