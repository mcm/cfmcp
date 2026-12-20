# cfmcp

An MCP server (stdio) for the CurseForge API, built for agents that search for Minecraft mods and build modpacks.

- **CurseForge API**: if `CF_API_TOKEN` is set, it calls `https://api.curseforge.com` with that key. If not, it uses `https://api.curse.tools`, an API-compatible proxy that needs no key.
- **[Modpack Index](https://www.modpackindex.com)**: tracks which mods are in which CurseForge modpacks. It powers the "which packs use this mod" and "companion mods" tools.

## Setup

Requires Node.js 20 or later. Register the server with an MCP client. For Claude Code:

```sh
claude mcp add curseforge -- npx -y @iamthemcmaster/cfmcp
# with an official key:
claude mcp add curseforge -e CF_API_TOKEN=your-key -- npx -y @iamthemcmaster/cfmcp
```

Or in a JSON config (Claude Desktop, `.mcp.json`, etc.):

```json
{
  "mcpServers": {
    "curseforge": {
      "command": "npx",
      "args": ["-y", "@iamthemcmaster/cfmcp"],
      "env": { "CF_API_TOKEN": "optional" }
    }
  }
}
```

To run from a checkout instead, `npm install && npm run build`, then use `node /absolute/path/to/cfmcp/dist/index.js` as the command.

### Environment variables

| Variable | Purpose |
| --- | --- |
| `CF_API_TOKEN` | Official CurseForge API key. If set, requests go straight to `api.curseforge.com`. |
| `CF_API_BASE_URL` | Override the CurseForge base URL. |
| `MODPACK_INDEX_BASE_URL` | Override the Modpack Index base URL (default `https://www.modpackindex.com/api/v1`). |
| `CFMCP_MAX_MODPACK_BYTES` | Size cap for full modpack downloads, used only when the CDN ignores HTTP Range requests (default 250 MB). |

## Tools

Every `project`/`mod`/`modpack` argument accepts a numeric id (`238222`), a slug (`jei`) or a curseforge.com URL.

| Tool | What it does |
| --- | --- |
| `search_projects` | Search mods, modpacks, resource packs, shaders, data packs, etc. Filters: version, loader(s), categories, author. Sorts: popularity, downloads, updated, … |
| `get_project` | Full details: authors, categories, links, status, distribution permission, versions supported per loader, recent files, and optionally the description as text. |
| `get_projects` | Look up many projects in one call. |
| `list_project_files` | A project's files, filtered by version, loader and release type. |
| `get_file` | One file: versions, loaders, client/server environment, hashes, download URL, server pack, named dependencies, and optionally the changelog. |
| `find_compatible_file` | The best file for a Minecraft version and loader. Prefers releases. Knows that Quilt loads Fabric mods and NeoForge 1.20.1 loads Forge mods. |
| `get_dependencies` | Full recursive dependency tree for a version and loader (or for one file), plus optional dependencies, incompatibilities and embedded libraries. |
| `check_mod_list` | Checks a whole pack: finds mods with no compatible file, required dependencies missing from the list (and the file to add), declared conflicts, optional add-ons, duplicates, client-only/abandoned/no-distribution warnings. |
| `build_modpack_manifest` | Resolves a list (adding missing dependencies) into a CurseForge `manifest.json`. Can also write it to disk. |
| `list_categories` | Category ids for a project type, to use with search. |
| `list_minecraft_versions` | Minecraft versions, newest first. |
| `list_mod_loaders` | Forge/NeoForge/Fabric/Quilt versions for a Minecraft version, marking recommended and latest, with manifest ids. |
| `identify_mod_files` | Identifies local jars (or a whole `mods/` folder) by CurseForge fingerprint. Can also check each for a newer compatible file. |
| `get_modpack_contents` | The mods in a modpack. Reads the exact `manifest.json` from the pack file using HTTP Range requests, so it doesn't download the whole zip. Falls back to Modpack Index. |
| `find_modpacks_with_mod` | Modpacks that include a mod, with a total count (Modpack Index). |
| `find_companion_mods` | Samples packs that contain a mod and ranks the mods that appear alongside it by share and lift (how much more often than in packs overall). |

## Development

```sh
npm run build          # compile TypeScript to dist/
npm run typecheck
npm run smoke          # spawn the server over stdio and call every tool against the live APIs
npm run smoke -- check_mod_list get_dependencies   # only some tools
SMOKE_MODS_DIR=~/path/to/mods npm run smoke identify_mod_files
npm run smoke:package  # pack, install the tarball in a clean directory, start the installed binary
```

Source layout:

- `src/index.ts`: entry point (stdio transport, server instructions)
- `src/tools.ts`: tool definitions
- `src/resolve.ts`: identifier parsing, file selection, dependency resolution
- `src/curseforge.ts` / `src/modpackindex.ts`: API clients (retries, caching, concurrency limits)
- `src/format.ts`: compact output shapes, HTML to text
- `src/fingerprint.ts`: CurseForge MurmurHash2 file fingerprint
- `src/zip.ts`: minimal zip reader (memory or HTTP Range)

## Releasing

Releases use [changesets](https://changesets.dev) for versions and CHANGELOG.md. They go out
through [npm staged publishing](https://docs.npmjs.com/staged-publishing/): CI stages each version,
and it reaches the registry only after a maintainer approves it with 2FA. Nobody edits `version`
or pushes `v*` tags by hand.

### Add a changeset to your pull request

A pull request that changes what ships (`src/`, `tsconfig.json`, `package.json`) must add a
changeset: a small Markdown file in `.changeset/` that names the semver bump and holds the release
note. Run this, pick the bump, write the note and commit the file:

```sh
npm run changeset
```

If the change needs no release note (an internal refactor, a dependency bump with no effect), add
an empty changeset instead. CI (`scripts/check-changeset.mjs`) accepts either and fails the pull
request otherwise:

```sh
npm run changeset -- --empty
```

### How a release happens

1. While changesets are pending on `main`, `.github/workflows/publish.yml` opens or updates a
   **Version Packages** pull request. It bumps `version` and writes CHANGELOG.md.
2. Merging that pull request is the release action. The workflow typechecks, builds, packs and
   smoke-tests the package. It then runs `npm stage publish` on the tested tarball, tags the
   commit `v<version>` and creates a GitHub Release with the changelog entry.
3. A maintainer approves the stage with 2FA, either with `npm stage approve <stage-id>` (npm
   11.15.0 or later; `npm stage list @iamthemcmaster/cfmcp` shows the ID) or from the **Staged
   Packages** tab on npmjs.com. Until then the version can't be installed. To discard it, run
   `npm stage reject <stage-id>`.

If staging fails, re-run the workflow from the Actions tab (`workflow_dispatch`). It skips any
version that already has a `v<version>` tag or is already on npm.

### One-time setup

1. **First release (`NPM_TOKEN`).** A trusted publisher can only be registered for a package that
   already exists on npm, so the first release authenticates with a token. Create a granular
   access token that can create packages; it doesn't need 2FA bypass, because staging never asks
   for 2FA. Add it as the `NPM_TOKEN` repository secret, then merge the first Version Packages
   pull request. npm creates the package with a public `0.0.0-stage` placeholder and stages the
   real version.
2. **Trusted publishing.** On npmjs.com, open the package settings and add a GitHub Actions
   trusted publisher: owner `mcm`, repository `cfmcp`, workflow `publish.yml`. Allow
   `npm stage publish` only (not `npm publish`), so every release still needs a human approval.
   Then delete the `NPM_TOKEN` secret: the workflow uses OIDC when the secret is absent. Under
   publishing access, select "Require two-factor authentication and disallow tokens".
3. **`CHANGESETS_GITHUB_TOKEN` (recommended).** Add a fine-grained token or GitHub App token with
   Contents and Pull requests read/write. GitHub runs no workflows on a pull request opened with
   the default `GITHUB_TOKEN`, so without this secret CI won't run on the Version Packages pull
   request.
