import { expect, it } from "bun:test";
import { createAcpClientBridge } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-client-bridge";
import {
	RequestError,
	type AgentSideConnection,
	type RequestPermissionRequest,
	type RequestPermissionResponse,
} from "@oh-my-pi/pi-utils/acp";

it("cancels an ACP permission request on abort and preserves the pending tool-call wire fields", async () => {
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
	const bridge = createAcpClientBridge(connection, "session-1", {}, () => process.cwd());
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
		requestPermission({ ...toolCall, toolName: "bash", content: [...toolCall.content] }, options, signal);
	const abort = new AbortController();

	const pending = ask(abort.signal);
	expect(requests.at(-1)?.toolCall).toMatchObject(toolCall);
	abort.abort();
	await expect(pending).resolves.toEqual({ outcome: "cancelled" });
	expect(cancellations).toBe(1);
	// An already-aborted signal never opens a request on the wire.
	await expect(ask(abort.signal)).resolves.toEqual({ outcome: "cancelled" });
	expect(requests).toHaveLength(1);

	answer = { outcome: { outcome: "selected", optionId: "allow_once" } };
	await expect(ask()).resolves.toEqual({ outcome: "selected", optionId: "allow_once", kind: "allow_once" });
	const sparse = { toolCallId: "write-1", status: "pending" as const, rawInput: { path: "test.txt" } };
	await requestPermission(sparse, options);
	expect(requests.at(-1)?.toolCall).toEqual(sparse);
});
