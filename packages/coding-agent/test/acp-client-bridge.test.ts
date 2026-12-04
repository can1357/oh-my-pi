import { expect, it } from "bun:test";
import { createAcpClientBridge } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-client-bridge";
import {
	RequestError,
	type AgentSideConnection,
	type RequestPermissionRequest,
	type RequestPermissionResponse,
} from "@oh-my-pi/pi-utils/acp";

it("cancels an ACP permission request on steer and preserves the pending tool-call wire fields", async () => {
	const requests: RequestPermissionRequest[] = [];
	let cancellations = 0;
	let answer: RequestPermissionResponse | undefined = undefined;
	const connection = {
		requestPermissionWithCancel(params: RequestPermissionRequest) {
			requests.push(params);
			const wire = Promise.withResolvers<RequestPermissionResponse>();
			if (answer) wire.resolve(answer);
			return {
				promise: wire.promise,
				cancel() {
					cancellations++;
					wire.reject(RequestError.requestCancelled());
				},
			};
		},
	} as unknown as AgentSideConnection;
	const bridge = createAcpClientBridge(connection, "session-1", {});
	const { requestPermission } = bridge;
	if (!requestPermission) throw new Error("Missing ACP permission bridge");
	const toolCall = {
		toolCallId: "call-1",
		title: "echo hi",
		kind: "execute",
		status: "pending",
		rawInput: { command: "echo hi" },
		content: [{ type: "content", content: { type: "text", text: "$ echo hi" } }],
	} as const;
	const options = [{ optionId: "allow_once", name: "Allow once", kind: "allow_once" as const }];
	const ask = (signal?: AbortSignal) =>
		requestPermission({ ...toolCall, toolName: "bash", content: [...toolCall.content] }, options, undefined, signal);
	const steer = new AbortController();

	const pending = ask(steer.signal);
	expect(requests.at(-1)?.toolCall).toMatchObject(toolCall);
	steer.abort();
	await expect(pending).resolves.toEqual({ outcome: "cancelled" });
	expect(cancellations).toBe(1);
	await expect(ask(steer.signal)).resolves.toEqual({ outcome: "cancelled" });
	expect(cancellations).toBe(2);

	const hardAbort = new AbortController();
	const hardPending = requestPermission(
		{ ...toolCall, toolName: "bash", content: [...toolCall.content] },
		options,
		hardAbort.signal,
	);
	hardAbort.abort();
	await expect(hardPending).resolves.toEqual({ outcome: "cancelled" });
	expect(cancellations).toBe(3);

	answer = { outcome: { outcome: "selected", optionId: "allow_once" } };
	await expect(ask()).resolves.toEqual({ outcome: "selected", optionId: "allow_once", kind: "allow_once" });
	const sparse = { toolCallId: "write-1", status: "pending" as const, rawInput: { path: "test.txt" } };
	await requestPermission(sparse, options);
	expect(requests.at(-1)?.toolCall).toEqual(sparse);
	let opened = 0;
	const alreadyAborted = new AbortController();
	alreadyAborted.abort();
	await requestPermission(sparse, options, alreadyAborted.signal, undefined, () => opened++);
	expect(opened).toBe(0);
	await requestPermission(sparse, options, undefined, undefined, () => opened++);
	expect(opened).toBe(1);
});

it("finishes permission-only calls without exposing their output", async () => {
	const updates: unknown[] = [];
	const connection = {
		sessionUpdate: async (value: unknown) => {
			updates.push(value);
		},
	} as unknown as AgentSideConnection;
	const bridge = createAcpClientBridge(connection, "session-1", {});
	await bridge.finishPermissionToolCall!("nested", "completed");
	await bridge.finishPermissionToolCall!("hidden", "failed");
	expect(updates).toEqual([
		{
			sessionId: "session-1",
			update: { sessionUpdate: "tool_call_update", toolCallId: "nested", status: "completed" },
		},
		{ sessionId: "session-1", update: { sessionUpdate: "tool_call_update", toolCallId: "hidden", status: "failed" } },
	]);
});
