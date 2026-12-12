import { describe, expect, it } from "bun:test";
import { type AgentMessage, filterProviderReplayMessages } from "@oh-my-pi/pi-agent-core";
import type {
	AssistantMessage,
	AudioContent,
	ImageContent,
	Message,
	VideoDataContent,
	VideoReferenceContent,
} from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { COLLAB_PROMPT_MESSAGE_TYPE } from "@oh-my-pi/pi-wire";
import { SecretObfuscator } from "../../src/secrets/obfuscator";
import {
	buildReplanTitleContext,
	buildTitleDriftTurns,
	type CustomMessage,
	convertMessagesForContextView,
	convertToLlm,
	dedupeEphemeralReply,
	BTW_INJECT_MESSAGE_TYPE,
	INTERRUPTED_THINKING_MESSAGE_TYPE,
	operatorTitleText,
	replaceLlmImagesWithText,
	SKILL_PROMPT_MESSAGE_TYPE,
	type SkillPromptDetails,
	stripImagesFromMessage,
	wrapSteeringForModel,
} from "../../src/session/messages";

function customMessage(
	customType: string,
	attribution: "agent" | "user",
	details: Partial<SkillPromptDetails> = {},
	content = "Use this skill.",
): CustomMessage<SkillPromptDetails> {
	const skill = { name: "atomic-commit", path: "/tmp/SKILL.md", lineCount: 1, ...details };
	return { role: "custom", customType, content, display: true, details: skill, attribution, timestamp: 1 };
}

const png = (data: string): ImageContent => ({ type: "image", data, mimeType: "image/png" });
const COLLAB_IMAGE = png("aGVsbG8=");
const QUOTED_THINKING_READER = getBundledModel("openai", "gpt-5.2");

/** A writable-collab peer's prompt (the web Inbox's first instruction) as `CollabHost` submits it. */
function collabPrompt(content: CustomMessage["content"], attribution: "agent" | "user" = "user"): CustomMessage {
	return {
		role: "custom",
		customType: COLLAB_PROMPT_MESSAGE_TYPE,
		content,
		display: true,
		details: { from: "web" },
		attribution,
		timestamp: 1,
	};
}

function assistant(content: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"] = "stop") {
	const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
	return {
		role: "assistant",
		content,
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: { ...zero, totalTokens: 0, cost: { ...zero, total: 0 } },
		stopReason,
		timestamp: 1,
	} satisfies AssistantMessage;
}
const settledAssistant = (text: string): AssistantMessage => assistant([{ type: "text", text }]);
const abortedAssistant = (content: AssistantMessage["content"]): AssistantMessage => assistant(content, "aborted");
/** An aborted reply whose trailing thinking block never got its signature. */
const unfinishedThinking = () =>
	abortedAssistant([
		{ type: "text", text: "partial answer" },
		{ type: "thinking", thinking: "interrupted reasoning" },
	]);

function interruptedThinkingContinuity(): CustomMessage {
	return {
		role: "custom",
		customType: INTERRUPTED_THINKING_MESSAGE_TYPE,
		content: "preserved reasoning",
		display: false,
		attribution: "agent",
		timestamp: 2,
	};
}

function userMessage(text: string, timestamp: number): AgentMessage {
	return { role: "user", content: text, attribution: "user", timestamp } as AgentMessage;
}

const blockTypes = (message: Message | undefined) =>
	Array.isArray(message?.content) ? message.content.map(block => block.type) : message?.content;
const assistantTypes = (messages: Message[]) => blockTypes(messages.find(entry => entry.role === "assistant"));
const userTypes = (messages: Message[]) => blockTypes(messages.find(entry => entry.role === "user"));

