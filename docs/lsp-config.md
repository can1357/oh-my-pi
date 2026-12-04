# LSP configuration in OMP

This guide explains how to configure language servers for the OMP coding agent.

Source of truth in code:

- Server config type: `packages/coding-agent/src/lsp/types.ts` (`ServerConfig`)
- Config loader: `packages/coding-agent/src/lsp/config.ts`
- Built-in server definitions: `packages/coding-agent/src/lsp/defaults.json`

## Auto-detection

OMP starts from the built-in server definitions, applies config overrides, then keeps enabled servers that meet both conditions:

1. The current working directory contains at least one of the server's `rootMarkers`.
2. The server binary is available — checked in supported project-local bin directories first (for example `node_modules/.bin/`, Python virtual environments, Ruby binstubs, and project `bin/` for Go), then `$PATH`. A `command` containing a path separator is used as written and never joined onto a project bin directory. With `lsp.localBinaries: false`, only `$PATH` is searched.

Root-marker detection at startup is cwd-only; it does not search parent directories. Wildcard markers such as `*.cabal` match entries directly inside the cwd and do not recurse. No configuration is required for common setups; see [`defaults.json`](../packages/coding-agent/src/lsp/defaults.json) for the full built-in set.

## Config sources

OMP merges LSP config from multiple sources, lowest to highest precedence:

| Precedence | Source                                                                |
| ---------: | --------------------------------------------------------------------- |
|     Lowest | Built-in defaults                                                     |
|            | Home directory: `~/lsp.*` and `~/.lsp.*`                              |
|            | Plugin LSP configs (marketplace / `--plugin-dir` roots)               |
|            | `PI_LSP_CONFIG_COMMAND`                                               |
|            | User config dir: active native agent directory (`~/.omp/agent/lsp.*`) |
|            | Cwd config dir: `<cwd>/.omp/lsp.*`                                    |
|    Highest | Cwd root: `<cwd>/lsp.*` and `<cwd>/.lsp.*`                            |

Each file location accepts `.json`, `.yaml`, and `.yml`, including hidden variants. When multiple variants coexist in one location, precedence from highest to lowest is `lsp.json`, `.lsp.json`, `lsp.yaml`, `.lsp.yaml`, `lsp.yml`, `.lsp.yml`. All readable variants are merged; this is not a first-file-only search.

Merging is shallow per server: a higher-precedence server object overrides only its top-level fields, but object-valued fields such as `settings`, `initOptions`, `capabilities`, and `workspaceReadyTimings` replace the lower value as a whole rather than deep-merging it. Omitted servers keep their lower-precedence definitions unless the source uses top-level `disabled: true`.

The native user config directory is the active agent directory: it follows `PI_CONFIG_DIR`, active profiles, and, in the default profile, `PI_CODING_AGENT_DIR`; `~/.omp/agent/lsp.json` is the default-profile spelling.

**Recommended locations:**

- User-wide preferences → active native agent directory's `lsp.json`
- Project-specific overrides → `<cwd>/.omp/lsp.json`

> **Note:** There is no separate configured-server mode: built-in defaults, partial overrides, and new custom servers all pass through the same root-marker/binary/`disabled` filter. A config that only sets `idleTimeoutMs` leaves server selection unchanged.

### Dynamic provider

Set `PI_LSP_CONFIG_COMMAND` to an executable name or path. OMP runs `[command, cwd]` from the project directory without a shell. The command should print a JSON object with optional `servers`, `disabled`, and `idleTimeoutMs` keys. Blank output adds no configuration. If the command fails, takes longer than 10 minutes, or returns invalid JSON config, OMP warns and uses the other sources.

Interactive startup lists servers from local config without waiting for the provider. OMP runs the provider during background warmup when `lsp.lazy` is off, or on first LSP use otherwise.

### Ignoring project sources

For repositories you don't trust to run code as you, set these in your user config (project settings cannot set them):

