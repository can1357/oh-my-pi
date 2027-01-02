import { $env, $which, logger, toError, untilAborted } from "@oh-my-pi/pi-utils";
import { GITLAB_TOKEN_ENV_VARS } from "../tools/github-cache";
import { ToolAbortError, ToolError, throwIfAborted } from "../tools/tool-errors";
import {
	FORGE_NON_INTERACTIVE_ENV,
	ForgeCliError,
	type ForgeCliResult,
	type ForgeCliSpec,
	runForgeCli,
} from "./forge-cli";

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
const GLAB_NO_REPOSITORY_PATTERN =
	/not a git repository|no git remotes|none of the git remotes|no remotes|not a gitlab/i;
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

/** The error for a failed `glab` call, with a code when its output names a reason callers act on. */
export function glabFailure(args: readonly string[], stdout: string, stderr: string): ToolError {
	const message = (stderr || stdout).trim();
	// This message suggests `glab auth login` too, but signing in does not help a checkout hosted elsewhere.
	if (message.includes("point to a known GitLab host")) {
		return new ForgeCliError(
			"No Git remote of this checkout is on a GitLab host that glab knows. For a self-managed host, run `glab auth login --hostname <host>`.",
			"no_repository",
		);
	}
	if (GLAB_AUTH_FAILURE_PATTERN.test(message)) {
		const host = extractGlabHost(args, message);
		return new ForgeCliError(
			host
				? `GitLab CLI is not authenticated for ${host}. Run \`glab auth login --hostname ${host}\`.`
				: "GitLab CLI is not authenticated. Run `glab auth login`.",
			"signed_out",
		);
	}
	if (GLAB_NO_REPOSITORY_PATTERN.test(message)) return new ForgeCliError(message, "no_repository");
	return new ToolError(message || `GitLab CLI command failed: glab ${args.join(" ")}`);
}

/** Refresh glab's OAuth token this long before it expires, so a token handed out is still valid when it is sent. */
const GLAB_OAUTH_REFRESH_MARGIN_MS = 2 * 60 * 1000;
/** Deadline for each `glab config get`; the token refresh keeps glab's own deadline. */
const GLAB_CONFIG_READ_TIMEOUT_MS = 10 * 1000;

/** In-flight glab token lookups by host: concurrent reads share one lookup, so one refresh. */
const glabTokenLookups = new Map<string, Promise<string | undefined>>();

/**
 * glab's login for `host`: its stored token, refreshed first when it is near expiry. glab keeps OAuth logins in the
 * OS keyring and refreshes them only while running an API call, so a token within {@link GLAB_OAUTH_REFRESH_MARGIN_MS}
 * of expiry costs one authenticated `glab api` call. glab itself decides whether that call refreshes: it renews a
 * token that is expired or about to expire (its OAuth library treats a token within seconds of expiry as expired), so
 * a token with a minute left goes out unrefreshed.
 *
 * Never signalled by a caller: GitLab rotates the single-use refresh token before glab stores the new one, so killing
 * glab mid-refresh could invalidate the login. Never rejects: any failure means no token.
 */
async function lookupGlabToken(host: string): Promise<string | undefined> {
	try {
		const cwd = process.cwd();
		const get = async (key: string) => {
			const args = ["config", "get", key, "--host", host];
			const result = await gitlab.run(cwd, args, AbortSignal.timeout(GLAB_CONFIG_READ_TIMEOUT_MS));
			return result.exitCode === 0 ? result.stdout.trim() : "";
		};
		const expiresAt = Date.parse(await get("oauth2_expiry_date"));
		if (Number.isFinite(expiresAt) && expiresAt - Date.now() < GLAB_OAUTH_REFRESH_MARGIN_MS) {
			await gitlab.run(cwd, ["api", "--hostname", host, "version"]);
		}
		return (await get("token")) || undefined;
	} catch (error) {
		logger.debug("glab token lookup failed", { host, error: toError(error).message });
		return undefined;
	}
}

/**
 * A token for calling `host`'s REST API directly (sent as `Authorization: Bearer`): a GitLab token env var, unless a
 * GitLab host env var ({@link GITLAB_HOST_ENV_VARS}) names another host the token belongs to, else glab's own login
 * for `host` (see {@link lookupGlabToken}). `undefined` when there is no login, the lookup fails or
 * takes longer than `timeoutMs`; callers then go out unauthenticated. `signal` cancels only this caller's wait, never
 * a lookup in progress; a cancelled wait throws {@link ToolAbortError}.
 */
export async function resolveGitlabApiToken(
	host: string,
	options: { signal?: AbortSignal; timeoutMs: number },
): Promise<string | undefined> {
	const envHost = gitlabHostFromEnv();
	if (envHost === undefined || envHost === host.toLowerCase()) {
		for (const name of GITLAB_TOKEN_ENV_VARS) {
			const value = $env[name]?.trim();
			if (value) return value;
		}
	}
	const { signal } = options;
	throwIfAborted(signal);
	if (!gitlab.available()) return undefined;
	let lookup = glabTokenLookups.get(host);
	if (!lookup) {
		lookup = lookupGlabToken(host);
		glabTokenLookups.set(host, lookup);
		void lookup.then(() => glabTokenLookups.delete(host));
	}
	const budget = AbortSignal.timeout(options.timeoutMs);
	try {
		return await untilAborted(signal ? AbortSignal.any([signal, budget]) : budget, lookup);
	} catch (error) {
		if (signal?.aborted) throw new ToolAbortError();
		if (budget.aborted) return undefined;
		throw error;
	}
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
		if (result.exitCode !== 0) throw glabFailure(args, result.stdout, result.stderr);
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
		if (result.exitCode !== 0) throw glabFailure(args, result.stdout, result.stderr);
		return result.stdout;
	},
};