describe("convertToLlm", () => {
	it("sends custom messages as developer turns and incoming agent messages as agent-authored user turns", () => {
		const [autoSkill, otherCustom, incoming] = convertToLlm([
			customMessage(SKILL_PROMPT_MESSAGE_TYPE, "agent"),
			customMessage("extension-note", "user"),
			{
				role: "custom",
				customType: "irc:incoming",
				content: "<irc>\nIncoming IRC message from agent `Main`:\n\nstop building\n</irc>",
				display: true,
				details: { id: "1", from: "Main", message: "stop building" },
				attribution: "agent",
				timestamp: 1,
			},
		]);
		expect([autoSkill?.role, otherCustom?.role]).toEqual(["developer", "developer"]);
		expect(incoming).toMatchObject({ role: "user", attribution: "agent" });
	});

	it("projects structured skill steering with images using the current secret registration", () => {
		const registry = new SecretObfuscator([], "K".repeat(43));
		const id = "build-key";
		const oldToken = registry.registerNamedSecret(id, "synthetic-old-build-key-59");
		const model = { type: "model" as const, selector: "provider/model", name: "Example", agent: "m1" };
		const skill = customMessage(SKILL_PROMPT_MESSAGE_TYPE, "user", {
			argsRichText: ["deploy with ", { type: "secret", id }, " and ", model],
			steering: true,
		});
		skill.content = [{ type: "text", text: "Instructions\nUser: " }, COLLAB_IMAGE];
		const messages = wrapSteeringForModel([skill]);

		const first = convertToLlm(messages, undefined, registry)[0].content;
		expect(first).toEqual([
			{ type: "text", text: expect.stringContaining(`Instructions\nUser: deploy with ${oldToken}`) },
			COLLAB_IMAGE,
		]);
		expect(JSON.stringify(first).match(/<system-notice>/g)).toHaveLength(1);
		expect(JSON.stringify(first)).toContain(JSON.stringify('<MDL id="1" agent="m1" name="Example"/>').slice(1, -1));
		const newToken = registry.registerNamedSecret(id, "synthetic-new-build-key-21");
		const replay = JSON.stringify(convertToLlm(messages, undefined, registry)[0].content);
		expect(replay).toContain(newToken);
		expect(replay).not.toContain(oldToken);
	});

	it("strips the demoted trailing thinking run from the assistant LLM view when its continuity message follows", () => {
		const messages: AgentMessage[] = [unfinishedThinking(), interruptedThinkingContinuity()];
		const llm = convertToLlm(messages, QUOTED_THINKING_READER);
		expect(assistantTypes(llm)).toEqual(["text"]);
		expect(llm.some(entry => entry.role === "developer")).toBe(true);
		expect(convertToLlm(messages)).toEqual(llm.filter(entry => entry.role === "assistant"));
	});

	it("keeps a signed (complete) trailing thinking block in the assistant LLM view even with a continuity message", () => {
		const signed = abortedAssistant([
			{ type: "text", text: "partial answer" },
			{ type: "thinking", thinking: "complete reasoning", thinkingSignature: "sig" },
		]);
		expect(assistantTypes(convertToLlm([signed, interruptedThinkingContinuity()]))).toEqual(["text", "thinking"]);
	});
});

