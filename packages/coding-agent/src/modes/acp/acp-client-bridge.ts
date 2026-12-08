/**
 * ACP-side `ClientBridge` implementation. Wraps `AgentSideConnection` so the
 * `read`/`write`/`bash`/`edit` tools (and the permission gate in
 * `AgentSession`) can route through the client when it advertises the
 * relevant capabilities at `initialize` time.
 */
import { RequestError } from "@oh-my-pi/pi-utils/acp";
import type {
	PermissionOption as AcpPermissionOption,
	TerminalHandle as AcpTerminalHandle,
	AgentSideConnection,
	ClientCapabilities,
	RequestPermissionRequest,
	RequestPermissionResponse,
	ToolCallUpdate,
} from "@oh-my-pi/pi-utils/acp";
import type {
	ClientBridge,
	ClientBridgeCapabilities,
	ClientBridgeCreateTerminalParams,
	ClientBridgePermissionOption,
	ClientBridgePermissionOutcome,
	ClientBridgePermissionToolCall,
	ClientBridgeTerminalHandle,
} from "../../session/client-bridge";

export function createAcpClientBridge(
	connection: AgentSideConnection,
	sessionId: string,
	clientCapabilities: ClientCapabilities | undefined,
): ClientBridge {
	const capabilities: ClientBridgeCapabilities = {
		readTextFile: clientCapabilities?.fs?.readTextFile === true,
		writeTextFile: clientCapabilities?.fs?.writeTextFile === true,
		terminal: clientCapabilities?.terminal === true,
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

	if (capabilities.terminal) {
		bridge.createTerminal = (params: ClientBridgeCreateTerminalParams) =>
			createTerminalHandle(connection, sessionId, params);
	}

	bridge.requestPermission = (toolCall, options, signal, steeringSignal, onRequestOpened) =>
		requestPermission(connection, sessionId, toolCall, options, signal, steeringSignal, onRequestOpened);

	return bridge;
}

async function createTerminalHandle(
	connection: AgentSideConnection,
	sessionId: string,
	params: ClientBridgeCreateTerminalParams,
): Promise<ClientBridgeTerminalHandle> {
	const handle = await connection.createTerminal({
		sessionId,
		command: params.command,
		...(params.args ? { args: params.args } : {}),
		...(params.env ? { env: params.env } : {}),
		...(params.cwd ? { cwd: params.cwd } : {}),
		...(typeof params.outputByteLimit === "number" ? { outputByteLimit: params.outputByteLimit } : {}),
	});
	return wrapTerminalHandle(handle);
}

function wrapTerminalHandle(handle: AcpTerminalHandle): ClientBridgeTerminalHandle {
	return {
		terminalId: handle.id,
		async currentOutput() {
			const out = await handle.currentOutput();
			return {
				output: out.output,
				truncated: out.truncated,
				exitStatus: out.exitStatus ?? null,
			};
		},
		async waitForExit() {
			const status = await handle.waitForExit();
			return { exitCode: status.exitCode ?? null, signal: status.signal ?? null };
		},
		async kill() {
			await handle.kill();
		},
		async release() {
			await handle.release();
		},
	};
}

async function requestPermission(
	connection: AgentSideConnection,
	sessionId: string,
	toolCall: ClientBridgePermissionToolCall,
	options: ClientBridgePermissionOption[],
	signal: AbortSignal | undefined,
	steeringSignal: AbortSignal | undefined,
	onRequestOpened: (() => void) | undefined,
): Promise<ClientBridgePermissionOutcome> {
	const update: ToolCallUpdate = {
		toolCallId: toolCall.toolCallId,
		...(toolCall.title !== undefined ? { title: toolCall.title } : {}),
		...(toolCall.kind ? { kind: toolCall.kind as ToolCallUpdate["kind"] } : {}),
		...(toolCall.status ? { status: toolCall.status as ToolCallUpdate["status"] } : {}),
		...(toolCall.rawInput !== undefined ? { rawInput: toolCall.rawInput } : {}),
		...(toolCall._meta !== undefined ? { _meta: toolCall._meta } : {}),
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
	// Either a hard turn abort or a superseding user steer cancels the wire dialog.
	const cancellationSignal =
		signal && steeringSignal ? AbortSignal.any([signal, steeringSignal]) : (signal ?? steeringSignal);
	const { promise, cancel } = connection.requestPermissionWithCancel(request);
	onRequestOpened?.();
	if (!cancellationSignal) {
		const response = await promise;
		return permissionOutcomeFromResponse(response, options);
	}
	if (cancellationSignal.aborted) {
		cancel();
		// `cancel()` rejects the wire promise (RequestError.requestCancelled)
		// that nothing else will observe on this early-exit path; keep it
		// handled so the rejection cannot take down the process.
		void promise.catch(() => undefined);
		return { outcome: "cancelled" };
	}
	const cancelled = Promise.withResolvers<void>();
	const onCancel = () => {
		cancel();
		cancelled.resolve();
	};
	cancellationSignal.addEventListener("abort", onCancel, { once: true });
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
		cancellationSignal.removeEventListener("abort", onCancel);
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
