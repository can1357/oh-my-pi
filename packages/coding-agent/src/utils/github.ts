import { $which, isRecord } from "@oh-my-pi/pi-utils";
import { ToolError } from "../tools/tool-errors";
import {
	FORGE_NON_INTERACTIVE_ENV,
	ForgeCliError,
	type ForgeCliResult,
	type ForgeCliSpec,
	runForgeCli,
} from "./forge-cli";

/** Options shaping `gh` failure messages and output handling. */
export interface GhCommandOptions {
	/** Caller passed an explicit repo; suppresses "run inside a checkout" hints. */
	repoProvided?: boolean;
	/** Trim captured output (default true). */
	trimOutput?: boolean;
	/** The command only reads, so it is tried once more when its connection dropped or never opened. */
	readOnly?: boolean;
}

/** Deadline for `gh` subprocesses spawned by the coding agent. */
export const GH_COMMAND_TIMEOUT_MS = 5 * 60 * 1000;

/** Ends the stderr of a `gh` command whose connection dropped or never opened (Windows words a reset its own way). */
const DROPPED_CONNECTION =
	/(?:(?:unexpected |: )EOF|TLS handshake timeout|connection reset by peer|forcibly closed by the remote host\.|i\/o timeout)\s*$/;

const GH_SPEC: ForgeCliSpec = {
	bin: "gh",
	displayName: "GitHub CLI",
	installMessage: "GitHub CLI (gh) is not installed. Install it from https://cli.github.com/.",
	env: { ...FORGE_NON_INTERACTIVE_ENV, GH_PROMPT_DISABLED: "1" },
	timeoutMs: GH_COMMAND_TIMEOUT_MS,
};

/** The error for a failed `gh` call, with a code when its output names a reason callers act on. */
function ghFailure(args: readonly string[], stdout: string, stderr: string, options?: GhCommandOptions): ToolError {
	const message = (stderr || stdout).trim();
	// This message suggests `gh auth login` too, but signing in does not help a checkout hosted elsewhere.
	if (message.includes("point to a known GitHub host")) {
		return new ForgeCliError(
			"No Git remote of this checkout is on a GitHub host that gh knows. For GitHub Enterprise, run `gh auth login --hostname <host>`.",
			"no_repository",
		);
	}
	if (
		message.includes("gh auth login") ||
		message.includes("not logged into any GitHub hosts") ||
		message.includes("could not find any host configurations")
	) {
		return new ForgeCliError("GitHub CLI is not authenticated. Run `gh auth login`.", "signed_out");
	}
	if (
		!options?.repoProvided &&
		(message.includes("not a git repository") ||
			message.includes("no git remotes found") ||
			message.includes("unable to determine current repository"))
	) {
		return new ForgeCliError(
			"GitHub repository context is unavailable. Pass `repo` explicitly or run the tool inside a GitHub checkout.",
			"no_repository",
		);
	}
	// In GitHub Actions gh asks for a token instead of a login, and says how to pass it.
	if (message.includes("set the GH_TOKEN environment variable")) return new ForgeCliError(message, "signed_out");
	// gh's words when an environment variable names a host that no remote is on.
	if (message.includes("none of the git remotes") || message.includes("set the GH_HOST environment variable")) {
		return new ForgeCliError(message, "no_repository");
	}
	return new ToolError(message || `GitHub CLI command failed: gh ${args.join(" ")}`);
}

function describeGitHubApiError(value: unknown): string | undefined {
	if (typeof value === "string") return value.trim() || undefined;
	if (!isRecord(value)) return undefined;
	if (typeof value.message === "string") return value.message.trim() || undefined;

	const resource = typeof value.resource === "string" ? value.resource.trim() : "";
	const field = typeof value.field === "string" ? value.field.trim() : "";
	const target = [resource, field].filter(Boolean).join(".");
	const code = typeof value.code === "string" ? value.code.trim() : "";
	if (target && code) return `${target}: ${code}`;
	return target || code || undefined;
}

function parseGitHubApiErrorMessages(stdout: string): string[] {
	let payload: unknown;
	try {
		payload = JSON.parse(stdout);
	} catch {
		return [];
	}
	if (!isRecord(payload)) return [];

	const messages = new Set<string>();
	const summary = describeGitHubApiError(payload.message);
	if (summary) messages.add(summary);
	if (Array.isArray(payload.errors)) {
		for (const error of payload.errors) {
			const message = describeGitHubApiError(error);
			if (message) messages.add(message);
		}
	}
	return [...messages];
}

function ghJsonFailure(args: readonly string[], stdout: string, stderr: string, options?: GhCommandOptions): ToolError {
	const failure = ghFailure(args, stdout, stderr, options);
	if (failure instanceof ForgeCliError) return failure;
	const details = parseGitHubApiErrorMessages(stdout).filter(message => !failure.message.includes(message));
	if (details.length === 0) return failure;
	return new ToolError(`${failure.message}\nGitHub details:\n${details.map(message => `- ${message}`).join("\n")}`);
}

/** The sanctioned `gh` CLI runner: non-interactive env, bounded capture, deadline. */
export const github = {
	/** Check if the `gh` CLI is installed. */
	available(): boolean {
		return Boolean($which("gh"));
	},

	/** Run a raw `gh` CLI command. Does not throw on non-zero exit. */
	async run(cwd: string, args: string[], signal?: AbortSignal, options?: GhCommandOptions): Promise<ForgeCliResult> {
		const attempt = () => runForgeCli(GH_SPEC, cwd, args, signal, options?.trimOutput !== false);
		const result = await attempt();
		const dropped = result.exitCode !== 0 && DROPPED_CONNECTION.test(result.stderr);
		return dropped && options?.readOnly ? attempt() : result;
	},

	/** Run a read-only `gh` command and parse stdout as JSON. Throws on non-zero exit or invalid JSON. */
	async json<T>(cwd: string, args: string[], signal?: AbortSignal, options?: GhCommandOptions): Promise<T> {
		const result = await github.run(cwd, args, signal, { ...options, readOnly: true });
		if (result.exitCode !== 0) {
			throw ghJsonFailure(args, result.stdout, result.stderr, options);
		}
		if (!result.stdout) throw new ToolError("GitHub CLI returned empty output.");
		try {
			return JSON.parse(result.stdout) as T;
		} catch {
			throw new ToolError("GitHub CLI returned invalid JSON output.");
		}
	},

	/** Run `gh` and return stdout as text. Throws on non-zero exit. */
	async text(cwd: string, args: string[], signal?: AbortSignal, options?: GhCommandOptions): Promise<string> {
		const result = await github.run(cwd, args, signal, options);
		if (result.exitCode !== 0) throw ghFailure(args, result.stdout, result.stderr, options);
		return result.stdout;
	},
};