describe("convertMessagesForContextView", () => {
	it("shows the model envelope for user steering without wrapping the production path twice", () => {
		const steering = (): AgentMessage => ({
			role: "user",
			content: "Use the revised plan",
			steering: true,
			timestamp: 1,
		});
		const messages = [steering()];
		const wrapped = wrapSteeringForModel(messages);
		const production = convertToLlm(wrapped);
		const viewed = convertMessagesForContextView(messages);

		expect(viewed.map(entry => entry.message)).toEqual(production);
		const content = production[0].content;
		if (typeof content !== "string") throw new Error("Expected string steering content");
		expect(content).toContain("Use the revised plan");
		expect(content.match(/<system-notice>/g)).toHaveLength(1);
		// Callers that skip `wrapSteeringForModel` (compaction serialization, side requests) keep the raw text.
		expect(convertToLlm(messages)[0].content).toBe("Use the revised plan");
		expect(convertToLlm(wrapSteeringForModel(wrapped))).toEqual(production);
		expect(convertMessagesForContextView(wrapped).map(entry => entry.message)).toEqual(production);
		expect(messages).toEqual([steering()]);
	});

	it("delivers a /btw request to the model as the user's steer, in the interjection envelope", () => {
		const request: AgentMessage = {
			role: "custom",
			customType: BTW_INJECT_MESSAGE_TYPE,
			content: "Also add the new arrivals.",
			display: true,
			attribution: "user",
			timestamp: 1,
		};
		const [llm] = convertToLlm(wrapSteeringForModel([request]));
		expect(llm?.role).toBe("user");
		const content = llm?.content;
		if (typeof content !== "string") throw new Error("Expected string steering content");
		expect(content).toContain("Also add the new arrivals.");
		expect(content.match(/<system-notice>/g)).toHaveLength(1);
	});

	it("maps source indices across omitted messages and image-bearing splits", () => {
		const image = png("aaaa");
		const messages: AgentMessage[] = [
			userMessage("question", 1),
			{
				role: "bashExecution",
				command: "private",
				output: "",
				exitCode: 0,
				cancelled: false,
				truncated: false,
				excludeFromContext: true,
				timestamp: 2,
			},
			{
				role: "fileMention",
				files: [
					{ path: "notes.txt", content: "notes" },
					{ path: "picture.png", content: "", image },
				],
				timestamp: 3,
			},
			{ ...customMessage("extension-note", "agent"), content: [{ type: "text", text: "attachment" }, image] },
			settledAssistant("answer"),
		];

		const converted = convertMessagesForContextView(messages);
		expect(
			converted.map(({ sourceIndex, convertedIndex, message }) => [sourceIndex, convertedIndex, message.role]),
		).toEqual([
			[0, 0, "user"],
			[2, 1, "developer"],
			[2, 2, "user"],
			[3, 3, "developer"],
			[3, 4, "user"],
			[4, 5, "assistant"],
		]);
		expect(converted.map(entry => entry.message)).toEqual(convertToLlm(messages));
		for (const index of [2, 4]) expect(blockTypes(converted[index].message)).toContain("image");
		expect(convertMessagesForContextView([])).toEqual([]);
	});

	it("omits provider refusals the send path drops, keeping source indices of later messages", () => {
		const refusal: AssistantMessage = {
			...settledAssistant("refused output"),
			stopReason: "error",
			stopDetails: { type: "refusal" },
		};
		const messages: AgentMessage[] = [userMessage("question", 1), refusal, userMessage("again", 3)];

		const converted = convertMessagesForContextView(messages);
		expect(converted.map(({ sourceIndex, convertedIndex }) => [sourceIndex, convertedIndex])).toEqual([
			[0, 0],
			[2, 1],
		]);
		expect(converted.map(entry => entry.message)).toEqual(filterProviderReplayMessages(convertToLlm(messages)));
	});

	it("honors neighboring continuity markers without replacing either production cache", () => {
		const assistant = unfinishedThinking();
		const messages: AgentMessage[] = [userMessage("question", 1), assistant];
		const production = convertToLlm(messages);
		const viewed = convertMessagesForContextView(
			[messages[0], assistant, interruptedThinkingContinuity()],
			QUOTED_THINKING_READER,
		);
		expect(blockTypes(viewed[1].message)).toEqual(["text"]);
		expect(viewed.map(entry => [entry.sourceIndex, entry.convertedIndex])).toEqual([
			[0, 0],
			[1, 1],
			[2, 2],
		]);
		expect(convertToLlm(messages)).toBe(production);
		// A different outer history must still reuse the original per-message fragment.
		expect(convertToLlm([...messages])[1]).toBe(production[1]);
		expect(blockTypes(production[1])).toEqual(["text", "thinking"]);

		const withContinuity: AgentMessage[] = [assistant, interruptedThinkingContinuity()];
		const strippedProduction = convertToLlm(withContinuity);
		expect(blockTypes(convertMessagesForContextView([assistant])[0].message)).toEqual(["text", "thinking"]);
		expect(convertToLlm(withContinuity)).toBe(strippedProduction);
		expect(convertToLlm([...withContinuity])[0]).toBe(strippedProduction[0]);
	});
});

