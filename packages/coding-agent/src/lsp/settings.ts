/**
 * Settings declared by this domain (see `config/registry.ts`). Declaration order is the
 * settings-panel order; `config/all-settings.ts` registers every domain.
 */
import { combine, operatorValue, register } from "../config/registry";

// LSP
export const cfgLspEnabled = register({
	id: "lsp.enabled",
	type: "boolean",
	default: true,
	ui: {
		tab: "files",
		group: "LSP",
		label: "LSP",
		description:
			"Language-server integration: the lsp tool, diagnostics on write/edit, and format on write (--no-lsp disables for the run)",
	},
});

export const cfgLspLazy = register({
	id: "lsp.lazy",
	type: "boolean",
	default: true,
	ui: {
		tab: "files",
		group: "LSP",
		label: "Lazy LSP Startup",
		description:
			"Start language servers on first use (lsp tool or editing a matching file type) instead of at session startup",
	},
});

export const cfgLspShared = register({
	id: "lsp.shared",
	type: "boolean",
	default: true,
	ui: {
		tab: "files",
		group: "LSP",
		label: "Shared Language Servers",
		description:
			"Start language servers through the per-project daemon broker. Each connection gets its own server. While another omp instance in the project is running, a released server stays warm and the next connection reuses it instead of cold-starting (falls back to private servers when unavailable)",
	},
});

export const cfgLspProjectConfig = register({
	id: "lsp.projectConfig",
	type: "boolean",
	default: true,
	ui: {
		tab: "files",
		group: "LSP",
		label: "Project LSP Config",
		description:
			"Load language-server definitions from the project (lsp.json/.lsp.* in the working directory, lsp.* under .omp/, .claude/ and other project config dirs, project-scoped plugins). Off: only user-level config applies. Project settings cannot set this",
		// The editor writes the global layer; hide it while a project layer supplies a (disregarded) value.
		condition: "lspProjectConfigNotProject",
	},
});

export const cfgLspLocalBinaries = register({
	id: "lsp.localBinaries",
	type: "boolean",
	default: true,
	ui: {
		tab: "files",
		group: "LSP",
		label: "Project-Local LSP Binaries",
		description:
			"Prefer language-server binaries from project directories (node_modules/.bin, .venv/bin, venv/bin, vendor/bundle/bin, bin, …) over PATH. Off: servers resolve from PATH only. Project settings cannot set this",
		condition: "lspLocalBinariesNotProject",
	},
});

export const cfgLspWorkspaceDiagnostics = register({
	id: "lsp.workspaceDiagnostics",
	type: "boolean",
	default: true,
	ui: {
		tab: "files",
		group: "LSP",
		label: "Workspace Diagnostics",
		description:
			'Let lsp diagnostics with file "*" run the project\'s checkers (cargo check, npx tsc --noEmit, go build, pyright), which execute project-controlled code and config. Project settings cannot set this',
		condition: "lspWorkspaceDiagnosticsNotProject",
	},
});

/** Where LSP server definitions and binaries may come from, as the operator configured it (never a project layer). */
export const cfgOperatorLspSources = operatorValue(
	combine({ projectConfig: cfgLspProjectConfig, localBinaries: cfgLspLocalBinaries }),
);

/** `lsp.workspaceDiagnostics` from operator layers only; a repository never turns its own checkers on. */
export const cfgOperatorLspWorkspaceDiagnostics = operatorValue(cfgLspWorkspaceDiagnostics);

export const cfgLspFormatOnWrite = register({
	id: "lsp.formatOnWrite",
	type: "boolean",
	default: false,
	ui: {
		tab: "files",
		group: "LSP",
		label: "Format on Write",
		description: "Automatically format code files using LSP after writing",
	},
});

export const cfgLspDiagnosticsOnWrite = register({
	id: "lsp.diagnosticsOnWrite",
	type: "boolean",
	default: true,
	ui: {
		tab: "files",
		group: "LSP",
		label: "Diagnostics on Write",
		description: "Return LSP diagnostics after writing code files",
	},
});

export const cfgLspDiagnosticsOnEdit = register({
	id: "lsp.diagnosticsOnEdit",
	type: "boolean",
	default: false,
	ui: {
		tab: "files",
		group: "LSP",
		label: "Diagnostics on Edit",
		description: "Return LSP diagnostics after editing code files",
	},
});

export const cfgLspDiagnosticsDeduplicate = register({
	id: "lsp.diagnosticsDeduplicate",
	type: "boolean",
	default: true,
	ui: {
		tab: "files",
		group: "LSP",
		label: "Deduplicate Diagnostics",
		description: "Suppress post-edit LSP diagnostics already shown for a file; only surface new or changed ones",
	},
});

export const cfgLspRequestTimeout = register({
	id: "lsp.requestTimeout",
	type: "number",
	default: 10,
	ui: {
		tab: "files",
		group: "LSP",
		label: "Request Timeout",
		description:
			"Seconds to wait for a language server's diagnostics, hover and other answers when the agent sets no timeout; late post-edit diagnostics wait at least this long. Raise it for servers that are slow on a cold start. The lsp tool's timeout argument can still raise or lower it per call",
		options: [
			{ value: "10", label: "10 seconds", description: "Default" },
			{ value: "20", label: "20 seconds" },
			{ value: "30", label: "30 seconds" },
			{ value: "60", label: "1 minute" },
			{ value: "120", label: "2 minutes" },
			{ value: "300", label: "5 minutes" },
		],
	},
});

export const cfgLspMinTimeout = register({
	id: "lsp.minTimeout",
	type: "number",
	default: 0,
	ui: {
		tab: "files",
		group: "LSP",
		label: "Minimum Timeout",
		description:
			"Seconds every lsp timeout budget is floored to — the agent's per-call `timeout` cannot go below it, and timeout errors say when it raised one. 0 disables the floor. Values stay within the tool's 5–300 s range.",
		options: [
			{ value: "0", label: "Disabled", description: "Default" },
			{ value: "10", label: "10 seconds" },
			{ value: "20", label: "20 seconds" },
			{ value: "30", label: "30 seconds" },
			{ value: "60", label: "1 minute" },
			{ value: "120", label: "2 minutes" },
			{ value: "300", label: "5 minutes" },
		],
	},
});
