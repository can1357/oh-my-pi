import { describe, expect, it } from "bun:test";
import { createAcpExtensionUiContext } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-agent";
import type { AgentSideConnection } from "@oh-my-pi/pi-utils/acp";

// Extension setStatus/notify never reached ACP clients (#23514).
describe("ACP extension status and notify", () => {
	function setup() {
		const sent: Array<{ method: string; params: Record<string, unknown> }> = [];
		const connection = {} as unknown as AgentSideConnection;
		const ctx = createAcpExtensionUiContext(
			connection,
			() => "acp-session",
			undefined,
			notification => {
				// Record what the client receives: undefined members drop out of the JSON payload.
				sent.push(JSON.parse(JSON.stringify(notification)));
			},
		);
		return { ctx, sent };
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

	it("strips ANSI escape sequences from statusText and message", () => {
		const { ctx, sent } = setup();
		ctx.setStatus("build", "\u001b[38;2;254;188;56mPonytail\u001b[39m");
		ctx.notify("\u001b[31mBuild failed\u001b[39m", "error");
		expect(sent).toStrictEqual([
			{
				method: "_omp/extension/status",
				params: { sessionId: "acp-session", statusKey: "build", statusText: "Ponytail" },
			},
			{
				method: "_omp/extension/notify",
				params: { sessionId: "acp-session", message: "Build failed", type: "error" },
			},
		]);
	});
});