describe("convertToLlm caching", () => {
	it("reuses a history's outer array after another history converts, and its prefix on append-only growth", () => {
		const messages: AgentMessage[] = [userMessage("one", 1), settledAssistant("reply one")];
		const first = convertToLlm(messages);
		convertToLlm([userMessage("other", 2)]);
		expect(convertToLlm(messages)).toBe(first);

		messages.push(userMessage("two", 2));
		const grown = convertToLlm(messages);
		// New outer array (no held-result aliasing), but the converted prefix is byte-identical.
		expect(grown).not.toBe(first);
		expect(grown.slice(0, first.length)).toEqual(first);
		expect(grown.slice(first.length).map(entry => entry.role)).toEqual(["user"]);
	});

	it("recomputes the boundary assistant when a following interrupted-thinking marker appears on growth", () => {
		const messages: AgentMessage[] = [unfinishedThinking()];
		expect(assistantTypes(convertToLlm(messages))).toEqual(["text", "thinking"]);
		// The assistant is now the boundary message and its LLM view must drop the trailing thinking run.
		messages.push(interruptedThinkingContinuity());
		expect(assistantTypes(convertToLlm(messages))).toEqual(["text"]);
	});

	it("recomputes a message after strip-images invalidates its cache", () => {
		const withImage: AgentMessage = {
			role: "user",
			content: [{ type: "text", text: "look" }, png("aaaa")],
			attribution: "user",
			timestamp: 1,
		};
		const messages: AgentMessage[] = [withImage];
		expect(userTypes(convertToLlm(messages))).toContain("image");
		// Mutate in place through the owner seam, which must invalidate the cache.
		stripImagesFromMessage(withImage);
		expect(userTypes(convertToLlm(messages))).not.toContain("image");
	});
});

describe("custom messages with media", () => {
	it("send every attachment as user content, whatever else is attached", () => {
		const audio: AudioContent = { type: "audio", data: "YXVk", mimeType: "audio/mpeg" };
		const video: VideoDataContent = { type: "video_data", data: "dmlk", mimeType: "video/mp4" };
		const convert = (content: (ImageContent | AudioContent | VideoDataContent)[]) =>
			convertToLlm([
				{
					role: "custom",
					customType: "extension-note",
					content: [{ type: "text", text: "compare" }, ...content],
					display: true,
					timestamp: 1,
				},
			]).map(message => ({
				role: message.role,
				types: Array.isArray(message.content) ? message.content.map(block => block.type) : message.content,
			}));

		expect(convert([png("aW1n"), audio, video])).toEqual([
			{ role: "developer", types: ["text"] },
			{ role: "user", types: ["text", "image", "audio", "video_data"] },
		]);
		// Providers take media only from the user, so audio alone may not ride on the developer message either.
		expect(convert([audio])).toEqual([
			{ role: "developer", types: ["text"] },
			{ role: "user", types: ["text", "audio"] },
		]);
	});
});

