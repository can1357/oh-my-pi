/**
 * One scoped ACP conversation over an already-open transport:
 * initialize → session/new → session/set_config_option(model) →
 * session/prompt → session/close. Client callbacks stay inside the
 * workspace and answer permissions conservatively.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
	type Client,
	ClientSideConnection,
	type InitializeResponse,
	PROTOCOL_VERSION,
	type ReadTextFileRequest,
	type ReadTextFileResponse,
	type RequestPermissionRequest,
	type RequestPermissionResponse,
	RequestError,
	type SessionNotification,
	type StopReason,
	type Stream,
	type ToolKind,
	type Usage,
	type WriteTextFileRequest,
} from "@oh-my-pi/pi-utils/acp";
import type { SessionConfigOption } from "@oh-my-pi/pi-utils/acp";
import { briefLine, errorLine, redact } from "./redact";
import {
	assertCompatible,
	CLIENT_INFO,
	clientCapabilities,
	currentModel,
	decidePermission,
	type ModelSelection,
	selectModel,
} from "./policy";
import { isErrno, ScopeError, resolveReadPath, resolveWritePath } from "./scope";

/** ACP `auth_required` / Vibe `UNAUTHENTICATED`. */
const AUTH_REQUIRED = -32000;

/** Inputs for {@link runSession}. */
export interface SessionOptions {
	/** Real path of the workspace root; also the session cwd. */
	root: string;
	prompt: string;
	/** Model to request; undefined keeps the agent's configured model. */
	model?: string;
	allowWrite: boolean;
	signal?: AbortSignal;
	/** Receives brief, redacted status lines (verbose mode). */
	status?: (line: string) => void;
	/** Wait for this model's option to arrive when catalog misses it initially; default 10 s. */
	modelSelectionTimeoutMs?: number;
}

/** A tool call the agent announced. */
export interface ToolCallRecord {
	toolCallId: string;
	title?: string;
	kind?: ToolKind;
	status?: string;
	locations: string[];
}

/** How a permission request was answered. */
export interface PermissionRecord {
	toolCallId: string;
	kind?: ToolKind;
	decision: "allow_once" | "reject_once" | "cancelled";
	optionId?: string;
	reason: string;
}

/** A client file operation the agent asked for. */
export interface FsRecord {
	op: "read" | "write";
	path: string;
	allowed: boolean;
	reason?: string;
}

/** Model handling for the run report; `not-reached` means the run failed before a session existed. */
export type ModelReport = { requested?: string; current?: string } & (
	| ModelSelection
	| { status: "not-requested" | "not-reached" }
);

/** Structured, credential-free outcome of a run. */
export interface SessionResult {
	ok: boolean;
	timedOut: boolean;
	protocolVersion?: number;
	agent?: { name: string; version: string };
	sessionId?: string;
	model: ModelReport;
	stopReason?: StopReason;
	text: string;
	thoughtChunks: number;
	toolCalls: ToolCallRecord[];
	permissions: PermissionRecord[];
	fs: FsRecord[];
	refused: Array<{ method: string; reason: string }>;
	usage?: Usage;
	context?: { used: number; size: number };
	error?: string;
}

class Aborted extends Error {
	override name = "Aborted";
}

