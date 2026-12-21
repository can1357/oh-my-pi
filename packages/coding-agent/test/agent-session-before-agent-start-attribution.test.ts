import { afterEach, expect, it, vi } from "bun:test";
import { inferCopilotInitiator } from "@oh-my-pi/pi-ai/providers/github-copilot-headers";
import type { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import type { PromptOptions } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { useSessionHarness } from "./helpers/agent-session-9";

const INJECTED = "before-agent-start injected message";
const h = useSessionHarness();
afterEach(() => vi.restoreAllMocks());

it.each<[string, PromptOptions | undefined, "user" | "agent"]>([
	["user prompts default to user", undefined, "user"],
	["synthetic prompts default to agent", { synthetic: true }, "agent"],
	["user-role prompts may opt into agent", { attribution: "agent" }, "agent"],
])("attributes before_agent_start messages: %s", async (_name, options, expected) => {
	const emitBeforeAgentStart = vi.fn().mockResolvedValue({
		messages: [{ customType: "before-start", content: INJECTED, display: false }],
	});
	const extensionRunner = {
		emitBeforeAgentStart,
		emit: vi.fn().mockResolvedValue(undefined),
	} as unknown as ExtensionRunner;
	const { session } = h.create({ extensionRunner });

	await session.prompt("the prompt", options);

	expect(emitBeforeAgentStart).toHaveBeenCalledTimes(1);
	// An opted-in prompt stays a user-role message.
	if (options?.attribution) {
		expect(session.messages.find(message => message.role === "user")).toMatchObject({ attribution: "agent" });
	}
	expect(session.messages.some(m => m.role === "custom" && m.customType === "before-start")).toBe(true);
	const llm = convertToLlm(session.messages.filter(message => message.role !== "assistant"));
	const injected = llm.find(
		message =>
			message.role !== "assistant" &&
			(typeof message.content === "string"
				? message.content === INJECTED
				: message.content.some(block => block.type === "text" && block.text === INJECTED)),
	);
	expect(injected && injected.role !== "assistant" ? injected.attribution : undefined).toBe(expected);
	expect(inferCopilotInitiator(llm)).toBe(expected);
});
