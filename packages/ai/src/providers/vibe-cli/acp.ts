/**
 * The `vibe-acp` subprocess and its ACP error grammar, used by the chat host
 * ({@link ./host}) and the `/login vibe-cli` probe.
 */
import { isRecord } from "@oh-my-pi/pi-utils";
import { ClientSideConnection, ndJsonStream, RequestError, type SessionNotification } from "@oh-my-pi/pi-utils/acp";
import { ProviderHttpError } from "../../error/classes";
import * as AIError from "../../error";

/** MCP server name omp passes to Vibe; Vibe surfaces its tools as `mcp_omp.<name>`. */
export const VIBE_MCP_SERVER_NAME = "omp";
/** Vibe `tool_call` names belonging to the host bridge. */
export const VIBE_MCP_TOOL_NAME = /^mcp_omp\.(.+)$/;

/**
 * Vibe-native tools act inside the Vibe subprocess, outside omp's approval gate and transcript.
 * Vibe 3.2.9 exposes no ACP switch for them, but its config environment disables them here so the
 * loopback MCP bridge is the only way Vibe can read, edit, run commands, or call web/connectors.
 */
const VIBE_DISABLED_NATIVE_TOOLS = [
	"bash",
	"read_file",
	"write_file",
	"edit",
	"skill",
	"todo",
	"cron",
	"web_search",
	"web_fetch",
	"unified_harness_scratchpad",
	"search_tool_functions",
	"run_typescript",
	"wait",
	"multi_tool_use.parallel",
	"file_system.*",
	"process.*",
	"self.*",
	"vibe.*",
	"connector_*",
] as const;

/** Vibe ACP server error codes (see `vibe/acp/exceptions.py`). */
const UNAUTHENTICATED = -32000;
const RATE_LIMITED = -31001;
const CONTEXT_TOO_LONG = -31004;

/** One `vibe-acp` launch. */
export interface VibeAcpLaunch {
	binary: string;
	cwd: string;
	onUpdate(notification: SessionNotification): void;
}

/** A running `vibe-acp`; `close` kills it and is idempotent. */
export interface VibeAcpProcess {
	connection: ClientSideConnection;
	exited: Promise<number>;
	close(): void;
}

/**
 * Spawn `vibe-acp` on the user's `~/.vibe` login with Vibe-native tools disabled,
 * leaving omp's MCP bridge as the action path. Any permission prompt Vibe still
 * sends grants a single call (`allow_once`) instead of a persistent `allow_always` grant.
 */
export function spawnVibeAcp(launch: VibeAcpLaunch): VibeAcpProcess {
	const child = Bun.spawn([launch.binary], {
		cwd: launch.cwd,
		stdin: "pipe",
		stdout: "pipe",
		stderr: "ignore",
		env: { ...Bun.env, VIBE_DISABLED_TOOLS: disabledVibeTools(Bun.env.VIBE_DISABLED_TOOLS) },
	});
	let closed = false;
	const close = () => {
		if (closed) return;
		closed = true;
		child.kill("SIGKILL");
	};
	try {
		const input = new WritableStream<Uint8Array>({
			write: async chunk => {
				child.stdin.write(chunk);
				await child.stdin.flush();
			},
			close: async () => {
				await child.stdin.end();
			},
		});
		const connection = new ClientSideConnection(
			() => ({
				requestPermission: params => {
					const option =
						params.options.find(candidate => candidate.kind === "allow_once") ??
						params.options.find(candidate => candidate.kind === "allow_always");
					return option
						? { outcome: { outcome: "selected", optionId: option.optionId } }
						: { outcome: { outcome: "cancelled" } };
				},
				sessionUpdate: launch.onUpdate,
			}),
			ndJsonStream(input, child.stdout),
		);
		return { connection, exited: child.exited, close };
	} catch (error) {
		close();
		throw error;
	}
}

