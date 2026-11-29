import { describe, expect, it } from "bun:test";
import type { Context } from "@oh-my-pi/pi-ai";
import { clearDialectPerTest, okReply, okTool, recordingAgent, toLlm } from "./helpers/uagent2";

const declared = (names: string[], active: string[], deferred: string[] = []) => ({
	declared: names,
	deferred,
	active,
});

describe("Agent — inactive tool definitions", () => {
	clearDialectPerTest();

	it("re-supplies a withdrawn tool the latest request declared, as the main loop last sent it", async () => {
		// What the provider transform (where the request-size clamp runs) sees.
		const transformed: Context[] = [];
		const { agent, contexts } = recordingAgent(
			[okTool("read"), okTool("grep")],
			[
				okReply({ messageIndex: 1, tools: declared(["read", "grep"], ["read", "grep"]) }),
				okReply({ messageIndex: 3, tools: declared(["read", "grep"], ["read"]) }),
			],
			{
				transformProviderContext: context => {
					transformed.push(context);
					return context;
				},
			},
		);

		await agent.prompt("first");
		agent.setTools([okTool("read")]);
		await agent.prompt("second");

		const sentGrep = contexts[0]?.tools?.find(tool => tool.name === "grep");
		if (!sentGrep) throw new Error("expected grep in the first request");
		expect(contexts[0]?.inactiveTools).toBeUndefined();
		expect(contexts[1]?.tools?.map(tool => tool.name)).toEqual(["read"]);
		expect(contexts[1]?.inactiveTools).toEqual([sentGrep]);
		expect(transformed[1]?.inactiveTools).toEqual([sentGrep]);

		const side = await agent.buildSideRequestContext(toLlm(agent.state.messages));
		expect(side.inactiveTools).toEqual([sentGrep]);
		expect(transformed[2]?.inactiveTools).toEqual([sentGrep]);
	});

	it("re-declares a standby tool a resumed transcript declared, though this Agent never sent it", async () => {
		const { agent, contexts } = recordingAgent([okTool("read")], [], {
			initialState: {
				messages: [
					{ role: "user", content: "earlier", timestamp: 1 },
					okReply({ messageIndex: 1, tools: declared(["read", "goal"], ["read"], ["goal"]) }),
				],
			},
		});
		agent.setStandbyTools([okTool("goal")]);

		await agent.prompt("resumed");

		expect(contexts[0]?.inactiveTools?.map(tool => tool.name)).toEqual(["goal"]);
	});

	it("supplies a standby tool before the first declaration, then sends it once active as it was declared", async () => {
		const tools = declared(["read", "goal"], ["read"], ["goal"]);
		const { agent, contexts } = recordingAgent(
			[okTool("read")],
			[okReply({ messageIndex: 1, tools }), okReply({ messageIndex: 3, tools })],
		);
		const goal = okTool("goal");
		agent.setStandbyTools([goal]);

		await agent.prompt("first");
		await agent.prompt("second");
		agent.setTools([okTool("read"), goal]);
		agent.setStandbyTools([]);
		await agent.prompt("third");

		const standby = contexts[0]?.inactiveTools?.[0];
		expect(contexts[0]?.inactiveTools?.map(tool => tool.name)).toEqual(["goal"]);
		// Declared by the first request: the definition comes from what it sent.
		expect(contexts[1]?.inactiveTools).toEqual(standby ? [standby] : []);
		expect(contexts[2]?.tools?.find(tool => tool.name === "goal")).toEqual(standby);
		expect(contexts[2]?.inactiveTools).toBeUndefined();
	});
});
