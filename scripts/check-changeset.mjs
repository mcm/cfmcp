// Fails a pull request that changes what ships in the package without adding a changeset that
// names cfmcp, or an empty changeset (`npm run changeset -- --empty`, the deliberate "no release
// note" opt-out). Shipped inputs: src/, tsconfig.json, and package.json (dependencies, bin, files).
//
// Usage: node scripts/check-changeset.mjs <base-ref>   (e.g. origin/main)
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { changesetReleases } from "./release.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pkgName = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")).name;
const SHIPPED = [/^src\//, /^tsconfig\.json$/, /^package\.json$/];

const git = (args) =>
  execFileSync("git", args, { cwd: root, encoding: "utf8" })
    .split("\n")
    .filter(Boolean);

const base = process.argv[2];
if (!base) {
  console.error("Usage: check-changeset.mjs <base-ref>");
  process.exit(2);
}

// Diff the working tree against the merge base: only what this branch changes, committed or not.
const [mergeBase] = git(["merge-base", base, "HEAD"]);
const changed = [...new Set([...git(["diff", "--name-only", "--no-renames", mergeBase ?? base]), ...git(["ls-files", "--others", "--exclude-standard"])])];

const touched = changed.filter((f) => SHIPPED.some((re) => re.test(f)));
if (!touched.length) {
  console.log("check-changeset: no changes to the shipped package.");
  process.exit(0);
}

const changesets = changed
  .filter((f) => /^\.changeset\/[^/]+\.md$/.test(f) && f !== ".changeset/README.md")
  .filter((f) => existsSync(path.join(root, f)))
  .map((f) => ({ path: f, releases: changesetReleases(readFileSync(path.join(root, f), "utf8")) }));

for (const c of changesets) {
  if (c.releases === undefined) continue;
  if (c.releases.length === 0) {
    console.log(`check-changeset: ${c.path} is an empty changeset: no release note.`);
    process.exit(0);
  }
  if (c.releases.includes(pkgName)) {
    console.log(`check-changeset: ${c.path} adds a changeset for ${pkgName}.`);
    process.exit(0);
  }
}

const message = [
  `This pull request changes ${touched.join(", ")} but adds no changeset for ${pkgName}.`,
  "Run `npm run changeset` and describe the change, or `npm run changeset -- --empty` if it needs no release note.",
  "See README.md › Releasing.",
].join("\n");
console.error(process.env.GITHUB_ACTIONS ? `::error title=Missing changeset::${message.replaceAll("\n", "%0A")}` : message);
process.exit(1);