describe("replaceLlmImagesWithText", () => {
	it("replaces each run of image blocks in user and tool-result messages with one placeholder", () => {
		const converted = convertToLlm([
			{
				role: "user",
				content: [{ type: "text", text: "look" }, png("aaaa"), png("cccc")],
				attribution: "user",
				timestamp: 1,
			},
			{
				role: "toolResult",
				toolCallId: "c1",
				toolName: "read",
				content: [png("bbbb")],
				isError: false,
				timestamp: 2,
			},
		]);

		const scrubbed = replaceLlmImagesWithText(converted, "[image omitted]");

		expect(scrubbed).not.toBe(converted);
		expect(scrubbed.map(message => message.content)).toEqual([
			[
				{ type: "text", text: "look" },
				{ type: "text", text: "[image omitted]" },
			],
			[{ type: "text", text: "[image omitted]" }],
		]);
	});

	it("drops a video's preview image but keeps the video, as one stable block", () => {
		const native: VideoDataContent = {
			type: "video_data",
			data: "dmlk",
			mimeType: "video/mp4",
			preview: png("cHJl"),
		};
		const reference: VideoReferenceContent = {
			type: "video",
			videoId: "vid_1",
			sourcePath: "/tmp/clip.mp4",
			mimeType: "video/mp4",
			preview: png("cHJl"),
		};
		const converted: Message[] = [
			{ role: "user", content: [{ type: "text", text: "watch" }, native, reference], timestamp: 1 },
		];

		const [scrubbed] = replaceLlmImagesWithText(converted, "[image omitted]");
		const [again] = replaceLlmImagesWithText(converted, "[image omitted]");

		// No image may survive inside a video: a provider that cannot send the video sends its preview.
		expect(JSON.stringify(scrubbed)).not.toContain("image/png");
		expect(scrubbed!.content).toMatchObject([
			{ type: "text", text: "watch" },
			{ type: "video_data", data: "dmlk" },
			{ type: "video", videoId: "vid_1" },
		]);
		// Later stages hash a video's bytes once per block object, so the copy must not change per request.
		expect(again!.content[1]).toBe(scrubbed!.content[1]!);
	});
});

describe("buildReplanTitleContext", () => {
	it("titles a user skill invocation from skill args, not the expanded skill body", () => {
		const skill = customMessage(
			SKILL_PROMPT_MESSAGE_TYPE,
			"user",
			{ name: "implement", args: "issues/07-manual-llm.md 创建临时工作树实现" },
			'[IMPORTANT: User invoked the "implement" skill]\n\nImplement the work described by the user.\n\nUse this skill.',
		);
		const context = buildReplanTitleContext([skill, settledAssistant("先读 implement 技能、ticket 07")]);
		expect(context).toContain("07-manual-llm.md");
		expect(context).toContain("ticket 07");
		expect(context).not.toContain("Use this skill.");
		expect(context).not.toContain("IMPORTANT");
	});

	it("does not feed an autoloaded skill prompt into title context", () => {
		const skill = customMessage(SKILL_PROMPT_MESSAGE_TYPE, "agent", { args: "issues/07-manual-llm.md" });
		expect(buildReplanTitleContext([skill])).toBe("");
	});

	it("prefers the operator /skill chip over persisted name and args", () => {
		const skill = customMessage(SKILL_PROMPT_MESSAGE_TYPE, "user", {
			name: "implement",
			args: "issues/07-manual-llm.md",
			__queueChipText: "/skill:implement issues/08-app-settings.md",
		});
		const context = buildReplanTitleContext([skill]);
		expect(context).toContain("08-app-settings.md");
		expect(context).not.toContain("07-manual-llm.md");
	});

	it("anchors a collab peer's opening prompt once a long tool loop fills the recent window", () => {
		const context = buildReplanTitleContext([
			collabPrompt("move the inbox rename into the session menu"),
			...Array.from({ length: 8 }, (_, i) => settledAssistant(`step ${i}`)),
		]);
		expect(context).toContain("move the inbox rename into the session menu");
		expect(context).toContain("step 7");
		expect(context).not.toContain("step 1");
	});
});

describe("operatorTitleText", () => {
	it.each<[string, AgentMessage, string | undefined]>([
		["a prompt typed in the TUI", userMessage("fix the flaky park tests", 1), "fix the flaky park tests"],
		["a user /skill: invocation", customMessage(SKILL_PROMPT_MESSAGE_TYPE, "user"), "/skill:atomic-commit"],
		[
			"a collab peer's prompt, without its images",
			collabPrompt([{ type: "text", text: " move the inbox rename " }, COLLAB_IMAGE]),
			"move the inbox rename",
		],
		["an agent-attributed collab prompt", collabPrompt("move the inbox rename", "agent"), undefined],
		["a collab prompt with no text", collabPrompt([{ type: "text", text: "  " }, COLLAB_IMAGE]), undefined],
		[
			"a user message the agent sent",
			{ role: "user", content: "request budget low", attribution: "agent", timestamp: 1 },
			undefined,
		],
	])("reads the title text of %s", (_case, message, expected) => {
		expect(operatorTitleText(message)).toBe(expected);
	});
});

