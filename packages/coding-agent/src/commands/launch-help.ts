import { Args, type CommandMetadata, Flags } from "@oh-my-pi/pi-utils/cli";
import { APP_NAME } from "@oh-my-pi/pi-utils/dirs";
import { formatKey, keyHintPlatform } from "@oh-my-pi/pi-tui/theme/keys";
import { CLI_THINKING_LEVELS } from "../thinking/cli-levels";
import { SERVICE_TIER_OPENAI_VALUES } from "../config/service-tier";
import { PREPAINT_MODES } from "../cli/prepaint";

export const launchHelp = {
	description: "AI coding assistant",
	hidden: true,
	args: {
		messages: Args.string({
			description: "Messages to send (prefix files with @)",
			required: false,
			multiple: true,
		}),
	},
	flags: {
		model: Flags.string({
			description: 'Model to use (fuzzy match: "opus", "gpt-5.2"; exact with a provider: "openai/gpt-5.2")',
		}),
		smol: Flags.string({ description: "Smol/fast model for lightweight tasks (or PI_SMOL_MODEL env)" }),
		slow: Flags.string({ description: "Slow/reasoning model for thorough analysis (or PI_SLOW_MODEL env)" }),
		plan: Flags.string({ description: "Plan model for architectural planning (or PI_PLAN_MODEL env)" }),
		preset: Flags.string({
			description: "Start on a saved model preset (its role models and default thinking level)",
		}),
		goal: Flags.string({
			description:
				"Start fresh in goal mode (interactive only; bypasses autoResume; no positional prompt, startup plan mode, or explicit resume)",
		}),
		prewalk: Flags.boolean({
			description:
				"Switch from the active model to a fast/cheap model at the first edit/write after the plan's todo list exists (default off; see prewalk.enabled)",
		}),
		"no-prewalk": Flags.boolean({
			description: "Disable prewalk, including prewalk.auto, even if prewalk.enabled is set",
		}),
		"prewalk-into": Flags.string({ description: 'Target model for prewalk (default the "smol" role)' }),
		"plan-yolo": Flags.boolean({
			description:
				"Force read-only plan mode at start, auto-approve the plan on the model's first resolve call, then switch to --plan-yolo-into to implement it",
		}),
		"plan-yolo-into": Flags.string({ description: 'Target model for plan-yolo execution (default the "smol" role)' }),
		provider: Flags.string({ description: "Provider to use (legacy; prefer --model)" }),
		"api-key": Flags.string({ description: "API key (defaults to env vars)" }),
		"provider-session-id": Flags.string({
			description: "Reuse a provider-side session ID for continuity and cache scoping",
		}),
		"prompt-cache-key": Flags.string({ description: "Override the provider prompt-cache key for this session" }),
		"system-prompt": Flags.string({ description: "System prompt (default: coding assistant prompt)" }),
		"system-prompt-template": Flags.string({
			description: "System prompt template (mutually exclusive with --system-prompt)",
		}),
		"append-system-prompt": Flags.string({ description: "Append text or file contents to the system prompt" }),
		"agent-name": Flags.string({
			description: 'Agent name matched by rule `agents` scoping (default "main"); changes nothing else',
		}),
		"allow-home": Flags.boolean({ description: "Allow starting in ~ without auto-switching to a temp dir" }),
		"untrusted-project": Flags.boolean({
			description:
				"Ignore all configuration, prompts and code the project supplies to omp, and disable LSP; start outside the project and pass --cwd. Relative --config and --extension paths resolve against the agent directory (~/.omp/agent), so prefer absolute ones",
		}),
		profile: Flags.string({ description: "Use an isolated profile for auth, sessions, settings, and caches" }),
		alias: Flags.string({ description: "Create a shell shortcut for the selected profile and exit" }),
		cwd: Flags.string({ description: "Directory to start in (overrides the launch cwd)" }),
		mode: Flags.string({
			description: "Output mode: text (default), json, rpc, acp, or rpc-ui",
			options: ["text", "json", "rpc", "acp", "rpc-ui"],
		}),
		config: Flags.string({
			description: "Load an extra config.yml-style overlay for this run (repeatable)",
			multiple: true,
		}),
		"add-dir": Flags.string({
			description: "Add a workspace directory beyond the working directory (repeatable)",
			multiple: true,
		}),
		print: Flags.boolean({ char: "p", description: "Non-interactive mode: process prompt and exit" }),
		continue: Flags.boolean({ char: "c", description: "Continue previous session" }),
		resume: Flags.string({ char: "r", description: "Resume a session (by ID prefix, path, or picker if omitted)" }),
		session: Flags.string({ description: "Resume a session (by ID prefix, path, or picker if omitted)" }),
		restore: Flags.string({
			description:
				"Resume a session as --resume does, then go on with what its last process left unfinished (the interrupted turn and the subagents it was running)",
		}),
		fork: Flags.string({ description: "Fork a saved session (by ID prefix or path) into a new session" }),
		"from-claude": Flags.boolean({ description: "Import a Claude Code session into OMP" }),
		"from-codex": Flags.boolean({ description: "Import a Codex session into OMP" }),
		"from-agy": Flags.boolean({ description: "Import an Antigravity CLI (agy) session into OMP" }),
		"session-dir": Flags.string({ description: "Directory for session storage and lookup" }),
		"session-id": Flags.string({
			description: "Open the session with this ID (a lowercase UUID), or start one under it",
		}),
		"no-session": Flags.boolean({ description: "Don't save session (ephemeral)" }),
		models: Flags.string({
			description: `Comma-separated model patterns for ${formatKey("ctrl+p", { preset: "ascii", platform: keyHintPlatform() })} cycling`,
		}),
		"no-tools": Flags.boolean({
			description:
				"Allow only the built-in tools named in --tools; load no MCP, LSP, extensions, custom tools or memory",
		}),
		"no-judge": Flags.boolean({ description: "Restrict judge calls to the active model's provider" }),
		"no-spotlight": Flags.boolean({ description: "Restrict Spotlight calls to the active model's provider" }),
		offline: Flags.boolean({
			description: "Restrict auxiliary services to the active model's provider (not a network firewall)",
		}),
		"no-lsp": Flags.boolean({ description: "Disable LSP tools, formatting, and diagnostics" }),
		"no-pty": Flags.boolean({ description: "Disable PTY-based interactive bash execution" }),
		tools: Flags.string({
			description:
				"Comma-separated built-in or extension tool names to enable (default: tools enabled in settings; see Built-in Tools)",
		}),
		thinking: Flags.string({
			description: `Set thinking level: ${CLI_THINKING_LEVELS.join(", ")}`,
			options: [...CLI_THINKING_LEVELS],
		}),
		"service-tier": Flags.string({
			description: "OpenAI service tier for this session (none omits service_tier)",
			options: [...SERVICE_TIER_OPENAI_VALUES],
		}),
		"hide-thinking": Flags.boolean({
			description: "Hide thinking blocks in TUI output (display only, does not disable model thinking)",
		}),
		advisor: Flags.boolean({
			description: "Enable the advisor runtime (passively reviews each turn and injects notes)",
		}),
		"wait-async": Flags.boolean({
			description:
				"Print mode: before exiting, wait for this run's background jobs and wake the session with each result, even when async.printWake is off; no time limit unless --max-time is set",
		}),
		"external-thinking": Flags.boolean({
			description:
				"Use a private scratchpad while disabling supported GPT, Claude, and Gemini reasoning (at your own risk: providers have flagged this request shape as abuse)",
		}),
		hook: Flags.string({ description: "Load a hook/extension file (can be used multiple times)", multiple: true }),
		extension: Flags.string({
			char: "e",
			description: "Load an extension file (can be used multiple times)",
			multiple: true,
		}),
		"trusted-extension": Flags.string({
			description: "Load an exact allowlisted extension module by absolute path (repeatable)",
			multiple: true,
		}),
		"allow-restricted-extension-tools": Flags.boolean({
			description: "Let restricted descendants use parent-bound extension tools without restricting this session",
		}),
		"plugin-dir": Flags.string({
			description: "Add a local plugin directory to discovery (repeatable)",
			multiple: true,
		}),
		"no-extensions": Flags.boolean({
			description: "Disable extension discovery (explicit -e paths still work)",
		}),
		"no-skills": Flags.boolean({ description: "Disable skills discovery and loading" }),
		skills: Flags.string({ description: "Comma-separated glob patterns to filter skills (e.g., git-*,docker)" }),
		skill: Flags.string({
			description: "Load a skill file or directory outside discovery (repeatable; loads under --no-skills)",
			multiple: true,
		}),
		"only-mcp": Flags.string({
			description: "Comma-separated MCP server names; load only these, skipping every other discovered server",
		}),
		"no-rules": Flags.boolean({ description: "Disable rules discovery and loading" }),
		"no-context-files": Flags.boolean({ description: "Disable context files (AGENTS.md, CLAUDE.md, ...)" }),
		export: Flags.string({ description: "Export session file to HTML and exit" }),
		"no-title": Flags.boolean({ description: "Disable title auto-generation" }),
		"spinner-interval": Flags.string({
			description:
				"Milliseconds between spinner frames (default 80, terminal title 250; 0 = static). Overrides tui.spinnerInterval and PI_SPINNER_INTERVAL for this run",
		}),
		"max-fps": Flags.string({
			description:
				"Repaint ceiling in frames per second (default 30; 1-120); keystroke echo keeps 30 fps. Overrides tui.maxFps and PI_MAX_FPS for this run",
		}),
		motion: Flags.string({
			description:
				"Animation preset: full (default), reduced (250 ms spinners, no shimmer or blink), or none (static). Overrides tui.motion and PI_MOTION for this run",
		}),
		prepaint: Flags.string({
			description:
				"Draw the composer before startup finishes: on (default; skipped when other flags or a --config overlay would change that frame), off, or force",
			options: [...PREPAINT_MODES],
		}),
		"no-ui": Flags.boolean({
			description: "With --mode rpc or rpc-ui: run extensions headless (rpc-ui tool UI remains enabled)",
		}),
		"print-thoughts": Flags.boolean({ description: "Include thinking blocks in print mode text output" }),
		"max-time": Flags.string({ description: "Stop the session after this duration (e.g., 600, 10m, 1h)" }),
		"output-schema": Flags.string({
			description:
				"Headless runs only: end the run with a yield whose data matches this schema (JTD or JSON Schema), inline JSON or a file path; adds the yield tool, also under --no-tools",
		}),
		"output-schema-mode": Flags.string({
			options: ["strict", "permissive"],
			description:
				"With --output-schema: strict (default) fails a result that violates the schema (exit 4); permissive accepts data the yield tool let through after its retries, and warns",
		}),
		"warn-cost": Flags.string({
			description: "Warn once when the session's spend, subagents included, reaches this many USD",
		}),
		"max-cost": Flags.string({
			description:
				"Stop sending model requests once the session's spend reaches this many USD; requests already in flight can finish past it (print mode exits 3)",
		}),
		"auto-approve": Flags.boolean({
			aliases: ["yolo"],
			description: "Auto-approve all tool calls (skip approval prompts)",
		}),
		"approval-mode": Flags.string({
			options: ["always-ask", "always-ask-cached", "write", "yolo"],
			description: "Override tools.approvalMode for this session (always-ask|always-ask-cached|write|yolo)",
		}),
	},
	examples: [
		`# Interactive mode\n  ${APP_NAME}`,
		`# Interactive mode with initial prompt\n  ${APP_NAME} "List all .ts files in src/"`,
		`# Start working on a goal immediately\n  ${APP_NAME} --goal "Investigate the importer"`,
		`# Include files in initial message\n  ${APP_NAME} @prompt.md @image.png "What color is the sky?"`,
		`# Non-interactive mode (process and exit)\n  ${APP_NAME} -p "List all .ts files in src/"`,
		`# Continue previous session\n  ${APP_NAME} --continue "What did we discuss?"`,
		`# Pick a session back up after a crash, subagents included\n  ${APP_NAME} --restore ~/.omp/agent/sessions/--path--/session.jsonl`,
		`# Create a shell shortcut for a work profile\n  ${APP_NAME} --profile work --alias omp-work`,
		`# Use different model (fuzzy matching)\n  ${APP_NAME} --model opus "Help me refactor this code"`,
		`# Start on a saved model preset\n  ${APP_NAME} --preset deep "Help me refactor this code"`,
		`# Limit model cycling to specific models\n  ${APP_NAME} --models claude-sonnet,claude-haiku,gpt-4o`,
		`# Export a session file to HTML\n  ${APP_NAME} --export ~/.omp/agent/sessions/--path--/session.jsonl`,
	],
} satisfies CommandMetadata;
