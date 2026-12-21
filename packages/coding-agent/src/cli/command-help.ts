import type { CommandMetadata } from "@oh-my-pi/pi-utils/cli";

export const acpHelp = {
	description: "Run omp as an ACP (Agent Client Protocol) server over stdio",
} satisfies CommandMetadata;

export const agentsHelp = { description: "Manage bundled task agents" } satisfies CommandMetadata;

export const anonymizeHelp = {
	description:
		"Write a shareable copy of a session and its subagents: turn contents redacted, metadata kept, paths and literals replaced by consistent mock tokens",
} satisfies CommandMetadata;

export const authHelp = {
	description:
		"Export or import stored provider credentials (API keys and OAuth logins) as JSON, or show or set the key that encrypts them",
} satisfies CommandMetadata;

export const authBrokerHelp = {
	description: "Manage the omp auth-broker (credential vault)",
} satisfies CommandMetadata;

export const authGatewayHelp = {
	description:
		"Run an auth-gateway: an HTTP forward proxy backed by the configured broker, or JSON lines on stdio with your own credentials",
} satisfies CommandMetadata;

export const benchHelp = {
	description:
		"Benchmark models: TTFT/prefill vs decode throughput with p50/p95, across chat, prefill, generation, and prompt-cache workloads, or single-user vs parallel load (--detailed)",
} satisfies CommandMetadata;

/** Root help description for managing omp's Chrome extension and relay. */
export const browserRelayHelp = {
	description:
		"Install or sync the omp Chrome extension (its native host serves the browser relay), or restart Chrome without its debugging infobar",
} satisfies CommandMetadata;

export const cleanseHelp = {
	description: "Detect and fix project diagnostics with weighted parallel subagents",
} satisfies CommandMetadata;

export const collabHelp = {
	description:
		"List active local Collab host metadata without URLs; use collab link <instanceId|pid> to retrieve a control link (--view for view-only)",
} satisfies CommandMetadata;

export const clipHelp = {
	description: "Upload a /record recording to live.omp.sh as a public clip and print its URL",
} satisfies CommandMetadata;

export const commitHelp = { description: "Generate a commit message and update changelogs" } satisfies CommandMetadata;

export const completionsHelp = {
	description: "Print a shell completion script (bash, zsh, or fish)",
} satisfies CommandMetadata;

export const completeHelp = { hidden: true } satisfies CommandMetadata;

export const compressHelp = {
	description: "Rewrite a text file into the dense prompt register, reporting what it drops",
} satisfies CommandMetadata;

export const configHelp = { description: "Manage configuration settings" } satisfies CommandMetadata;

export const debugHelp = {
	description:
		"Profile, dump a report bundle, or collect memory stats of a running omp from another terminal (SIGUSR2; results in ~/.omp/reports). Signals only an omp session that advertises the handler in ~/.omp/debug/<pid>.ready. The target's main event loop must come back to answer: a wedged main thread cannot",
} satisfies CommandMetadata;

export const dryBalanceHelp = {
	description: "Dry-run OAuth account balancing across random session ids",
} satisfies CommandMetadata;

export const galleryHelp = {
	description: "Preview tool, composer, and status-line renderers in a deterministic visual gallery",
} satisfies CommandMetadata;

export const gcHelp = { description: "Run storage garbage collection" } satisfies CommandMetadata;
export const ifBenchHelp = {
	description:
		"Benchmark instruction following and working memory: one cached thread of glyph array actions with a moving cat-sound directive",
} satisfies CommandMetadata;
/** Short help for the working-memory retrieval and sorting span benchmark. */
export const wmBenchHelp = {
	description:
		"Estimate reliable working-memory span: filter and numerically sort progressively larger shuffled lists of Korean and Chinese names",
} satisfies CommandMetadata;

/** Short help for the incompressible knowledge and memorization parameter-size benchmark. */
export const sizeBenchHelp = {
	description:
		"Estimate model parameter count and memory profile using incompressible Wikidata facts and public-domain text memorization",
} satisfies CommandMetadata;
export const gitHelp = {
	description: "Interactive fullscreen git UI: split diff viewer, staging sidebar, and commit composer",
} satisfies CommandMetadata;

export const findHelp = {
	description: "Semantic search: describe a behavior, get the files and line ranges that implement it",
} satisfies CommandMetadata;

export const grepHelp = { description: "Test grep tool" } satisfies CommandMetadata;

export const grievancesHelp = {
	description: "View, clean, or push reported tool issues (auto-QA grievances)",
} satisfies CommandMetadata;

export const loginHelp = {
	description: "Log in to a model provider (terminal counterpart of /login)",
} satisfies CommandMetadata;

export const imagesHelp = {
	description: "Inspect, diagnose, probe, and purge image publication backends",
} satisfies CommandMetadata;

export const installHelp = {
	description: "Install or link an extension package (alias of `plugin install`/`plugin link`)",
} satisfies CommandMetadata;