- `lsp.projectConfig: false` — load only user-level LSP config: the cwd files, cwd config dirs, and project-scoped plugins are skipped.
- `lsp.localBinaries: false` — resolve server binaries from `$PATH` only, never from project-local bin directories.
- `lsp.workspaceDiagnostics: false` — refuse `diagnostics` with `file: "*"`, which runs the project's own checkers (`cargo check`, `npx tsc --noEmit`, `go build`, `pyright`) and with them project-controlled build scripts and config.

Servers still open the project's files, and some load project code by design (for example `typescript-language-server` uses the workspace's `node_modules/typescript`).

Config is cached per cwd and source policy. After changing LSP files, provider output, root markers, or installed binaries, call the `lsp` tool with `action: "reload", file: "*"` (or omit `file`) to reread config and shut down clients whose configuration is no longer current.

## File shape

Both JSON and YAML are accepted. The top-level object can use either a `servers` wrapper key or a flat map directly:

```json
{
  "servers": {
    "server-name": { ... }
  },
  "idleTimeoutMs": 300000
}
```

or (flat, without the `servers` wrapper):

```json
{
  "server-name": { ... },
  "idleTimeoutMs": 300000
}
```

Top-level keys:

- `servers` — map of server name to `ServerConfig` (optional wrapper; flat form is equivalent)
- `disabled` — set `true` to clear all servers from lower-precedence sources; this source and higher-precedence sources can still define servers
- `idleTimeoutMs` — shut down idle language servers after this many milliseconds; defaults to `900000` (15 minutes) when omitted; zero or negative disables idle shutdown

Do not mix wrapped and flat server entries: when `servers` is an object, sibling keys are not treated as servers.

## ServerConfig fields

