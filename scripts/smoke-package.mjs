// Packs the package, checks the tarball's contents, installs it into a clean directory outside the
// repo and starts the installed `cfmcp` binary over stdio, checking that it lists its tools.
// Needs no network beyond the npm registry (for the package's dependencies).
//
// Usage: node scripts/smoke-package.mjs [keep-dir]
// With keep-dir, the tested tarball is copied there (so CI publishes exactly what was tested).
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const keepDir = process.argv[2];
const pkgName = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")).name;
const EXPECTED_TOOLS = 16;

const work = mkdtempSync(path.join(tmpdir(), "cfmcp-smoke-"));
const fail = (msg) => {
  console.error(`smoke-package: ${msg}`);
  process.exit(1);
};

try {
  // `npm pack` runs prepack (the build).
  const packDir = path.join(work, "pack");
  mkdirSync(packDir);
  const [{ filename, files }] = JSON.parse(execFileSync("npm", ["pack", "--json", "--pack-destination", packDir], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }));
  const tarball = path.join(packDir, path.basename(filename));
  console.log(`Packed ${path.basename(tarball)} (${files.length} files)`);

  const paths = files.map((f) => f.path);
  const unexpected = paths.filter((p) => !/^(package\.json|README\.md|LICENSE|CHANGELOG\.md|dist\/[^/]+\.js)$/.test(p));
  if (unexpected.length) fail(`unexpected files in the tarball:\n${unexpected.join("\n")}`);
  for (const required of ["package.json", "README.md", "LICENSE", "dist/index.js"]) {
    if (!paths.includes(required)) fail(`tarball is missing ${required}`);
  }

  // Install into a clean project and drive the binary with the SDK client installed alongside it.
  const app = path.join(work, "app");
  mkdirSync(app);
  writeFileSync(path.join(app, "package.json"), JSON.stringify({ name: "cfmcp-smoke", private: true, type: "module" }));
  execFileSync("npm", ["install", "--no-audit", "--no-fund", "--loglevel=error", tarball], { cwd: app, stdio: "inherit" });

  const check = `
    import { Client } from "@modelcontextprotocol/sdk/client/index.js";
    import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
    const bin = process.platform === "win32" ? "node_modules/.bin/cfmcp.cmd" : "node_modules/.bin/cfmcp";
    const client = new Client({ name: "smoke", version: "0" });
    await client.connect(new StdioClientTransport({ command: bin, stderr: "ignore" }));
    const info = client.getServerVersion();
    const { tools } = await client.listTools();
    console.log(JSON.stringify({ server: info, tools: tools.map((t) => t.name) }));
    await client.close();
  `;
  writeFileSync(path.join(app, "check.mjs"), check);
  const out = JSON.parse(execFileSync(process.execPath, ["check.mjs"], { cwd: app, encoding: "utf8", timeout: 60_000 }));
  const version = JSON.parse(execFileSync(process.execPath, ["-p", `JSON.stringify(require(${JSON.stringify(`./node_modules/${pkgName}/package.json`)}).version)`], { cwd: app, encoding: "utf8" }));
  if (out.server?.name !== "cfmcp") fail(`server reported name ${out.server?.name}`);
  if (out.server?.version !== version) fail(`server reported version ${out.server?.version}, package is ${version}`);
  if (out.tools.length !== EXPECTED_TOOLS) fail(`expected ${EXPECTED_TOOLS} tools, got ${out.tools.length}: ${out.tools.join(", ")}`);
  console.log(`Installed binary started: ${pkgName}@${version}, ${out.tools.length} tools`);

  if (keepDir) {
    mkdirSync(keepDir, { recursive: true });
    copyFileSync(tarball, path.join(keepDir, path.basename(tarball)));
    console.log(`Kept ${path.join(keepDir, path.basename(tarball))}`);
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}