export const joinHelp = { description: "Join a shared collab session (same as /join)" } satisfies CommandMetadata;

export const modelsHelp = { description: "List, search, and refresh available models" } satisfies CommandMetadata;

export const pluginHelp = { description: "Manage plugins (install, uninstall, list, etc.)" } satisfies CommandMetadata;

/** Help shared by the command registry and `omp mv --help`. */
export const mvHelp = {
	description: "Move a folder and its OMP sessions, prompt history, and recaps",
} satisfies CommandMetadata;

export const playHelp = {
	description: "Replay a /record session recording in the terminal (space pauses, q quits)",
} satisfies CommandMetadata;

export const predictHelp = {
	description: "Type a prompt and compare every word-completion engine's ghost text live",
} satisfies CommandMetadata;

export const psHelp = {
	description: "List and control daemon-supervised background processes (logs, stop, kill, restart)",
} satisfies CommandMetadata;

export const readHelp = {
	description: "Show what the read tool will return for a path, URL, or internal URI",
} satisfies CommandMetadata;
export const renderHelp = {
	description: "Draw a session's entire thread through the production transcript pipeline (with repaint timing)",
} satisfies CommandMetadata;

export const renderSystemHelp = {
	description:
		"Print the system prompt a fresh session in the current directory sends: settings, skills, rules, context files, extensions and MCP tools included",
} satisfies CommandMetadata;

export const sayHelp = {
	description: "Synthesize text with the local TTS engine and play it through the speakers",
} satisfies CommandMetadata;

export const searchHelp = { description: "Test web search providers" } satisfies CommandMetadata;

export const secretsHelp = {
	description: "List, add, remove, or rename encrypted named secrets",
} satisfies CommandMetadata;

export const sessionHelp = {
	description: "Transfer, import, or check ownership of saved sessions",
} satisfies CommandMetadata;

export const shareHelp = {
	description: "Share a saved session via an encrypted link (same as /share)",
} satisfies CommandMetadata;

export const setupHelp = {
	description: "Run onboarding setup or install dependencies for optional features",
} satisfies CommandMetadata;

export const mcpHelp = {
	description: "List, describe, or call the calling session's MCP tools (mcp.cliShims)",
	args: {
		args: {
			kind: "string",
			description: "list [--json] [<server>] | describe <server.tool> | call <server.tool> [ARGS]",
			multiple: true,
		},
	},
} satisfies CommandMetadata;

export const shellHelp = { description: "Interactive shell console" } satisfies CommandMetadata;

const NATIVE_SHELL_DESCRIPTIONS = {
	zsh: "Run zsh 5.9 on the built-in shell engine (all arguments go to zsh)",
	bash: "Run bash 5.3 on the built-in shell engine (all arguments go to bash)",
	sh: "Run a POSIX sh on the built-in shell engine (all arguments go to sh)",
} as const;

/** `omp zsh|bash|sh`: the whole command line after the word goes to the shell. */
export function nativeShellHelp(name: keyof typeof NATIVE_SHELL_DESCRIPTIONS) {
	return {
		description: NATIVE_SHELL_DESCRIPTIONS[name],
		args: {
			args: {
				kind: "string",
				description: `Arguments passed to ${name} unchanged (options, -c COMMAND, a script and its arguments)`,
				multiple: true,
			},
		},
	} satisfies CommandMetadata;
}

export const skillHelp = {
	description: "Install, search, publish, and manage skills on the Skillshare registry (skills.omp.sh)",
} satisfies CommandMetadata;
export const spotHelp = {
	description:
		"Print the first 1 MiB of a file (or stdin) heat-tinted, ranking its nonblank lines together with Stencil Spotlight",
} satisfies CommandMetadata;

export const sshHelp = { description: "Manage SSH host configurations" } satisfies CommandMetadata;

export const statsHelp = {
	description: "View usage statistics and composer prediction acceptance",
} satisfies CommandMetadata;

export const streamHelp = {
	description: "Broadcast local omp session screens and chat to your public live channel",
} satisfies CommandMetadata;

export const tinyModelsHelp = {
	description: "Download tiny local models (session titles, memory, word completion)",
} satisfies CommandMetadata;

export const tokenHelp = { description: "Get the API key or OAuth token for a provider" } satisfies CommandMetadata;

export const toksHelp = {
	description: "Count a file or text with every embedded offline tokenizer (OpenAI, Claude, Qwen, …)",
} satisfies CommandMetadata;

export const ttsrHelp = {
	description: "Inspect and test Time-Traveling Stream Rules (TTSR)",
} satisfies CommandMetadata;

export const updateHelp = { description: "Check for and install updates" } satisfies CommandMetadata;

export const usageHelp = {
	description: "Show provider usage limits for every authenticated account",
} satisfies CommandMetadata;

export const worktreeHelp = {
	description: "List or clear managed Git and ovnfs worktrees, or add a linked Git worktree at a path",
} satisfies CommandMetadata;
