import { afterEach, expect, it, spyOn, vi } from "bun:test";
import type { Message } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { CustomMessage } from "@oh-my-pi/pi-coding-agent/session/messages";
import * as imageLoading from "@oh-my-pi/pi-coding-agent/utils/image-loading";
import { useSessionHarness } from "./helpers/agent-session-9";
import { createTestImageDescriptions } from "./helpers/image-description";

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";
const skill: Pick<CustomMessage, "customType" | "content" | "display" | "attribution" | "details"> = {
	customType: "skill-prompt",
	content: [
		{ type: "text", text: "Expanded skill. What is in the image?" },
		{ type: "image", data: PNG, mimeType: "image/png" },
	],
	display: true,
	attribution: "user",
	details: { name: "review", args: "describe" },
};

const h = useSessionHarness({ zai: "test-key" });
afterEach(() => vi.restoreAllMocks());

/** A session on the text-only `zai/glm-5.3`, with the vision role describing images as "A red square." */
function setup() {
	const settings = Settings.isolated({
		"compaction.enabled": false,
		modelRoles: { vision: "zai/glm-5.3-flash:max", default: "zai/glm-5.3:max" },
	});
	const descriptions = createTestImageDescriptions({
		modelRegistry: h.registry,
		settings,
		artifactsDir: h.dir.path(),
		description: "A red square.",
	});
	const { session, mock } = h.create({
		model: getBundledModel("zai", "glm-5.3")!,
		mock: { handler: () => ({ content: ["done"] }) },
		agent: { transformProviderContext: descriptions.transform },
		settings,
		toolRegistry: new Map(),
	});
	return { session, mock, visionCalls: descriptions.calls };
}

/** The skill prompt in the request the text-only model received, with its image replaced by the description. */
function expectDescribedSkill(messages: readonly Message[] | undefined) {
	const prompt = JSON.stringify(
		messages?.find(message => JSON.stringify(message.content).includes("Expanded skill."))?.content,
	);
	expect(prompt).toContain("A red square.");
	expect(prompt).not.toContain('"type":"image"');
}

it("describes a pasted image in an idle user-invoked skill for the text-only model", async () => {
	const { session, mock, visionCalls } = setup();
	await session.promptCustomMessage(skill);
	expect(visionCalls).toHaveLength(1);
	expectDescribedSkill(mock.calls[0]?.context.messages);
	// The transcript keeps the image itself.
	expect(session.messages.at(0)).toMatchObject({ role: "custom", content: [{ type: "text" }, { type: "image" }] });
});

it("drops an image-bearing skill when aborted while its image is normalized", async () => {
	const { session, mock, visionCalls } = setup();
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	spyOn(imageLoading, "normalizeModelContextImages").mockImplementation(async images => {
		if (!images?.length) return images;
		started.resolve();
		await release.promise;
		return images;
	});

	const dispatched = session.promptCustomMessage(skill);
	await started.promise;
	await session.abort();
	release.resolve();
	await dispatched;
	await session.waitForIdle();

	expect(mock.calls).toHaveLength(0);
	expect(visionCalls).toHaveLength(0);
	expect(session.messages).toHaveLength(0);
});

it("describes a queued user-invoked skill image when it is delivered", async () => {
	const { session, mock, visionCalls } = setup();
	const accepted = vi.fn();
	await session.withQueueDrainPaused(async () => {
		await session.promptCustomMessage(skill, {
			streamingBehavior: "followUp",
			queueOnly: true,
			onAccepted: accepted,
		});
		expect(accepted).toHaveBeenCalledTimes(1);
		expect(session.getQueuedMessages().followUp).toHaveLength(1);
		expect(visionCalls).toHaveLength(0);
	});
	await session.waitForIdle();
	expect(visionCalls).toHaveLength(1);
	expectDescribedSkill(mock.calls[0]?.context.messages);
});
