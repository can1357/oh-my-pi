/**
 * ACP-side `ClientBridge` implementation. Wraps `AgentSideConnection` so the
 * `read`/`write`/`edit` tools (and the permission gate in
 * `AgentSession`) can route through the client when it advertises the
 * relevant capabilities at `initialize` time.
 */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { logger } from "@oh-my-pi/pi-utils";
import { RequestError } from "@oh-my-pi/pi-utils/acp";
import type {
	PermissionOption as AcpPermissionOption,
	AgentSideConnection,
	ClientCapabilities,
	RequestPermissionRequest,
	RequestPermissionResponse,
	ToolCallUpdate,
} from "@oh-my-pi/pi-utils/acp";
import type {
	ClientBridge,
	ClientBridgeCapabilities,
	ClientBridgePermissionOption,
	ClientBridgePermissionOutcome,
	ClientBridgePermissionToolCall,
} from "../../session/client-bridge";

/** Longest wait for the client to read the probe file back. */
const PROBE_TIMEOUT_MS = 5000;

/**
 * Whether the client reads the same disk as omp: it must return the random content of a file omp just
 * wrote to `cwd`. Matching paths or contents prove nothing, since both machines may hold a checkout.
 */
async function probeSharedFilesystem(
	connection: AgentSideConnection,
	sessionId: string,
	cwd: string,
): Promise<boolean> {
	const file = path.join(cwd, `.omp-probe-${crypto.randomUUID()}`);
	const token = crypto.randomUUID();
	try {
		await fs.writeFile(file, token, { flag: "wx" });
	} catch (error) {
		// Nothing proves the disks match, and omp's own reads and writes are right either way.
		logger.debug("ACP filesystem probe not written; using omp's own disk", { cwd, error });
		return false;
	}
	let seen: string | undefined;
	try {
		const read = connection.readTextFile({ sessionId, path: file }).then(
			response => response.content,
			() => undefined,
		);
		seen = await Promise.race([read, Bun.sleep(PROBE_TIMEOUT_MS).then(() => undefined)]);
	} finally {
		await fs.rm(file, { force: true });
	}
	if (seen?.trim() === token) return true;
	logger.warn("ACP client does not see omp's files; using omp's own disk", { cwd });
	await connection.sessionUpdate({
		sessionId,
		update: {
			sessionUpdate: "agent_message_chunk",
			_meta: { notice: "warning" },
			messageId: crypto.randomUUID(),
			content: {
				type: "text",
				text: `Your editor can't see the files omp works on in ${cwd} on ${os.hostname()}, so omp reads and writes them there directly. If omp runs on another machine, open that folder as a remote project in your editor to see its changes.\n\n`,
			},
		},
	});
	return false;
}

export function createAcpClientBridge(
	connection: AgentSideConnection,
	sessionId: string,
	clientCapabilities: ClientCapabilities | undefined,
	getCwd: () => string,
): ClientBridge {
	const capabilities: ClientBridgeCapabilities = {
		readTextFile: clientCapabilities?.fs?.readTextFile === true,
		writeTextFile: clientCapabilities?.fs?.writeTextFile === true,
		// Permission requests are always usable on the connection; gating is
		// the agent's policy choice rather than a client capability.
		requestPermission: true,
	};

	const bridge: ClientBridge = {
		capabilities,
		deferAgentInitiatedTurns: true,
		finishPermissionToolCall: (toolCallId, status) =>
			connection.sessionUpdate({ sessionId, update: { sessionUpdate: "tool_call_update", toolCallId, status } }),
	};

	if (capabilities.readTextFile) {
		// Asked before the first routed file call, then fixed for the session: the machines do not change.
		let shared: Promise<boolean> | undefined;
		bridge.sharesFilesystem = () => (shared ??= probeSharedFilesystem(connection, sessionId, getCwd()));
		bridge.readTextFile = async params => {
			const response = await connection.readTextFile({
				sessionId,
				path: params.path,
				...(typeof params.line === "number" ? { line: params.line } : {}),
				...(typeof params.limit === "number" ? { limit: params.limit } : {}),
			});
			return response.content;
		};
	}

	if (capabilities.writeTextFile) {
		bridge.writeTextFile = async params => {
			await connection.writeTextFile({
				sessionId,
				path: params.path,
				content: params.content,
			});
		};
	}

	bridge.requestPermission = (toolCall, options, signal) =>
		requestPermission(connection, sessionId, toolCall, options, signal);

	return bridge;
}

async function requestPermission(
	connection: AgentSideConnection,
	sessionId: string,
	toolCall: ClientBridgePermissionToolCall,
	options: ClientBridgePermissionOption[],
	signal: AbortSignal | undefined,
): Promise<ClientBridgePermissionOutcome> {
	const update: ToolCallUpdate = {
		toolCallId: toolCall.toolCallId,
		...(toolCall.title !== undefined ? { title: toolCall.title } : {}),
		...(toolCall.kind ? { kind: toolCall.kind as ToolCallUpdate["kind"] } : {}),
		...(toolCall.status ? { status: toolCall.status as ToolCallUpdate["status"] } : {}),
		...(toolCall.rawInput !== undefined ? { rawInput: toolCall.rawInput } : {}),
		...(toolCall.content ? { content: toolCall.content as ToolCallUpdate["content"] } : {}),
		...(toolCall.locations ? { locations: toolCall.locations } : {}),
	};
	const acpOptions: AcpPermissionOption[] = options.map(option => ({
		optionId: option.optionId,
		name: option.name,
		kind: option.kind,
	}));
	const request: RequestPermissionRequest = {
		sessionId,
		toolCall: update,
		options: acpOptions,
	};
	if (signal?.aborted) {
		return { outcome: "cancelled" };
	}
	const { promise, cancel } = connection.requestPermissionWithCancel(request);
	if (!signal) {
		const response = await promise;
		return permissionOutcomeFromResponse(response, options);
	}
	const cancelled = Promise.withResolvers<void>();
	const onCancel = () => {
		cancel();
		cancelled.resolve();
	};
	signal.addEventListener("abort", onCancel, { once: true });
	try {
		const winner = await Promise.race([
			promise.then(
				response => ({ kind: "response" as const, response }),
				error =>
					// `cancel()` rejects the wire promise with
					// request-cancelled; that rejection means the dialog was
					// cancelled, not that the transport failed.
					error instanceof RequestError && error.code === -32800
						? { kind: "cancelled" as const }
						: { kind: "error" as const, error },
			),
			cancelled.promise.then(() => ({ kind: "cancelled" as const })),
		]);
		if (winner.kind === "cancelled") {
			return { outcome: "cancelled" };
		}
		if (winner.kind === "error") {
			throw winner.error;
		}
		return permissionOutcomeFromResponse(winner.response, options);
	} finally {
		signal.removeEventListener("abort", onCancel);
	}
}

function permissionOutcomeFromResponse(
	response: RequestPermissionResponse,
	options: ClientBridgePermissionOption[],
): ClientBridgePermissionOutcome {
	const outcome = response.outcome;
	if (outcome.outcome === "cancelled") {
		return { outcome: "cancelled" };
	}
	const matched = options.find(option => option.optionId === outcome.optionId);
	return {
		outcome: "selected",
		optionId: outcome.optionId,
		...(matched ? { kind: matched.kind } : {}),
	};
}
