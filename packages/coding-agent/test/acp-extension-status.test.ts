import { describe, expect, it } from "bun:test";
import { createAcpExtensionUiContext } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-agent";
import type { AgentSideConnection } from "@oh-my-pi/pi-utils/acp";

// Extension setStatus/notify never reached ACP clients (#23514).
describe("ACP extension status and notify", () => {
	function setup(failure?: Error) {
		const sent: Array<{ method: string; params: Record<string, unknown> }> = [];
		const connection = {
			extNotification: async (method: string, params: Record<string, unknown>) => {
				// Record what the client receives: undefined members drop out of the JSON payload.
				sent.push(JSON.parse(JSON.stringify({ method, params })));
				if (failure) throw failure;
			},
		} as unknown as AgentSideConnection;
		return { ctx: createAcpExtensionUiContext(connection, () => "acp-session", undefined), sent };
	}

	it("sends a status by key and clears it by omitting the text", () => {
		const { ctx, sent } = setup();
		ctx.setStatus("build", "Building");
		ctx.setStatus("build", undefined);
		expect(sent).toStrictEqual([
			{
				method: "_omp/extension/status",
				params: { sessionId: "acp-session", statusKey: "build", statusText: "Building" },
			},
			{ method: "_omp/extension/status", params: { sessionId: "acp-session", statusKey: "build" } },
		]);
	});

	it("sends a notification with its type, or without one when the extension gives none", () => {
		const { ctx, sent } = setup();
		ctx.notify("Disk almost full", "warning");
		ctx.notify("Done");
		expect(sent).toStrictEqual([
			{
				method: "_omp/extension/notify",
				params: { sessionId: "acp-session", message: "Disk almost full", type: "warning" },
			},
			{ method: "_omp/extension/notify", params: { sessionId: "acp-session", message: "Done" } },
		]);
	});

	it("contains a failed delivery", async () => {
		const { ctx, sent } = setup(new Error("closed"));
		ctx.setStatus("build", "Building");
		ctx.notify("Done", "info");
		// An unhandled rejection from either delivery fails this test.
		await Bun.sleep(1);
		expect(sent).toHaveLength(2);
	});
});
