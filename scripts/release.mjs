// Release helpers for .github/workflows/publish.yml.
//
// Usage:
//   node scripts/release.mjs status
//     Says whether package.json's version should be staged now, and writes `version`, `tag` and
//     `publish` (true|false) to $GITHUB_OUTPUT when it is set. It should when no changeset that
//     releases a package is pending (those belong in the Version Packages pull request first),
//     the version isn't on npm, and its v<version> tag doesn't exist yet. The tag is the record
//     of a staged release: a staged version isn't visible to `npm view`, and `npm stage list`
//     can't run with the job's OIDC token, so the tag is what stops a second staging attempt.
//   node scripts/release.mjs notes <version> <out-file>
//     Writes that version's section of CHANGELOG.md to out-file. Fails when there is none.
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));

export const tagFor = (version) => `v${version}`;

/** The package names a changeset's front matter releases ([] for an empty one), or undefined. */
export function changesetReleases(content) {
  const match = /^---[ \t]*\r?\n([\s\S]*?)^---[ \t]*$/m.exec(content);
  if (!match || match.index !== 0) return undefined;
  const names = [];
  for (const line of match[1].split(/\r?\n/)) {
    const release = /^\s*(["']?)(.+?)\1\s*:\s*\S+\s*$/.exec(line);
    if (release) names.push(release[2]);
  }
  return names;
}

/** Pending `.changeset/*.md` files that release something (empty changesets don't count). */
export function pendingReleaseChangesets(dir = path.join(root, ".changeset")) {
  return readdirSync(dir)
    .filter((name) => name.endsWith(".md") && name !== "README.md")
    .filter((name) => (changesetReleases(readFileSync(path.join(dir, name), "utf8")) ?? []).length > 0)
    .map((name) => `.changeset/${name}`);
}

/** One version's section of a changesets CHANGELOG.md, without its heading. */
export function changelogSection(changelog, version) {
  const lines = changelog.split(/\r?\n/);
  const start = lines.findIndex((line) => line.trim() === `## ${version}`);
  if (start === -1) return undefined;
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => /^##\s/.test(line));
  return (end === -1 ? rest : rest.slice(0, end)).join("\n").trim();
}

/** Whether npm has the version. E404 (unknown package) means no; other failures throw. */
function isOnNpm(name, version) {
  const r = spawnSync("npm", ["view", `${name}@${version}`, "version", "--json"], { encoding: "utf8" });
  if (r.error) throw r.error;
  if (r.status !== 0) {
    if (/\bE404\b/.test(r.stderr)) return false;
    throw new Error(`npm view failed (exit ${r.status}):\n${r.stderr.trim()}`);
  }
  const out = r.stdout.trim();
  if (!out) return false;
  const v = JSON.parse(out);
  return Array.isArray(v) ? v.includes(version) : v === version;
}

/** Whether the tag exists locally or on origin. */
function tagExists(tag) {
  const local = spawnSync("git", ["rev-parse", "--verify", "--quiet", `refs/tags/${tag}`], { cwd: root });
  if (local.status === 0) return true;
  const remote = execFileSync("git", ["ls-remote", "--tags", "origin", `refs/tags/${tag}`], { cwd: root, encoding: "utf8" });
  return remote.trim() !== "";
}

function writeOutputs(outputs) {
  const file = process.env.GITHUB_OUTPUT;
  if (!file) return;
  appendFileSync(file, Object.entries(outputs).map(([k, v]) => `${k}=${v}\n`).join(""));
}

function status() {
  const { name, version } = pkg;
  const tag = tagFor(version);
  let publish = false;
  let message;
  const pending = pendingReleaseChangesets();
  if (pending.length) message = `Changesets are pending (${pending.join(", ")}): the Version Packages pull request releases them.`;
  else if (version === "0.0.0") message = `${name} is still at 0.0.0: nothing to release.`;
  else if (tagExists(tag)) message = `${tag} already exists: ${name}@${version} was staged before (approve it on npm if it's still pending).`;
  else if (isOnNpm(name, version)) message = `${name}@${version} is already on npm: nothing to release.`;
  else {
    publish = true;
    message = `${name}@${version} isn't released yet: staging it as ${tag}.`;
  }
  console.log(message);
  writeOutputs({ version, tag, publish });
}

function notes(version, outFile) {
  if (!version || !outFile) {
    console.error("Usage: release.mjs notes <version> <out-file>");
    process.exit(2);
  }
  const section = changelogSection(readFileSync(path.join(root, "CHANGELOG.md"), "utf8"), version);
  if (section === undefined) {
    console.error(`::error::CHANGELOG.md has no section for ${version}`);
    process.exit(1);
  }
  writeFileSync(outFile, `${section}\n`);
  console.log(`Wrote the ${version} release notes to ${outFile}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command, ...args] = process.argv.slice(2);
  if (command === "status") status();
  else if (command === "notes") notes(args[0], args[1]);
  else {
    console.error("Usage: release.mjs status | notes <version> <out-file>");
    process.exit(2);
  }
}
