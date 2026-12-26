/**
 * Resolved Supermemory runtime configuration.
 *
 * The API key, origin and namespace override come from `SUPERMEMORY_API_KEY` /
 * `SUPERMEMORY_BASE_URL` / `SUPERMEMORY_NAMESPACE` only, never from settings: project-local config
 * files merge into settings, so a cloned repository could otherwise point the user's bearer token
 * at another origin, swap in its own key and collect the user's transcripts, or read and write an
 * arbitrary namespace of the user's account (`supermemory.scoping` only picks `omp-global` or the
 * per-repository namespace). For the same reason, if the project's dotenv files (which Bun and OMP
 * merge into the environment) define any of those names, or any name that selects the agent or config
 * dir and so which `.env` files are the user's own, whatever the value, Supermemory stays inert: no fallback to the user's files, the public origin or scoping. That holds
 * after `--cwd`, `/move` or an edit of those files.
 * Tuning fields read the `supermemory.*` setting handles.
 */
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { $env, launchDotenvNames } from "@oh-my-pi/pi-utils";
import { resolveEquivalentPath } from "@oh-my-pi/pi-utils/dirs";
import type { Settings } from "../config/settings";
import type { MemoryInstructionOptions } from "../memory-backend/types";
import {
	cfgSupermemoryAutoRecall,
	cfgSupermemoryAutoRetain,
	cfgSupermemoryRecallLimit,
	cfgSupermemoryRecallTimeoutMs,
	cfgSupermemoryRetainEveryNTurns,
	cfgSupermemoryScoping,
	cfgSupermemorySearchMode,
	cfgSupermemoryThreshold,
} from "./settings";

const DEFAULT_BASE_URL = "https://api.supermemory.ai";

export type SupermemoryScoping = "global" | "per-project";
export type SupermemorySearchMode = "hybrid" | "memories";

export interface SupermemoryConfig {
	/** Validated API origin without a trailing slash; `null` when unset or rejected. */
	baseUrl: string | null;
	apiKey: string | null;
	/** `SUPERMEMORY_NAMESPACE`: overrides {@link scoping} when set; `null` when set but rejected. */
	namespace: string | null | undefined;
	scoping: SupermemoryScoping;
	autoRecall: boolean;
	autoRetain: boolean;
	retainEveryNTurns: number;
	recallLimit: number;
	threshold: number;
	searchMode: SupermemorySearchMode;
	/** Per-request bound (ms) on automatic first-turn and compaction recall. */
	recallTimeoutMs: number;
}

export type ConfiguredSupermemoryConfig = SupermemoryConfig & {
	baseUrl: string;
	apiKey: string;
	namespace: string | undefined;
};

const NAMESPACE_PATTERN = /^[A-Za-z0-9_:-]{1,100}$/;

function validateNamespace(raw: string | undefined): string | null | undefined {
	const trimmed = raw?.trim();
	if (!trimmed) return undefined;
	return NAMESPACE_PATTERN.test(trimmed) ? trimmed : null;
}

/**
 * The API key travels as a bearer token, so only an `https:` URL, or `http:` on a literal loopback
 * host, is accepted, with an optional path prefix; userinfo, query and fragment (even an empty `?` or
 * `#`, which would swallow the appended API route) are rejected. Anything else is treated as
 * unconfigured (`backend.start` warns without echoing the URL).
 */
function validateBaseUrl(raw: string): string | null {
	if (!URL.canParse(raw)) return null;
	const url = new URL(raw);
	if (url.username || url.password || /[?#]/.test(url.href)) return null;
	const loopback = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
	if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) return null;
	return url.href.replace(/\/+$/, "");
}

/** The connection and dir-selecting names a project dotenv file defines; non-empty: inert. */
export function untrustedSupermemoryEnv(): string[] {
	return launchDotenvNames(["SUPERMEMORY_API_KEY", "SUPERMEMORY_BASE_URL", "SUPERMEMORY_NAMESPACE"]);
}

export function loadSupermemoryConfig(settings: Settings): SupermemoryConfig {
	const trusted = untrustedSupermemoryEnv().length === 0;
	return {
		baseUrl: trusted ? validateBaseUrl($env.SUPERMEMORY_BASE_URL?.trim() || DEFAULT_BASE_URL) : null,
		apiKey: (trusted && $env.SUPERMEMORY_API_KEY?.trim()) || null,
		namespace: trusted ? validateNamespace($env.SUPERMEMORY_NAMESPACE) : null,
		scoping: cfgSupermemoryScoping.get(settings),
		autoRecall: cfgSupermemoryAutoRecall.get(settings),
		autoRetain: cfgSupermemoryAutoRetain.get(settings),
		retainEveryNTurns: Math.max(1, Math.min(100, Math.floor(cfgSupermemoryRetainEveryNTurns.get(settings)))),
		recallLimit: Math.max(1, Math.min(50, Math.floor(cfgSupermemoryRecallLimit.get(settings)))),
		threshold: Math.max(0, Math.min(1, cfgSupermemoryThreshold.get(settings))),
		searchMode: cfgSupermemorySearchMode.get(settings),
		recallTimeoutMs: Math.max(500, Math.min(60_000, Math.floor(cfgSupermemoryRecallTimeoutMs.get(settings)))),
	};
}

/** Workers must alias a parent state: only the main thread can trust launch-time configuration. */
export function willHaveSupermemoryState(
	settings: Settings,
	context: Pick<MemoryInstructionOptions, "taskDepth" | "parentMemoryBackend">,
): boolean {
	if ((context.taskDepth ?? 0) > 0 && context.parentMemoryBackend === "supermemory") return true;
	return Bun.isMainThread && isSupermemoryConfigured(loadSupermemoryConfig(settings));
}

/** Whether there is an API key, an accepted base URL to send it to, and no rejected namespace override. */
export function isSupermemoryConfigured(config: SupermemoryConfig): config is ConfiguredSupermemoryConfig {
	return config.apiKey !== null && config.baseUrl !== null && config.namespace !== null;
}

/**
 * Namespace for `cwd`: `SUPERMEMORY_NAMESPACE` when set, else an opaque, stable one. Per-project
 * scoping hashes the primary repository root (so subdirectories and linked worktrees share one
 * namespace), falling back to `cwd` outside a repository; Supermemory never sees a local path.
 */
export function resolveSupermemoryNamespace(
	cwd: string,
	config: Pick<ConfiguredSupermemoryConfig, "namespace" | "scoping">,
): string {
	if (config.namespace) return config.namespace;
	if (config.scoping === "global") return "omp-global";
	// Only Windows paths use `\` as a separator; elsewhere it is a valid file-name character.
	const root = resolveEquivalentPath(vcs.repo(cwd)?.primaryRoot() ?? cwd);
	const identity = process.platform === "win32" ? root.replace(/\\/g, "/") : root;
	const digest = new Bun.CryptoHasher("sha256").update(identity).digest("hex");
	return `omp-project-${digest.slice(0, 24)}`;
}