describe("buildTitleDriftTurns", () => {
	it("keeps the newest operator prompts and replies, oldest first, within the window, skipping aborted replies", () => {
		const turns = buildTitleDriftTurns([
			userMessage("fix parser recovery", 1),
			settledAssistant("x".repeat(1000)),
			userMessage("now draft the release notes", 2),
			abortedAssistant([{ type: "text", text: "half a reply" }]),
			settledAssistant("y".repeat(1000)),
			userMessage("publish them", 3),
			settledAssistant(`Published.${"z".repeat(1500)}`),
		]);

		expect(turns).toEqual([
			{ role: "user", text: "now draft the release notes" },
			{ role: "assistant", text: "y".repeat(1000) },
			{ role: "user", text: "publish them" },
			{ role: "assistant", text: `Published.${"z".repeat(990)}` },
		]);
	});

	it("leads with the latest operator prompt, still within the window, when a long tool loop fills it", () => {
		const turns = buildTitleDriftTurns([
			userMessage("fix parser recovery", 1),
			userMessage("now draft the release notes", 2),
			...["p", "q", "r", "s"].map(fill => settledAssistant(fill.repeat(1000))),
		]);

		expect(turns.map(turn => turn.text[0])).toEqual(["n", "r", "s"]);
		expect(turns[0]).toEqual({ role: "user", text: "now draft the release notes" });
		expect(turns.reduce((chars, turn) => chars + turn.text.length, 0)).toBeLessThanOrEqual(3000);
	});

	it("reads a collab peer's prompt as the operator prompt", () => {
		const turns = buildTitleDriftTurns([collabPrompt("move the inbox rename"), settledAssistant("Moved.")]);

		expect(turns).toEqual([
			{ role: "user", text: "move the inbox rename" },
			{ role: "assistant", text: "Moved." },
		]);
	});
});

describe("dedupeEphemeralReply", () => {
	const long = Array.from({ length: 200 }, (_, i) => `Paragraph ${i}: the answer keeps going.`).join("\n\n");

	it("cuts a side reply to 4 KiB by default", () => {
		const reply = dedupeEphemeralReply(long);
		expect(Buffer.byteLength(reply, "utf8")).toBeLessThanOrEqual(4096);
		expect(reply.endsWith("[…truncated]")).toBe(true);
	});

	it("keeps a long answer whole under an unbounded cap while still collapsing a repeat loop", () => {
		expect(dedupeEphemeralReply(long, Number.POSITIVE_INFINITY)).toBe(long);
		const looping = `${long}\n${"again\n".repeat(50)}done`;
		expect(dedupeEphemeralReply(looping, Number.POSITIVE_INFINITY)).toBe(`${long}\nagain\n[…50×]\ndone`);
	});

	it("drops a multi-byte character that straddles the byte budget instead of splitting it", () => {
		const suffix = "\n[…truncated]";
		const budget = Buffer.byteLength(suffix, "utf8") + 11;
		for (const wide of ["€", "😀"]) {
			const reply = dedupeEphemeralReply(`${"a".repeat(10)}${wide}${"b".repeat(40)}`, budget);
			expect(reply).toBe(`${"a".repeat(10)}${suffix}`);
			expect(Buffer.byteLength(reply, "utf8")).toBeLessThanOrEqual(budget);
		}
		expect(dedupeEphemeralReply(`${"a".repeat(8)}😀${"b".repeat(40)}`, budget + 1)).toBe(
			`${"a".repeat(8)}😀${suffix}`,
		);
	});
});