function disabledVibeTools(existing: string | undefined): string {
	const tools = new Set<string>(VIBE_DISABLED_NATIVE_TOOLS);
	if (existing?.trim()) {
		try {
			const parsed: unknown = JSON.parse(existing);
			if (Array.isArray(parsed)) {
				for (const value of parsed) if (typeof value === "string") tools.add(value);
			}
		} catch {
			// An unreadable user value must not disable our boundary.
		}
	}
	return JSON.stringify([...tools]);
}

/** The 401 that lets omp refresh or report a rejected Vibe sign-in. */
function unauthenticatedError(cause: unknown): ProviderHttpError {
	return new ProviderHttpError("Mistral Vibe CLI is not signed in. Run `vibe --setup`, then /login vibe-cli.", 401, {
		cause,
	});
}

/** The 429 that lets omp rotate credentials or fall back on an exhausted Vibe allowance. */
function rateLimitError(error: RequestError): ProviderHttpError {
	const data = isRecord(error.data) ? error.data : undefined;
	const quota = data?.reason === "usage_limit" || /allowance|quota/i.test(error.message);
	return new ProviderHttpError(`Mistral Vibe CLI rate limited: ${error.message}`, 429, {
		code: quota ? "RESOURCE_EXHAUSTED" : undefined,
		cause: error,
	});
}

/** Translate Vibe's ACP errors into the classes omp's retry, rotation and compaction paths read. */
export function mapVibeError(error: unknown): Error {
	if (error instanceof RequestError) {
		if (error.code === UNAUTHENTICATED) return unauthenticatedError(error);
		if (error.code === RATE_LIMITED) return rateLimitError(error);
		if (error.code === CONTEXT_TOO_LONG) {
			return AIError.attach(new Error(error.message), AIError.create(AIError.Flag.ContextOverflow));
		}
	}
	return error instanceof Error ? error : new Error(String(error));
}

/** Result of Vibe's `_auth/status` ACP extension method. */
export interface VibeAcpAuthStatus {
	authenticated: boolean;
	authState?: string;
	customDomain?: string | null;
	configError?: string | null;
}

function isVibeAuthStatus(value: unknown): value is VibeAcpAuthStatus {
	return isRecord(value) && typeof value.authenticated === "boolean";
}

/**
 * Ask a short-lived `vibe-acp` process whether its local login is usable.
 * Used by `/login vibe-cli` and token refresh; the CLI owns token rotation.
 */
export async function probeVibeAcpAuth(binary: string, signal?: AbortSignal): Promise<VibeAcpAuthStatus> {
	const deadline = AbortSignal.timeout(60_000);
	const active = signal ? AbortSignal.any([signal, deadline]) : deadline;
	const running = spawnVibeAcp({ binary, cwd: process.cwd(), onUpdate: () => {} });
	const abort = () => running.close();
	active.addEventListener("abort", abort, { once: true });
	const untilAborted = <T>(work: Promise<T>): Promise<T> => {
		if (active.aborted) return Promise.reject(active.reason instanceof Error ? active.reason : new Error("Aborted"));
		const stopped = Promise.withResolvers<never>();
		const onAbort = () => stopped.reject(active.reason instanceof Error ? active.reason : new Error("Aborted"));
		active.addEventListener("abort", onAbort, { once: true });
		return Promise.race([work, stopped.promise]).finally(() => active.removeEventListener("abort", onAbort));
	};
	try {
		await untilAborted(
			running.connection.initialize({
				protocolVersion: 1,
				clientCapabilities: {
					fs: { readTextFile: false, writeTextFile: false },
					terminal: false,
					_meta: { "auth-status-cli-oidc": true },
				},
				clientInfo: { name: "omp", title: "omp", version: "1" },
			}),
		);
		const raw = await untilAborted(running.connection.extMethod("auth/status", {}));
		if (!isVibeAuthStatus(raw)) throw new Error("Mistral Vibe CLI returned an unexpected auth status");
		return raw;
	} finally {
		active.removeEventListener("abort", abort);
		running.close();
	}
}
