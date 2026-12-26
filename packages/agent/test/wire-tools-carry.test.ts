import { describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import type { Context } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { textReply } from "./helpers/tagent2";

const model = createMockModel({ responses: [] }).model;

function tool(name: string, describe: () => string): AgentTool {
	return {
		name,
		label: name,
		get description() {
			return describe();
		},
		parameters: type({ "value?": "string" }),
		execute: async () => ({ content: [], details: {} }),
	};
}

describe("Agent.carryWireTools", () => {
	it("keeps declared specs, adds new tools fresh, and keeps withdrawn tools declared as standby", () => {
		let readWording = "read v1";
		const read = tool("read", () => readWording);
		const bash = tool("bash", () => "bash v1");
		const agent = new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [read, bash], messages: [] } });
		agent.commitWireTools();

		// Live wording drifts on a declared tool; a new tool arrives; bash is withdrawn.
		readWording = "read v2";
		agent.setTools([read, tool("find", () => "find v1")]);
		const carried = agent.carryWireTools();

		expect(carried?.tools.map(spec => [spec.name, spec.description])).toEqual([
			["read", "read v1"],
			["find", "find v1"],
		]);
		expect(carried?.standby.map(spec => [spec.name, spec.description])).toEqual([["bash", "bash v1"]]);

		// Re-enabling a withdrawn tool reuses its pinned spec.
		agent.setTools([read, bash]);
		expect(agent.carryWireTools()?.tools.map(spec => spec.description)).toEqual(["read v1", "bash v1"]);
	});

	it("normalizes a carried new tool with the pinned head's intent mode and description pruning", () => {
		const read = tool("read", () => "read v1");
		const find = tool("find", () => "find v1");
		const agent = new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [read], messages: [] } });
		agent.commitWireTools();
		const pinnedFind = new Agent({
			initialState: { model, systemPrompt: ["Test"], tools: [find], messages: [] },
		}).commitWireTools()?.tools[0];

		// Held live switches: the pinned head declares neither an intent field nor pruned descriptions.
		agent.intentTracing = true;
		agent.pruneToolDescriptions = true;
		agent.setTools([read, find]);
		const carried = agent.carryWireTools();

		expect(carried?.tools.find(spec => spec.name === "find")).toEqual(pinnedFind!);
	});

	it("keeps definitions an earlier carry withdrew until a full commit", () => {
		const read = tool("read", () => "read v1");
		const bash = tool("bash", () => "bash v1");
		const agent = new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [read, bash], messages: [] } });
		agent.commitWireTools();
		const pinnedBash = agent.wireTools?.tools.find(spec => spec.name === "bash");

		agent.setTools([read]);
		agent.carryWireTools();
		// A later carry, while bash stays withdrawn, still declares its original spec.
		agent.setTools([read, tool("find", () => "find v1")]);
		const carried = agent.carryWireTools();
		expect(carried?.tools.map(spec => spec.name)).toEqual(["read", "find"]);
		expect(carried?.standby).toEqual([pinnedBash!]);

		// Re-enabling bash with a new schema sends the spec the model already saw.
		agent.setTools([read, { ...tool("bash", () => "bash v2"), parameters: type({ command: "string" }) }]);
		const reenabled = agent.carryWireTools();
		expect(reenabled?.tools.find(spec => spec.name === "bash")).toEqual(pinnedBash!);
		expect(reenabled?.standby.map(spec => spec.name)).toEqual(["find"]);
	});

	it("redefines a declared tool where the provider can, keeping the declared spec until a full commit", () => {
		let wording = "read v1";
		const read = tool("read", () => wording);
		const agent = new Agent({
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools: [read],
				messages: [],
			},
		});
		agent.commitWireTools();
		expect(agent.carryWireTools(() => true)?.superseded).toBeUndefined();

		for (wording of ["read v2", "read v3"]) {
			const carried = agent.carryWireTools(() => true);
			expect(carried?.tools.map(spec => spec.description)).toEqual([wording]);
			expect(carried?.superseded?.map(spec => spec.description)).toEqual(["read v1"]);
		}
		expect(agent.commitWireTools()?.superseded).toBeUndefined();
	});

	it("keeps a pinned or inherited spec when the live schema only lists its keys and required names in another order", () => {
		const fork = (properties: Record<string, unknown>) => {
			const parameters = { type: "object", properties, required: Object.keys(properties) };
			const read = { ...tool("read", () => "read v1"), parameters } as AgentTool;
			return new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [read], messages: [] } });
		};
		const path = { type: "string" };
		const limit = { type: "integer" };
		const owner = fork({ path, limit }).commitWireTools()!;
		const agent = fork({ limit, path });
		agent.setWireTools(owner);
		expect(agent.carryWireTools(() => true)?.superseded).toBeUndefined();
		agent.adoptWireTools(owner);
		expect(agent.wireTools?.tools[0]).toBe(owner.tools[0]);
	});

	it("commits a fresh head when none is pinned for the model", () => {
		const agent = new Agent({
			initialState: { model, systemPrompt: ["Test"], tools: [tool("read", () => "read v1")], messages: [] },
		});
		expect(agent.carryWireTools()?.tools.map(spec => spec.description)).toEqual(["read v1"]);
	});
});

describe("Agent wire head per request", () => {
	it("sends the head committed with the request's prompt and roster, not one committed during preparation", async () => {
		const read = tool("read", () => "read v1");
		let sent: Context | undefined;
		const agent: Agent = new Agent({
			initialState: { model, systemPrompt: ["Test"], tools: [read], messages: [] },
			// A roster refresh lands while the request is being prepared.
			transformContext: async messages => {
				agent.setTools([read, tool("find", () => "find v1")]);
				agent.commitWireTools();
				return messages;
			},
			streamFn: (_model, context) => {
				sent = context;
				const stream = new AssistantMessageEventStream();
				queueMicrotask(() => stream.push({ type: "done", reason: "stop", message: textReply("ok") }));
				return stream;
			},
		});
		agent.commitWireTools();
		await agent.prompt("Q?");

		expect(sent?.tools?.map(spec => spec.name)).toEqual(["read"]);
	});

	it("reports dispatch only for requests handed to the provider", async () => {
		const events: string[] = [];
		const agent = new Agent({
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
			streamFn: () => {
				events.push("stream");
				const stream = new AssistantMessageEventStream();
				queueMicrotask(() => stream.push({ type: "done", reason: "stop", message: textReply("ok") }));
				return stream;
			},
		});
		agent.setOnModelCallDispatch(() => events.push("dispatch"));
		agent.setBeforeModelCall(() => {
			events.push("gate");
			return events.filter(event => event === "gate").length === 1 ? { stop: true } : undefined;
		});

		await agent.prompt("stopped by the gate");
		expect(events).toEqual(["gate"]);
		await agent.prompt("Q?");
		expect(events).toEqual(["gate", "gate", "dispatch", "stream"]);
	});
});