/** Runs one prompt; never throws — failures land in `result.error`. */
export async function runSession(stream: Stream, options: SessionOptions): Promise<SessionResult> {
	const status = (line: string) => options.status?.(briefLine(line));
	const result: SessionResult = {
		ok: false,
		timedOut: false,
		model:
			options.model === undefined
				? { status: "not-requested" }
				: { requested: options.model, status: "not-reached" },
		text: "",
		thoughtChunks: 0,
		toolCalls: [],
		permissions: [],
		fs: [],
		refused: [],
	};
	const toolCalls = new Map<string, ToolCallRecord>();
	let sessionId: string | undefined;
	let configOptions: SessionConfigOption[] | null | undefined;
	const catalog = Promise.withResolvers<void>();
	const text: string[] = [];

	const ownSession = (id: string) => sessionId !== undefined && id === sessionId;

	const client: Client = {
		sessionUpdate(notification: SessionNotification) {
			if (!ownSession(notification.sessionId)) return;
			const update = notification.update;
			switch (update.sessionUpdate) {
				case "agent_message_chunk":
					if (update.content.type === "text") text.push(update.content.text);
					return;
				case "agent_thought_chunk":
					result.thoughtChunks++;
					return;
				case "tool_call":
				case "tool_call_update": {
					const record = toolCalls.get(update.toolCallId) ?? { toolCallId: update.toolCallId, locations: [] };
					if (update.title) record.title = briefLine(update.title, 160);
					if (update.kind) record.kind = update.kind;
					if (update.status) record.status = update.status;
					if (update.locations) record.locations = update.locations.map(location => location.path);
					toolCalls.set(update.toolCallId, record);
					return;
				}
				case "config_option_update":
					configOptions = update.configOptions;
					result.model.current = currentModel(configOptions) ?? result.model.current;
					catalog.resolve();
					return;
				case "usage_update":
					result.context = { used: update.used, size: update.size };
					return;
				default:
					return;
			}
		},
		requestPermission(request: RequestPermissionRequest): RequestPermissionResponse {
			const known = toolCalls.get(request.toolCall.toolCallId);
			const kind = request.toolCall.kind ?? known?.kind;
			const locations = request.toolCall.locations?.map(location => location.path) ?? known?.locations ?? [];
			const decision = ownSession(request.sessionId)
				? decidePermission(request.options, { kind, locations, root: options.root, allowWrite: options.allowWrite })
				: { outcome: { outcome: "cancelled" as const }, decision: "cancelled" as const, reason: "foreign session" };
			result.permissions.push({
				toolCallId: request.toolCall.toolCallId,
				kind: kind ?? undefined,
				decision: decision.decision,
				optionId: decision.outcome.outcome === "selected" ? decision.outcome.optionId : undefined,
				reason: decision.reason,
			});
			status(`permission ${decision.decision} kind=${kind ?? "unknown"}: ${decision.reason}`);
			return { outcome: decision.outcome };
		},
		async readTextFile(request: ReadTextFileRequest): Promise<ReadTextFileResponse> {
			if (!ownSession(request.sessionId)) throw RequestError.invalidParams(undefined, "unknown session");
			let target: string;
			try {
				target = await resolveReadPath(options.root, request.path);
			} catch (error) {
				throw fsRefusal(result, "read", request.path, error);
			}
			const content = sliceLines(await fs.readFile(target, "utf8"), request.line, request.limit);
			result.fs.push({ op: "read", path: path.relative(options.root, target) || ".", allowed: true });
			return { content };
		},
		async writeTextFile(request: WriteTextFileRequest): Promise<Record<string, never>> {
			if (!ownSession(request.sessionId)) throw RequestError.invalidParams(undefined, "unknown session");
			let target: string;
			try {
				if (!options.allowWrite) throw new ScopeError("writes are disabled for this run (--allow-write)");
				target = await resolveWritePath(options.root, request.path);
			} catch (error) {
				throw fsRefusal(result, "write", request.path, error);
			}
			await fs.mkdir(path.dirname(target), { recursive: true });
			const handle = await fs.open(
				target,
				fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_NOFOLLOW,
				0o644,
			);
			try {
				await handle.writeFile(request.content, "utf8");
			} finally {
				await handle.close();
			}
			result.fs.push({ op: "write", path: path.relative(options.root, target) || ".", allowed: true });
			return {};
		},
		createTerminal(): never {
			const reason = "this client provides no terminals";
			result.refused.push({ method: "terminal/create", reason });
			status(`refused terminal/create: ${reason}`);
			throw new RequestError(-32601, `terminal/create refused: ${reason}`);
		},
		extNotification(method: string) {
			status(`ext notification ${method}`);
		},
	};

	const connection = new ClientSideConnection(() => client, stream);
	const aborted = abortPromise(options.signal);
	const step = <T>(promise: Promise<T>) => Promise.race([promise, aborted]);

	try {
		const init: InitializeResponse = await step(
			connection.initialize({
				protocolVersion: PROTOCOL_VERSION,
				clientCapabilities: clientCapabilities(),
				clientInfo: CLIENT_INFO,
			}),
		);
		assertCompatible(init);
		result.protocolVersion = init.protocolVersion;
		if (init.agentInfo) result.agent = { name: init.agentInfo.name, version: init.agentInfo.version };
		status(
			`initialized ${init.agentInfo?.name ?? "agent"} ${init.agentInfo?.version ?? ""} protocol=${init.protocolVersion}`,
		);

		const session = await step(connection.newSession({ cwd: options.root, mcpServers: [] }));
		sessionId = session.sessionId;
		result.sessionId = session.sessionId;
		result.model.current = currentModel(session.configOptions);
		status(`session created model=${result.model.current ?? "unknown"}`);

		if (options.model !== undefined) {
			let selection = selectModel(session.configOptions, options.model);
			if (selection.status === "unavailable" || selection.status === "ambiguous") {
				const observed = await step(
					Promise.race([
						catalog.promise.then(() => configOptions),
						Bun.sleep(options.modelSelectionTimeoutMs ?? 10_000).then(() => undefined),
					]),
				);
				selection = selectModel(observed ?? session.configOptions, options.model);
			}
			Object.assign(result.model, selection);
			if (selection.status === "unavailable" || selection.status === "ambiguous") {
				throw new Error(`model ${options.model} is ${selection.status}; refusing to prompt another model`);
			}
			if (selection.status === "set") {
				const response = await step(
					connection.setSessionConfigOption({
						sessionId: session.sessionId,
						configId: "model",
						value: selection.value,
					}),
				);
				result.model.current = currentModel(response.configOptions);
				if (result.model.current !== selection.value) {
					throw new Error(`agent kept model ${result.model.current ?? "unknown"} after set to ${selection.value}`);
				}
			}
			status(`model ${selection.status} ${result.model.current ?? ""}`);
		}

		const response = await step(
			connection.prompt({ sessionId: session.sessionId, prompt: [{ type: "text", text: options.prompt }] }),
		);
		result.stopReason = response.stopReason;
		if (response.usage) result.usage = response.usage;
		result.ok = response.stopReason === "end_turn";
		status(`prompt finished stop=${response.stopReason}`);

		if (supportsSessionClose(init)) {
			await step(connection.closeSession({ sessionId: session.sessionId }));
			status("session closed");
		}
	} catch (error) {
		result.ok = false;
		if (error instanceof Aborted) {
			result.timedOut = true;
			result.error = error.message;
			if (sessionId !== undefined) void connection.cancel({ sessionId }).catch(() => undefined);
		} else if (error instanceof RequestError && error.code === AUTH_REQUIRED) {
			result.error = `agent requires authentication (${errorLine(error)}); this runner never authenticates — launch it through the prepared credential wrapper`;
		} else {
			result.error = errorLine(error);
		}
		status(`error: ${result.error}`);
	}
	result.text = redact(text.join(""));
	result.toolCalls = [...toolCalls.values()];
	return result;
}

