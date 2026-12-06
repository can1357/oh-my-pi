import { expect, it } from "bun:test";
import { convertAnthropicMessages } from "@oh-my-pi/pi-ai/providers/anthropic";
import type { DeveloperMessage, Message, ModelSpec } from "@oh-my-pi/pi-ai/types";
import { assistantMessage, toolResult } from "./helpers/tai8";
import { testModel, userMessage } from "./helpers/uai7";

const api = "anthropic-messages";
const opusId = "claude-opus-4-8-20260528";
function model(overrides: Partial<ModelSpec<typeof api>> = {}) {
	return testModel({
		id: opusId,
		api,
		provider: "anthropic",
		baseUrl: "https://api.anthropic.com",
		reasoning: true,
		cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
		maxTokens: 64000,
		contextWindow: 1_000_000,
		...overrides,
	});
}

const developer = (text: string, extra?: Partial<DeveloperMessage>): DeveloperMessage => ({
	role: "developer",
	content: [{ type: "text", text }],
	timestamp: 0,
	...extra,
});
const user = userMessage("hi");
const rule = developer("Be terse.");
const reply = assistantMessage([{ type: "text", text: "ok" }], { api, provider: "anthropic", model: opusId });

function convert(messages: Message[], overrides?: Partial<ModelSpec<typeof api>>) {
	return convertAnthropicMessages(messages, model(overrides), false);
}

it.each<[string, Partial<ModelSpec<typeof api>>, "system" | "user"]>([
	["Opus 4.8", {}, "system"],
	["Mythos 5", { id: "claude-mythos-5" }, "system"],
	["an older Opus", { id: "claude-opus-4-5-20251101" }, "user"],
	["a third-party endpoint", { baseUrl: "https://openrouter.ai/api/v1", provider: "openrouter" }, "user"],
	[
		"an explicit opt-in on Sonnet",
		{ id: "claude-sonnet-4-6-20260217", compat: { supportsMidConversationSystem: true } },
		"system",
	],
	["an explicit opt-out on Opus", { compat: { supportsMidConversationSystem: false } }, "user"],
])("maps trailing developer content to the wire role for %s", (_name, overrides, role) => {
	const params = convert([user, rule], overrides);
	expect(params.map(p => p.role)).toEqual(["user", role]);
	if (_name === "Opus 4.8") expect(params[1]?.content).toBe("Be terse.");
});

it.each<[string, Message[], Array<"assistant" | "system" | "user">]>([
	["first", [rule, user], ["user", "user"]],
	["before the assistant", [user, rule, reply], ["user", "system", "assistant"]],
	["after the assistant", [user, reply, rule], ["user", "assistant", "user"]],
	["in a consecutive run", [user, rule, developer("Rule B."), reply], ["user", "user", "system", "assistant"]],
])("applies the Anthropic placement rules when a developer turn appears %s", (_name, messages, roles) => {
	const params = convert(messages);
	// A final assistant reply can get a synthetic continuation, outside the placement under test.
	expect(params.slice(0, messages.length).map(p => p.role)).toEqual(roles);
	if (messages.at(-1) === rule) expect(params.at(-1)?.content).toBe("Be terse.");
});

it("keeps developer turns carrying image content on the user role", () => {
	const visual = developer("", { content: [{ type: "image", mimeType: "image/png", data: "aGVsbG8=" }] });
	const params = convert([user, visual], { input: ["text", "image"] });
	expect(params.map(p => p.role)).toEqual(["user", "user"]);
});

it("keeps user-attributed developer content on the user role without demoting an agent reminder (#15881)", () => {
	const file = developer('<file path="report.md">\n1:# Report\n</file>', { attribution: "user" });
	const status = developer("[extension] status=disconnected", { attribution: "user" });
	const reminder = developer("Track multi-step work.", { attribution: "agent" });
	expect(convert([user, file]).map(p => p.role)).toEqual(["user", "user"]);
	expect(convert([user, file, status]).map(p => p.role)).toEqual(["user", "user", "user"]);
	expect(convert([user, file, reminder]).map(p => p.role)).toEqual(["user", "user", "system"]);
});

it("upgrades a developer message following tool results (a user-role message)", () => {
	const id = "call_1";
	const toolUse = assistantMessage([{ type: "toolCall", id, name: "bash", arguments: { cmd: "build" } }], {
		api,
		provider: "anthropic",
		model: opusId,
	});
	const params = convert([user, toolUse, toolResult(id, "ok", { toolName: "bash" }), rule]);
	expect(params.map(p => p.role)).toEqual(["user", "assistant", "user", "system"]);
});

// A reply cut off after a web search the provider ran itself, with no text: the request leaves it out and sends a
// stand-in turn in its place, after the hidden notice it followed. The search did run, so the stand-in must not tell
// the next request that the turn made no tool call.
it("the stand-in for a cut-off reply that only ran a provider-side search makes no claim about tool calls", () => {
	const searched = assistantMessage(
		[
			{ type: "thinking", thinking: "Search first.", thinkingSignature: "sig" },
			{
				type: "anthropicServerTool",
				block: { type: "server_tool_use", id: "srvtoolu_1", name: "web_search", input: { query: "weather" } },
			},
			{
				type: "anthropicServerTool",
				block: {
					type: "web_search_tool_result",
					tool_use_id: "srvtoolu_1",
					content: [
						{ type: "web_search_result", url: "https://example.com", title: "Weather", encrypted_content: "x" },
					],
				},
			},
		],
		{ api, provider: "anthropic", model: opusId, stopReason: "aborted" },
	);

	const params = convert([userMessage("task"), developer("Workspace notice."), searched, userMessage("next task")]);

	// Preconditions: the reply is left out, and a stand-in turn follows the notice, which keeps its role.
	expect(params.map(p => p.role)).toEqual(["user", "system", "assistant", "user"]);
	expect(JSON.stringify(params)).not.toContain("server_tool_use");
	expect(JSON.stringify(params[2]?.content)).not.toContain("tool call");
});

it("serializes turn scope separately from output effort and tool removals on Fable 5.1", () => {
	const controlled = developer("Use fewer tokens this turn.", {
		providerPayload: {
			type: "anthropicMessage",
			clearAt: "next_user_message",
			effort: "low",
			toolChanges: [{ type: "tool_removal", name: "write" }],
		},
	});
	const params = convert([user, controlled], { id: "claude-fable-5-1" });
	expect(params.slice(1)).toEqual([
		{
			role: "system",
			clear_at: "next_user_message",
			content: [{ type: "text", text: "Use fewer tokens this turn." }],
		},
		{
			role: "system",
			output_config: { effort: "low" },
			content: [{ type: "tool_removal", tool: { type: "tool_reference", name: "write" } }],
		},
	]);
});
