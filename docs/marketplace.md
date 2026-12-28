# Marketplace plugin system

The marketplace system lets you discover, install, and manage plugins from Git, local, or direct-catalog sources. It is compatible with the Claude Code plugin registry format.

## Quick start

```
/marketplace add anthropics/claude-plugins-official
/marketplace install wordpress.com@claude-plugins-official
```

In the TUI, `/marketplace` with no arguments opens the interactive plugin browser. In ACP/RPC command handling, `/marketplace` lists configured marketplaces; use `/marketplace discover` to browse.

## Concepts

A **marketplace** is a Git repository (or local directory) containing a catalog file at `.omp-plugin/marketplace.json` (preferred) or `.claude-plugin/marketplace.json` (Claude Code-compatible fallback). The catalog lists available plugins with their sources, descriptions, and metadata.

A **plugin** is a directory containing Claude/OMP plugin content such as skills, commands, agents, rules, hooks, tools, MCP servers, LSP servers, or DAP adapters. Root `plugin.json` packages declaring the Agent Plugins 1.0.0 schema use the portable `agent-plugins` discovery provider for skills and `mcp.json`; hybrid packages can still expose OMP-specific content. Marketplace installs also load extension modules declared by `package.json` `omp.extensions`: installation symlinks the cached plugin into the scope's `node_modules` tree and records it in `omp-plugins.lock.json`, the same runtime surfaces used by npm-installed and `omp plugin link`ed plugins. Plugins are identified by `name@marketplace` (e.g. `code-review@claude-plugins-official`).

**Scopes**: marketplace plugins can be installed at two scopes:

- **user** (default) -- available in all projects, stored in the user plugins data root's `installed_plugins.json` (`~/.omp/plugins/installed_plugins.json` by default)
- **project** -- available only in the active project, stored in `.omp/plugins/installed_plugins.json` under the nearest ancestor with `.omp/`, or the nearest Git root if no `.omp/` exists. An explicit project install can create this tree in cwd when neither anchor exists; the home directory is not treated as a project.

Enabled project-scoped installs shadow enabled user-scoped installs of the same plugin. A disabled project install does not shadow the user install.

On Linux and macOS, `omp config init-xdg` initializes the XDG data, state, and cache roots; it does not move existing data. With `XDG_DATA_HOME` set and its `omp/` directory initialized, user marketplace/plugin state resolves under `$XDG_DATA_HOME/omp` (including `marketplaces.json` and `plugins/`). Named profiles use their own roots; XDG routing requires the corresponding `omp/profiles/<name>/` directory. The `~/.omp` paths below are the default-profile, non-XDG defaults.

On first XDG registry resolution, an existing config-root `marketplaces.json` is copied best-effort if the XDG target is absent; the old file remains. Plugin installation trees are not copied by this helper.

## Commands

### Interactive mode

| Command                                  | Effect                                    |
| ---------------------------------------- | ----------------------------------------- |
| `/marketplace` or `/marketplace install` | Open interactive plugin browser (install) |

### Marketplace management

| Command                      | Effect                                       |
| ---------------------------- | -------------------------------------------- |
| `/marketplace add <source>`  | Add a marketplace source                     |
| `/marketplace remove <name>` | Remove a marketplace                         |
| `/marketplace update [name]` | Re-fetch catalog(s); omit name to update all |
| `/marketplace list`          | List configured marketplaces                 |

### Plugin operations

| Command                                                                   | Effect                                             |
| ------------------------------------------------------------------------- | -------------------------------------------------- |
| `/marketplace discover [marketplace]`                                     | Browse available plugins                           |
| `/marketplace install [--force] [--scope user\|project] name@marketplace` | Install a plugin                                   |
| `/marketplace uninstall [--scope user\|project] name@marketplace`         | Uninstall a plugin; no args opens the TUI selector |
| `/marketplace installed`                                                  | List installed marketplace plugins                 |
| `/marketplace upgrade [--scope user\|project] [name@marketplace]`         | Upgrade one or all plugins                         |
| `/plugins list`                                                           | List npm/link and marketplace plugins              |
| `/plugins enable [--scope user\|project] <plugin>`                        | Enable an npm/link or marketplace plugin           |
| `/plugins disable [--scope user\|project] <plugin>`                       | Disable an npm/link or marketplace plugin          |

### CLI equivalents

The same operations are available from the command line:

```
omp plugin marketplace add <source>
omp plugin marketplace remove <name>
omp plugin marketplace update [name]
omp plugin marketplace list
omp plugin discover [marketplace]
omp plugin install [--dry-run] [--force] [--scope user|project] name@marketplace
omp plugin uninstall [--dry-run] [--scope user|project] name@marketplace
omp plugin upgrade [--dry-run] [--scope user|project] [name@marketplace]
omp plugin enable [--scope user|project] name@marketplace
omp plugin disable [--scope user|project] name@marketplace
omp plugin list

```

