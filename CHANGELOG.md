# @iamthemcmaster/cfmcp

## 0.1.0

### Minor Changes

- [`e78373a`](https://github.com/mcm/cfmcp/commit/e78373a16ca4ebe043569c446b8f657ec713bb55) Thanks [@mcm](https://github.com/mcm)! - First release: an MCP server (stdio) for the CurseForge API, focused on building Minecraft modpacks. It searches projects, gets them by id, slug or URL, lists files, finds the right file for a Minecraft version and loader, resolves dependency trees, checks whole mod lists, builds CurseForge `manifest.json` files and identifies local jars by fingerprint. With Modpack Index it lists a modpack's mods, the packs that use a mod and the mods often paired with it. It uses `api.curseforge.com` when `CF_API_TOKEN` is set and the keyless `api.curse.tools` otherwise.