| Field                   | Type       | Required for a new server | Description                                                                                                                                                                                                                                                                                                                                         |
| ----------------------- | ---------- | ------------------------: | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `command`               | `string`   |                       yes | Binary name (resolved through local bins / PATH) or absolute path                                                                                                                                                                                                                                                                                   |
| `args`                  | `string[]` |                        no | Arguments passed to the binary                                                                                                                                                                                                                                                                                                                      |
| `fileTypes`             | `string[]` |                       yes | Extensions or basenames, for example `[".ts", ".tsx", "Dockerfile"]`; case-insensitive, with or without a leading dot                                                                                                                                                                                                                               |
| `languageId`            | `string`   |                        no | LSP language id sent in `textDocument/didOpen`; inferred from the file path when omitted                                                                                                                                                                                                                                                            |
| `rootMarkers`           | `string[]` |                       yes | Files/directories indicating a project root; one-level wildcard patterns such as `*.cabal` are supported                                                                                                                                                                                                                                            |
| `initOptions`           | `object`   |                        no | Sent as `initializationOptions` during the LSP handshake                                                                                                                                                                                                                                                                                            |
| `settings`              | `object`   |                        no | Pushed via `workspace/didChangeConfiguration`                                                                                                                                                                                                                                                                                                       |
| `fingerprint`           | `string`   |                        no | Opaque provider identity; change it when a wrapper's underlying command, environment, or initialization changes so `reload *` replaces the client                                                                                                                                                                                                   |
| `disabled`              | `boolean`  |                        no | Set `true` to disable this server                                                                                                                                                                                                                                                                                                                   |
| `warmupTimeoutMs`       | `number`   |                        no | Warmup initialize timeout in milliseconds (default 5000; built-in marksman uses 2000)                                                                                                                                                                                                                                                               |
| `isLinter`              | `boolean`  |                        no | Dedicated linter/formatter: fallback for single-server actions; `rename_file` queries all matching LSP servers; preferred for `formatOnWrite`                                                                                                                                                                                                       |
| `watchFiles`            | `boolean`  |                        no | Advertise `workspace/didChangeWatchedFiles` dynamic registration: omp watches the files the server registers and the server runs no watcher of its own. On by default; set `false` to keep a server's own watcher. A shared (mux) server keeps the setting of the session that started it; sessions that later reuse it get its watching either way |
| `capabilities`          | `object`   |                        no | Opt-in server-specific features; see [Capabilities](#capabilities)                                                                                                                                                                                                                                                                                  |
| `workspaceReadyTimings` | `object`   |                        no | Advanced rust-analyzer workspace-readiness timing overrides; see below                                                                                                                                                                                                                                                                              |

The required fields may be omitted from an override of a built-in server because they are inherited before validation. A genuinely new server normally needs all three. `resolvedCommand` and `createClient` are runtime-owned fields and must not be configured.

For plugin-compatible definitions, `initializationOptions` is accepted when `initOptions` is not an object. `extensionToLanguage` can supply `fileTypes` from its keys and defaults missing `rootMarkers` to `["."]`; its values do not set per-extension language IDs. Marketplace entries can provide an inline `lspServers` map or a config-file path contained within the plugin root.

### Capabilities

The `capabilities` object enables optional server-specific features that OMP supports on a per-server basis:

```json
{
	"capabilities": {
		"flycheck": true,
		"ssr": true,
		"expandMacro": true,
		"runnables": true,
		"relatedTests": true
	}
}
```

All fields are boolean and optional. They are currently used by `rust-analyzer`.

### Advanced rust-analyzer readiness timings

`workspaceReadyTimings` tunes rust-analyzer's workspace-ready polling:

```json
{
	"servers": {
		"rust-analyzer": {
			"workspaceReadyTimings": {
				"timeoutMs": 30000,
				"pollMs": 250,
				"settleMs": 2000,
				"statusRequestTimeoutMs": 2000
			}
		}
	}
}
```

All four fields are optional millisecond values. Defaults are `timeoutMs: 5000`, `pollMs: 100`, `settleMs: 2000`, and `statusRequestTimeoutMs: 1000`. This is an advanced tuning surface; normal configurations should use the defaults.

## Common recipes

### Override a built-in server's settings

Partial overrides are merged onto the built-in defaults. You only need to specify the fields you want to change.

```json
{
	"servers": {
		"typescript-language-server": {
			"args": ["--stdio", "--log-level", "4"]
		}
	}
}
```

```yaml
servers:
   gopls:
      settings:
         gopls:
            gofumpt: false
            staticcheck: false
```

### Disable a built-in server

```json
{
	"servers": {
		"eslint": {
			"disabled": true
		}
	}
}
```

### Register a custom server

New native-format servers require non-empty `command`, `fileTypes`, and `rootMarkers`. Invalid new definitions are ignored with a warning, except for incomplete disabled entries, which are ignored silently. A complete disabled definition can be enabled by a higher-priority source with `disabled: false`. Invalid overrides retain the previous server definition. An unreadable file or invalid JSON/YAML is ignored; the loader continues with the remaining sources.

```json
{
	"servers": {
		"my-lsp": {
			"command": "my-lsp-server",
			"args": ["--stdio"],
			"fileTypes": [".xyz"],
			"rootMarkers": [".xyz-project", ".git"]
		}
	}
}
```

### Set a global idle timeout

Shut down language servers that have been inactive for more than five minutes:

```json
{
	"idleTimeoutMs": 300000
}
```

### Disable a server for one project, keep it globally

Place the override in `<project>/.omp/lsp.json`:

```json
{
	"servers": {
		"pylsp": {
			"disabled": true
		}
	}
}
```

The user-level config in `~/.omp/agent/lsp.json` is unaffected; pylsp is only suppressed in this project.

## Built-in server list

The following servers ship in `defaults.json` and are eligible for auto-detection:

| Server key                    | Language(s)                   | Binary                            |
| ----------------------------- | ----------------------------- | --------------------------------- |
| `rust-analyzer`               | Rust                          | `rust-analyzer`                   |
| `clangd`                      | C, C++, ObjC, CUDA            | `clangd`                          |
| `zls`                         | Zig                           | `zls`                             |
| `gopls`                       | Go                            | `gopls`                           |
| `typescript-language-server`  | TypeScript, JavaScript (≤ 6)  | `typescript-language-server`      |
| `typescript-native`           | TypeScript, JavaScript (7+)   | `tsc --lsp --stdio`               |
| `denols`                      | TypeScript, JavaScript (Deno) | `deno`                            |
| `biome`                       | TS/JS/JSON/CSS (linter)       | `biome`                           |
| `eslint`                      | TS/JS/Vue/Svelte (linter)     | `vscode-eslint-language-server`   |
| `vscode-html-language-server` | HTML                          | `vscode-html-language-server`     |
| `vscode-css-language-server`  | CSS, SCSS, Less               | `vscode-css-language-server`      |
| `vscode-json-language-server` | JSON                          | `vscode-json-language-server`     |
| `tailwindcss`                 | HTML, CSS, TS/JS              | `tailwindcss-language-server`     |
| `svelte`                      | Svelte                        | `svelteserver`                    |
| `vue-language-server`         | Vue                           | `vue-language-server`             |
| `astro`                       | Astro                         | `astro-ls`                        |
| `pyright`                     | Python                        | `pyright-langserver`              |
| `basedpyright`                | Python                        | `basedpyright-langserver`         |
| `pylsp`                       | Python                        | `pylsp`                           |
| `ty`                          | Python                        | `ty`                              |
| `ruff`                        | Python (linter)               | `ruff`                            |
| `jdtls`                       | Java                          | `jdtls`                           |
| `kotlin-lsp`                  | Kotlin                        | `kotlin-lsp`                      |
| `metals`                      | Scala                         | `metals`                          |
| `hls`                         | Haskell                       | `haskell-language-server-wrapper` |
| `ocamllsp`                    | OCaml                         | `ocamllsp`                        |
| `elixirls`                    | Elixir                        | `elixir-ls`                       |
| `expert`                      | Elixir                        | `expert`                          |
| `erlangls`                    | Erlang                        | `erlang_ls`                       |
| `gleam`                       | Gleam                         | `gleam`                           |
| `solargraph`                  | Ruby                          | `solargraph`                      |
| `ruby-lsp`                    | Ruby                          | `ruby-lsp`                        |
| `rubocop`                     | Ruby (linter)                 | `rubocop`                         |
| `bashls`                      | Bash, Zsh                     | `bash-language-server`            |
| `lua-language-server`         | Lua                           | `lua-language-server`             |
| `intelephense`                | PHP                           | `intelephense`                    |
| `phpactor`                    | PHP                           | `phpactor`                        |
| `omnisharp`                   | C#                            | `omnisharp`                       |
| `yamlls`                      | YAML                          | `yaml-language-server`            |
| `terraformls`                 | Terraform                     | `terraform-ls`                    |
| `dockerls`                    | Dockerfile                    | `docker-langserver`               |
| `helm-ls`                     | Helm                          | `helm_ls`                         |
| `nixd`                        | Nix                           | `nixd`                            |
| `nil`                         | Nix                           | `nil`                             |
| `ols`                         | Odin                          | `ols`                             |
| `dartls`                      | Dart                          | `dart`                            |
| `marksman`                    | Markdown                      | `marksman`                        |
| `texlab`                      | LaTeX                         | `texlab`                          |
| `graphql`                     | GraphQL                       | `graphql-lsp`                     |
| `prismals`                    | Prisma                        | `prisma-language-server`          |
| `vimls`                       | Vim script                    | `vim-language-server`             |
| `emmet-language-server`       | HTML, CSS, JSX                | `emmet-language-server`           |
| `sourcekit-lsp`               | Swift                         | `sourcekit-lsp`                   |
| `swiftlint`                   | Swift (linter)                | `swiftlint`                       |
| `tlaplus`                     | TLA+                          | `tlapm_lsp`                       |

Only one TypeScript server is kept per project: when the resolved `tsc` belongs to a TypeScript install without `lib/tsserver.js` (TypeScript 7+), or reports version 7+ from an install without an npm `package.json` (such as nixpkgs), `typescript-native` wins and `typescript-language-server` is dropped; otherwise `typescript-native` is dropped because older `tsc` rejects `--lsp`.