TUI `/plugins enable` and `/plugins disable` refresh the active session's skills, slash commands, task agents, and MCP servers immediately. `--scope` selects a marketplace install when needed. npm/link toggles are global.

After other TUI marketplace changes, run `/reload keep` to refresh discovery and restart extensions without breaking the warm prompt cache. The model sees the new system prompt and tool list at the next cache refresh or when you run `/reload`.

`/reload` does the same and gives the model the result with the next request. Both also reload standalone custom tools. During a reply they wait until the agent yields, and an extension or tool that fails to load keeps running its previous version. On the Anthropic API, models that accept tool changes mid-conversation receive changed tools at once and without a prompt cache break, with `keep` too; for GPT-5.4 and later on the OpenAI API, Stencil Cloud and OpenCode Go this holds for new tools and for tools that were added mid-conversation. Elsewhere, and for a changed system prompt, `/reload` costs one cache break and `/reload keep` waits.

ACP and RPC marketplace commands refresh skills and slash commands automatically. ACP also refreshes task-agent discovery. In both modes, `/reload` restarts extensions without reconnecting MCP servers.

CLI `--dry-run` install validates the cached catalog, scope, existing install, and locally checkable source constraints without fetching plugin repositories or writing plugin state. Uninstall previews retain installed-scope ambiguity checks without removing anything. `upgrade --dry-run` with no id lists each outdated plugin and scope as `from -> to` against the cached catalogs, the pairs a real `upgrade` reinstalls; `omp update --plugins --check` prints the same list. `upgrade name@marketplace --dry-run` lists every scope the real command reinstalls, as an upgrade, reinstall (same version) or downgrade, because naming a plugin always forces a reinstall of the catalog's current version. Neither installs anything. `upgrade` of an npm/git plugin, `marketplace add`, `remove` and `update`, `enable` and `disable` reject `--dry-run` with an error and change nothing. TUI/ACP/RPC slash commands do not accept `--dry-run`.

## Marketplace sources

When you run `/marketplace add <source>`, the system classifies the source:

| Source format                   | Type                                               | Example                                |
| ------------------------------- | -------------------------------------------------- | -------------------------------------- |
| `owner/repo`                    | GitHub shorthand                                   | `anthropics/claude-plugins-official`   |
| `https://...*.json`             | Direct catalog URL                                 | `https://example.com/marketplace.json` |
| `https://...` / `http://...`    | Git repository unless the URL path ends in `.json` | `https://github.com/org/repo`          |
| `git@...` / `ssh://...`         | Git repository                                     | `git@github.com:org/repo.git`          |
| `./path` or `~/path` or `/path` | Local directory                                    | `./my-marketplace`                     |

Git and local sources must contain a catalog at `.omp-plugin/marketplace.json` (preferred) or `.claude-plugin/marketplace.json` (Claude Code-compatible fallback). Direct catalog URLs cache only the JSON catalog; plugins in URL-sourced catalogs cannot use relative string sources like `"./plugins/foo"`.

## Catalog format (marketplace.json)

A marketplace catalog lives at `.omp-plugin/marketplace.json` in the repository root. When omp is the only intended consumer, prefer this path. To remain Claude Code-compatible (omp loads the same shape from either path), publish at `.claude-plugin/marketplace.json` instead — omp uses it as a fallback when `.omp-plugin/marketplace.json` is absent. A repository may ship both: omp reads the `.omp-plugin/` copy, Claude Code reads the `.claude-plugin/` copy. Same catalog format either way:

```json
{
	"$schema": "https://anthropic.com/claude-code/marketplace.schema.json",
	"name": "my-marketplace",
	"owner": {
		"name": "Your Name",
		"email": "you@example.com"
	},
	"metadata": {
		"description": "A collection of plugins",
		"version": "1.0.0",
		"pluginRoot": "./plugins"
	},
	"plugins": [
		{
			"name": "my-plugin",
			"description": "What this plugin does",
			"source": "./plugins/my-plugin",
			"category": "development",
			"homepage": "https://github.com/you/my-plugin"
		}
	]
}
```

### Required fields

| Field        | Description                                                                                                          |
| ------------ | -------------------------------------------------------------------------------------------------------------------- |
| `name`       | Marketplace name. ASCII letters, digits, hyphens, and dots. Must start and end with a letter or digit. Max 64 chars. |
| `owner.name` | Marketplace owner name                                                                                               |
| `plugins`    | Array of plugin entries                                                                                              |

