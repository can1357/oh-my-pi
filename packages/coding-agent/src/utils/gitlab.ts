import { $which } from "@oh-my-pi/pi-utils";
import { ToolError } from "../tools/tool-errors";
import { FORGE_NON_INTERACTIVE_ENV, type ForgeCliResult, type ForgeCliSpec, runForgeCli } from "./forge-cli";

/** Options shaping `glab` output handling. */
export interface GlabCommandOptions {
	/** Trim captured output (default true). */
	trimOutput?: boolean;
}

const GLAB_SPEC: ForgeCliSpec = {
	bin: "glab",
	displayName: "GitLab CLI",
	installMessage: "GitLab CLI (glab) is not installed. Install it from https://gitlab.com/gitlab-org/cli.",
	env: { ...FORGE_NON_INTERACTIVE_ENV, GLAB_NO_PROMPT: "1", GLAB_CHECK_UPDATE: "false", NO_COLOR: "1" },
	timeoutMs: 5 * 60 * 1000,
};

const GLAB_AUTH_FAILURE_PATTERN =
	/glab auth login|401 Unauthorized|has not been authenticated|\binvalid_grant\b|\binvalid_token\b|oauth2:\s*"?(?:invalid_grant|invalid_token|unauthorized_client)"?|token is expired/i;
const GLAB_HOST_PATTERN = /^[A-Za-z0-9.-]+(?::\d+)?$/;
const MESSAGE_URL_HOST_PATTERN = /https?:\/\/([A-Za-z0-9.-]+(?::\d+)?)(?:\/|["'\s]|$)/i;
const GLAB_HOST_ENV_KEYS = ["GITLAB_HOST", "GITLAB_URI", "GITLAB_URL", "GL_HOST"] as const;

function normalizeHost(raw: string | undefined): string | undefined {
	const trimmed = raw?.trim();
	if (!trimmed) return undefined;
	let candidate = trimmed;
	if (trimmed.includes("://")) {
		try {
			candidate = new URL(trimmed).host;
		} catch {
			return undefined;
		}
	}
	const lower = candidate.toLowerCase();
	return GLAB_HOST_PATTERN.test(lower) ? lower : undefined;
}

function extractHostFromRepoArg(value: string): string | undefined {
	if (value.includes("://")) return normalizeHost(value);
	const first = value.split("/")[0];
	if (!first || (!first.includes(".") && !first.includes(":") && first.toLowerCase() !== "localhost")) {
		return undefined;
	}
	return normalizeHost(first);
}

function extractGlabHost(args: readonly string[], message: string): string | undefined {
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		if (arg === "--hostname" && i + 1 < args.length) {
			const host = normalizeHost(args[i + 1]);
			if (host) return host;
		} else if (arg.startsWith("--hostname=")) {
			const host = normalizeHost(arg.slice("--hostname=".length));
			if (host) return host;
		}
	}

	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		if ((arg === "-R" || arg === "--repo") && i + 1 < args.length) {
			const host = extractHostFromRepoArg(args[i + 1]!);
			if (host) return host;
		} else if (arg.startsWith("-R=")) {
			const host = extractHostFromRepoArg(arg.slice("-R=".length));
			if (host) return host;
		} else if (arg.startsWith("--repo=")) {
			const host = extractHostFromRepoArg(arg.slice("--repo=".length));
			if (host) return host;
		}
	}

	const urlMatch = MESSAGE_URL_HOST_PATTERN.exec(message);
	if (urlMatch) {
		const host = normalizeHost(urlMatch[1]);
		if (host) return host;
	}

	for (const key of GLAB_HOST_ENV_KEYS) {
		const host = normalizeHost(process.env[key]);
		if (host) return host;
	}

	return undefined;
}

export function formatGlabFailure(args: readonly string[], stdout: string, stderr: string): string {
	const message = (stderr || stdout).trim();
	if (GLAB_AUTH_FAILURE_PATTERN.test(message)) {
		const host = extractGlabHost(args, message);
		if (host) return `GitLab CLI is not authenticated for ${host}. Run \`glab auth login --hostname ${host}\`.`;
		return "GitLab CLI is not authenticated. Run `glab auth login`.";
	}
	if (message) return message;
	return `GitLab CLI command failed: glab ${args.join(" ")}`;
}

/** The sanctioned `glab` CLI runner: non-interactive env, bounded capture, deadline. */
export const gitlab = {
	/** Check if the `glab` CLI is installed. */
	available(): boolean {
		return Boolean($which("glab"));
	},

	/** Run a raw `glab` CLI command. Does not throw on non-zero exit. */
	run(cwd: string, args: string[], signal?: AbortSignal, options?: GlabCommandOptions): Promise<ForgeCliResult> {
		return runForgeCli(GLAB_SPEC, cwd, args, signal, options?.trimOutput !== false);
	},

	/** Run `glab` and parse stdout as JSON. Throws on non-zero exit or invalid JSON. */
	async json<T>(cwd: string, args: string[], signal?: AbortSignal): Promise<T> {
		const result = await gitlab.run(cwd, args, signal);
		if (result.exitCode !== 0) throw new ToolError(formatGlabFailure(args, result.stdout, result.stderr));
		if (!result.stdout) throw new ToolError("GitLab CLI returned empty output.");
		try {
			return JSON.parse(result.stdout) as T;
		} catch {
			throw new ToolError("GitLab CLI returned invalid JSON output.");
		}
	},

	/** Run `glab` and return stdout as text. Throws on non-zero exit. */
	async text(cwd: string, args: string[], signal?: AbortSignal, options?: GlabCommandOptions): Promise<string> {
		const result = await gitlab.run(cwd, args, signal, options);
		if (result.exitCode !== 0) throw new ToolError(formatGlabFailure(args, result.stdout, result.stderr));
		return result.stdout;
	},
};