function fsRefusal(result: SessionResult, op: "read" | "write", requested: string, error: unknown): RequestError {
	const reason = errorLine(error);
	result.fs.push({ op, path: briefLine(requested, 200), allowed: false, reason });
	if (isErrno(error, "ENOENT")) return RequestError.resourceNotFound(requested);
	if (error instanceof ScopeError) return RequestError.invalidParams({ path: requested }, reason);
	return RequestError.internalError(undefined, reason);
}

/** ACP `line` is 1-based; `limit` caps the number of lines returned. */
export function sliceLines(content: string, line: number | null | undefined, limit: number | null | undefined): string {
	if (!line && !limit) return content;
	const lines = content.split("\n");
	const start = Math.max(0, (line ?? 1) - 1);
	const end = limit ? start + limit : lines.length;
	return lines.slice(start, end).join("\n");
}

function supportsSessionClose(init: InitializeResponse): boolean {
	const session = init.agentCapabilities?.sessionCapabilities;
	return typeof session === "object" && session !== null && "close" in session && session.close != null;
}

function abortPromise(signal: AbortSignal | undefined): Promise<never> {
	const { promise, reject } = Promise.withResolvers<never>();
	// Settled after the run on a late abort; nothing awaits it then.
	promise.catch(() => undefined);
	if (!signal) return promise;
	const fail = () => reject(new Aborted(signal.reason instanceof Error ? signal.reason.message : "run aborted"));
	if (signal.aborted) fail();
	else signal.addEventListener("abort", fail, { once: true });
	return promise;
}