Top-level `metadata.description`, `metadata.version`, and `metadata.pluginRoot` are optional. `metadata.pluginRoot` names the directory that bare-name plugin sources (`"my-plugin"`) resolve under; a source that starts with `./` resolves from the marketplace root. Catalogs written for omp's earlier rule, where `pluginRoot` was prefixed to `./` sources, keep installing: a `./` source absent or not a directory at the root is tried under `pluginRoot`. Other filesystem errors stop validation.

Install version resolution tries catalog `version`, `.claude-plugin/plugin.json`, root `plugin.json`, then `package.json`; it then falls back to the source definition's first seven SHA characters or `0.0.0`. Versions used in cache paths must be 1–128 ASCII letters/digits or `._+-` and cannot contain `..`.

### Plugin entry fields

| Field         | Required | Description                                                                                    |
| ------------- | -------- | ---------------------------------------------------------------------------------------------- |
| `name`        | yes      | Plugin name (same rules as marketplace name)                                                   |
| `source`      | yes      | Where to find the plugin (see below)                                                           |
| `description` | no       | Short description                                                                              |
| `version`     | no       | Version string; install version falls back to plugin manifest, source SHA, then `0.0.0`        |
| `author`      | no       | `{ name, email? }`                                                                             |
| `homepage`    | no       | URL                                                                                            |
| `repository`  | no       | Repository URL/string                                                                          |
| `license`     | no       | License string                                                                                 |
| `keywords`    | no       | Array of string keywords                                                                       |
| `category`    | no       | Category string (e.g. `development`, `productivity`, `security`)                               |
| `tags`        | no       | Array of string tags                                                                           |
| `strict`      | no       | Boolean metadata flag; preserved but not used by install/runtime logic                         |
| `commands`    | no       | Command metadata; preserved but runtime commands are discovered from the installed plugin tree |
| `agents`      | no       | Agent metadata; preserved but not consumed by marketplace installation                         |
| `hooks`       | no       | Hook metadata; preserved but runtime hooks are discovered from the installed plugin tree       |
| `mcpServers`  | no       | MCP metadata; preserved here; runtime MCP configuration comes from the plugin manifest/tree    |
| `lspServers`  | no       | Inline map or in-plugin path; copied to `.lsp.json` during installation                        |
| `dapAdapters` | no       | Inline map or in-plugin JSON/YAML path; copied to `.dap.json`, `.dap.yaml`, or `.dap.yml`      |

### Plugin source formats

The `source` field supports these formats. String sources must start with `./`, or be a bare name when `metadata.pluginRoot` is set, and are resolved inside the marketplace root:

**Relative path** (within the marketplace repo, from its root):

```json
"source": "./plugins/my-plugin"
```

**Bare name** (a single directory name under `metadata.pluginRoot`; `"my-plugin"` with `"pluginRoot": "./plugins"` is `./plugins/my-plugin`):

```json
"source": "my-plugin"
```

**Git repository URL**:

```json
"source": {
  "source": "url",
  "url": "https://github.com/org/repo.git",
  "sha": "abc123..."
}
```

**GitHub shorthand**:

```json
"source": {
  "source": "github",
  "repo": "org/repo",
  "ref": "main",
  "sha": "abc123..."
}
```

**Git subdirectory** (monorepo):

```json
"source": {
  "source": "git-subdir",
  "url": "https://github.com/org/monorepo.git",
  "path": "plugins/my-plugin",
  "ref": "main",
  "sha": "abc123..."
}
```

`sha` must be the full commit SHA (40 characters, or 64 in a SHA-256 repository). Installation fails if the repository does not contain that exact commit; abbreviated SHAs, branches, and tags are rejected. Use `ref` for a branch or tag.

**npm package** (parsed but not installable yet):

```json
"source": {
  "source": "npm",
  "package": "@scope/my-plugin",
  "version": "1.0.0"
}
```

Current installer behavior rejects npm marketplace sources with `npm plugin sources are not yet supported`; use relative, GitHub, URL, or git-subdir sources.

Invalid catalog JSON or invalid required top-level fields reject the catalog. An invalid plugin entry is logged and skipped so other valid entries remain available. Plugin names within a catalog and configured marketplace names must not collide case-insensitively, even on case-sensitive filesystems.

## Updates, removal, and scope

