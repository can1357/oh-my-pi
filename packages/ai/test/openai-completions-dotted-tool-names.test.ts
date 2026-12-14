import { describe, expect, it } from "bun:test";
import { convertMessages } from "@oh-my-pi/pi-ai/providers/openai-completions";
import { isSurvivingAssistant } from "@oh-my-pi/pi-ai/providers/transform-messages";
import type { AssistantMessage, Tool } from "@oh-my-pi/pi-ai/types";
import { type TSchema, Type } from "@sinclair/typebox";
import { assistantMessage, capturePayload, completionsModel, toolResult } from "./helpers/tai8";

const model = completionsModel({
	id: "local/assistant",
	provider: "local-openai",
	baseUrl: "http://127.0.0.1:18080/v1",
});

const makeTool = (name: string, parameters: TSchema = Type.Object({})): Tool => ({
	name,
	description: name,
	parameters,
});
const calls = (...pairs: Array<[id: string, name: string]>): AssistantMessage =>
	assistantMessage(pairs.map(([id, name]) => ({ type: "toolCall", id, name, arguments: {} })));
const result = (id: string, name: string) => toolResult(id, `RESULT:${name}`, { toolName: name });
const user = { role: "user", content: "run it", timestamp: 1 } as const;

describe("openai-completions dotted declared tool-name replay", () => {
	it("preserves assistant tool_call and tool result in wire payload for a declared dotted tool", async () => {
		const payload = await capturePayload(model, {
			systemPrompt: ["sys"],
			tools: [makeTool("power.state")],
			messages: [user, calls(["tc_0", "power.state"]), result("tc_0", "power.state")],
		});

		expect(payload.tools?.map(tool => tool.function.name)).toEqual(["power.state"]);
		expect(payload.messages.map(message => message.role)).toEqual(["system", "user", "assistant", "tool"]);
		expect(payload.messages[2]?.tool_calls).toEqual([
			{ id: "tc_0", type: "function", function: { name: "power.state", arguments: "{}" } },
		]);
		expect(payload.messages[3]).toMatchObject({ tool_call_id: "tc_0", content: "RESULT:power.state" });
	});

	it("does not allowlist a dotted tool omitted by schema quarantine", async () => {
		const quarantined = {
			type: "object",
			properties: { mode: { type: "null", enum: ["on", "off"] } },
		} as unknown as TSchema;
		const payload = await capturePayload(model, {
			tools: [makeTool("power.state", quarantined), makeTool("display.list")],
			messages: [
				user,
				calls(["tc_q", "power.state"], ["tc_kept", "display.list"]),
				result("tc_q", "power.state"),
				result("tc_kept", "display.list"),
			],
		});

		expect(payload.tools?.map(tool => tool.function.name)).toEqual(["display.list"]);
		expect(payload.messages.slice(1)).toMatchObject([
			{ role: "assistant", tool_calls: [{ id: "tc_kept", function: { name: "display.list" } }] },
			{ role: "tool", tool_call_id: "tc_kept", content: "RESULT:display.list" },
		]);
		expect(payload.messages[1]?.tool_calls).toHaveLength(1);
		expect(payload.messages).toHaveLength(3);
	});

	it("still drops undeclared dotted or malformed tool names and empty-id calls", () => {
		const bad: Array<[string, string]> = [
			["tc_undeclared_dot", "functions.read"],
			["tc_url", "proc://*"],
			["", "display.list"],
			["tc_overlong", "t".repeat(65)],
		];
		const wire = convertMessages(
			model,
			{
				tools: [makeTool("power.state"), makeTool("display.list")],
				messages: [
					user,
					calls(["tc_declared", "power.state"], ...bad),
					result("tc_declared", "power.state"),
					...bad.map(([id, name]) => result(id, name)),
				],
			},
			model.compat,
		);

		expect(wire).toMatchObject([
			{ role: "user" },
			{ role: "assistant", tool_calls: [{ id: "tc_declared", function: { name: "power.state" } }] },
			{ role: "tool", tool_call_id: "tc_declared", content: "RESULT:power.state" },
		]);
		expect(wire).toHaveLength(3);
		expect((wire[1] as { tool_calls?: unknown[] }).tool_calls).toHaveLength(1);
	});

	it("treats turns with declared dotted tool calls as surviving assistants", () => {
		const turn = calls(["tc_0", "power.state"]);
		expect(isSurvivingAssistant(turn, model)).toBe(false);
		expect(isSurvivingAssistant(turn, model, new Set(["power.state"]))).toBe(true);
	});
});
