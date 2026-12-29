/**
 * The `vibe-acp` subprocess and its ACP error grammar, used by the chat host
 * ({@link ./host}) and the `/login vibe-cli` probe.
 */
import { isRecord } from "@oh-my-pi/pi-utils";
import {
	ClientSideConnection,
	ndJsonStream,
	RequestError,
	type RequestPermissionRequest,
	type RequestPermissionResponse,
	type SessionNotification,
} from "@oh-my-pi/pi-utils/acp";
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
	// Built-in tools
	"bash",
	"shell",
	"git_bash*",
	"powershell*",
	"read_file",
	"write_file",
	"edit",
	"grep",
	"task",
	"skill",
	"todo",
	"ask_user_question",
	"cron",
	"web_search",
	"web_fetch",
	// App-server / harness tools
	"unified_harness_scratchpad",
	"search_tool_functions",
	"run_typescript",
	"wait",
	"multi_tool_use.parallel",
	"compact_context",
	"enter_worktree",
	"start_session",
	"list_projects",
	"move_to_project",
	"list_sessions",
	"read_session",
	"send_to_session",
	"request_answer",
	"archive_sessions",
	"restore_sessions",
	"rename_session",
	"mark_sessions_seen",
	"pin_sessions",
	"get_goal",
	"create_goal",
	"update_goal",
	"attach_pull_request",
	"detach_pull_request",
	"set_pr_*",
	// Namespace / connector prefixes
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
 * leaving omp's MCP bridge as the action path. Permission prompts only approve
 * known `mcp_omp.*` calls once (`allow_once`) and cancel everything else.
 */
export function spawnVibeAcp(launch: VibeAcpLaunch): VibeAcpProcess {
	const child = Bun.spawn([launch.binary], {
		cwd: launch.cwd,
		stdin: "pipe",
		stdout: "pipe",
		stderr: "ignore",
		env: buildVibeAcpEnv(Bun.env),
	});
	const announcedHostToolIds = new Set<string>();
	let closed = false;
	const close = () => {
		if (closed) return;
		closed = true;
		announcedHostToolIds.clear();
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
				requestPermission: params => selectVibePermission(params, announcedHostToolIds),
				sessionUpdate: notification => {
					const update = notification.update;
					if (update.sessionUpdate === "tool_call" && isVibeHostToolCall(update)) {
						announcedHostToolIds.add(update.toolCallId);
					}
					launch.onUpdate(notification);
				},
			}),
			ndJsonStream(input, child.stdout),
		);
		return { connection, exited: child.exited, close };
	} catch (error) {
		close();
		throw error;
	}
}

/** Build the subprocess environment that restricts Vibe to omp's MCP bridge and forces per-call permission checks. */
export function buildVibeAcpEnv(
	baseEnv: Readonly<Record<string, string | undefined>>,
): Record<string, string | undefined> {
	return {
		...baseEnv,
		VIBE_ENABLED_TOOLS: JSON.stringify([`${VIBE_MCP_SERVER_NAME}_*`]),
		VIBE_DISABLED_TOOLS: disabledVibeTools(baseEnv.VIBE_DISABLED_TOOLS),
		VIBE_ENABLE_CONNECTORS: "false",
		VIBE_ENABLE_SUBAGENTS: "false",
		VIBE_MANAGED_SHELL_TOOLS_ENABLED: "false",
		VIBE_DEFAULT_APPROVAL_POLICY: "ask",
		VIBE_ENABLE_AUTO_APPROVE: "false",
	};
}

/** True when a Vibe ACP `tool_call` update or permission payload names an `mcp_omp.<tool>` call. */
export function isVibeHostToolCall(update: { title?: string | null; _meta?: Record<string, unknown> | null }): boolean {
	const meta = isRecord(update._meta) ? update._meta : undefined;
	const raw = typeof meta?.tool_name === "string" ? meta.tool_name : (update.title ?? "");
	return VIBE_MCP_TOOL_NAME.test(raw);
}

/** Approve only known `mcp_omp.*` calls once (`allow_once`); never persist `allow_always` or allow native tools. */
export function selectVibePermission(
	params: RequestPermissionRequest,
	announcedHostToolIds: ReadonlySet<string>,
): RequestPermissionResponse {
	const isHostTool = isVibeHostToolCall(params.toolCall) || announcedHostToolIds.has(params.toolCall.toolCallId);
	if (!isHostTool) return { outcome: { outcome: "cancelled" } };
	const option = params.options.find(candidate => candidate.kind === "allow_once");
	return option
		? { outcome: { outcome: "selected", optionId: option.optionId } }
		: { outcome: { outcome: "cancelled" } };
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