- `/marketplace update [name]` refreshes catalogs only; it does not reinstall plugins.
- `omp plugin upgrade name@marketplace` reinstalls every installed scope when `--scope` is omitted. `/marketplace upgrade name@marketplace`, uninstall, and enable/disable require `--scope user|project` when the plugin exists in both scopes.
- Upgrading all plugins compares only catalog entries that declare `version`. Semver versions must be newer; non-semver versions are treated as changed when unequal. Each installed scope is checked independently. Per-plugin failures are skipped, so an all-plugin upgrade can partially succeed. CLI `--scope` is ignored when upgrading all plugins.
- Reinstall and upgrade preserve disabled state, feature selection, and settings. The runtime package name is checked for collisions in the scope being installed. The cache path is checked in the user and active project scopes.
- Reinstalling the same version prepares a complete copy before switching the version's shared cache link in one rename on POSIX. Every scope whose runtime link uses the version path sees the new copy, including projects missing from the index. On Windows, replacing a junction can briefly leave its path missing.
- The first reinstall of an existing cache directory moves the directory aside before switching the link. On Linux, 50 conversions traced with `strace` had a median of 1.49 ms and a maximum of 73.33 ms between the two rename returns. If the process stops between those renames, `omp plugin install --force`, an uninstall, upgrade, enable, or disable of that plugin, or `omp plugin doctor --fix` run where the plugin is installed restores the cache link. A plain `omp plugin install` of a plugin that scope already has exits with `already installed` and changes nothing.
- After conversion, a running session imports later modules from the copy it loaded first. A copy stays for 24 hours after a reinstall replaces it, through any number of later reinstalls, and the previous copy stays until the next reinstall. After that, the next repair of that plugin removes it. A copy that a stopped reinstall prepared but never published stays for 24 hours after it was prepared. A session that runs longer and then imports a module it has not loaded yet gets `ENOENT`; a restarted session loads the current copy. Reads through the version path or runtime link use the current copy. Sessions that started before conversion can read new files through the directory path they saved before the reinstall. A generation named by an installed registry is kept. An uninstall or upgrade removes the old version's copies at once, as on main.
- When a plugin changes its runtime package name, the install links the new name, moves the lock entry and settings, removes the old name, and writes the registry last. The user scope or active project follows the rename when it shares the cache version and can take the new name. A collision or write failure there produces a warning. Other projects continue to use their existing runtime names.
- Installs prepare copies concurrently and take turns writing the shared marketplace cache and plugin registries. A forced install publishes the copy it prepared. A non-forced install that waited for another install of the same version in the same scope uses the registered install.
- Install, uninstall, upgrade, enable, disable, and `omp plugin doctor --fix` check retirement records. They remove a retired version once all known registries can be read and no known registry or runtime link names it. A project missing from the index is not known, as on main; a project-scope install or upgrade adds its project to the index before it publishes the version. An install or upgrade that stops before writing its registry leaves a version it added to the cache eligible for removal unless a runtime link already uses it; a version that was already in the cache stays.
- `marketplace.autoUpdate` controls startup checks: `off`, `notify` (default), or `auto`. Catalogs older than 24 hours are refreshed best-effort before version checks. Despite its name, current `notify` mode writes update availability only to the debug log; it does not show a user-facing notification.
- Removing a marketplace removes its registry entry and catalog cache; it does not uninstall plugins already cached and registered.

## On-disk layout

```
~/.omp/
  marketplaces.json              # Registry of added marketplaces
  plugins/
    installed_plugins.json       # User-scoped marketplace plugins (version: 2)
    omp-plugins.lock.json         # Runtime enable/feature state and plugin settings
    node_modules/<package>        # Symlink to the cached plugin
    cache/
      marketplaces/<name>/       # Cached marketplace clone/catalog
      plugins/<key>              # Version link, <marketplace>___<plugin>___<version>
      plugins/<key>@<generation>/ # Complete cache copy
      plugins/.prev-<key>        # Link to the previous cache copy
      plugins/.prev-next-<key>@<generation> # Previous-copy link prepared for a pending switch
      plugins/.retire-<key>      # Remembers a new or retired version until its references are checked

<project>/.omp/
  plugins/
    installed_plugins.json       # Project-scoped marketplace plugins (version: 2)
    omp-plugins.lock.json         # Project runtime enable/feature state
    node_modules/<package>        # Symlink to the cached plugin
```

The lockfile also holds plugin settings, including values a plugin marks `secret`, so it is written with owner-only permissions (`0600`).

## Naming rules

Marketplace and plugin names must:

- Start and end with an ASCII letter or digit
- Contain only ASCII letters, digits, hyphens, and dots
- Be at most 64 characters

Building plugin IDs (`name@marketplace`) enforces a 128-character total limit. Names preserve case; use the catalog's spelling when referring to a plugin.

Valid examples: `my-plugin`, `code-review`, `wordpress.com`, `ai-firstify`, `MixedCase`
Invalid examples: `-bad`, `bad-`, `.bad`, `under_score`
