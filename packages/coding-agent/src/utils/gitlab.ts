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
	/glab auth login|401 Unauthorized|has not been authenticated|oauth2:\s*"?(?:invalid_grant|invalid_token|unauthorized_client)"?|"(?:error|code)"\s*:\s*"?(?:invalid_grant|invalid_token|unauthorized_client)"?|token is expired/i;
/** A GitLab host with optional port; rejects userinfo, paths, and control characters. */
export const GITLAB_HOST_PATTERN = /^[A-Za-z0-9.-]+(?::\d+)?$/;
const MESSAGE_URL_HOST_PATTERN = /https?:\/\/([A-Za-z0-9.-]+(?::\d+)?)(?:\/|["'\s]|$)/i;
/** Env vars checked in order when resolving a default GitLab host. */
export const GITLAB_HOST_ENV_VARS = ["GITLAB_HOST", "GITLAB_URI", "GITLAB_URL", "GL_HOST"] as const;

/** Whether the first segment of a `[host/]group/project` ref names a host (dotted, ported, or `localhost`). */
export function isGitlabHostSegment(segment: string): boolean {
	return segment.includes(".") || segment.includes(":") || segment === "localhost";
}

/** Parse a bare host or URL into a normalized lowercase host[:port], rejecting userinfo and malformed hosts. */
export function parseGitlabHostValue(raw: string | undefined): string | undefined {
	const trimmed = raw?.trim();
	if (!trimmed) return undefined;
	try {
		const parsed = new URL(trimmed.includes("://") ? trimmed : `https://${trimmed}`);
		if (parsed.username || parsed.password) return undefined;
		return GITLAB_HOST_PATTERN.test(parsed.host) ? parsed.host.toLowerCase() : undefined;
	} catch {
		return undefined;
	}
}

/** Resolve the configured GitLab host from `GITLAB_HOST` / `GITLAB_URI` / `GITLAB_URL` / `GL_HOST`. */
export function gitlabHostFromEnv(): string | undefined {
	for (const key of GITLAB_HOST_ENV_VARS) {
		const host = parseGitlabHostValue(process.env[key]);
		if (host) return host;
	}
	return undefined;
}

function extractHostFromRepoArg(value: string): string | undefined {
	if (value.includes("://")) return parseGitlabHostValue(value);
	const first = value.split("/")[0];
	if (!first || !isGitlabHostSegment(first.toLowerCase())) {
		return undefined;
	}
	return parseGitlabHostValue(first);
}

function extractGlabHost(args: readonly string[], message: string): string | undefined {
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		if (arg === "--hostname" && i + 1 < args.length) {
			const host = parseGitlabHostValue(args[i + 1]);
			if (host) return host;
		} else if (arg.startsWith("--hostname=")) {
			const host = parseGitlabHostValue(arg.slice("--hostname=".length));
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
		const host = parseGitlabHostValue(urlMatch[1]);
		if (host) return host;
	}

	return gitlabHostFromEnv();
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
