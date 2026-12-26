/**
 * Images are described for the model each request goes to, not the model active when the image
 * was sent: a switch to a text-only model describes queued and earlier images, and a switch back
 * to a vision model sends the images again without descriptions.
 */
import { describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import type { ImageContent, Message, Model } from "@oh-my-pi/pi-ai";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SecretObfuscator } from "@oh-my-pi/pi-coding-agent/secrets/obfuscator";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { assistantMessage, sonnet, useSessionHarness } from "./helpers/agent-session-8";
import { createTestImageDescriptions } from "./helpers/image-description";

const IMAGE: ImageContent = {
	type: "image",
	mimeType: "image/png",
	data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jD3sAAAAASUVORK5CYII=",
};
const QUESTION = "what is in this image?";
const DESCRIPTION = "a single red pixel";

const vision = sonnet();
const textOnly: Model = { ...vision, id: "text-only-switch-test", input: ["text"] };

function text(message: Message): string {
	if (typeof message.content === "string") return message.content;
	return message.content.map(part => (part.type === "text" ? part.text : `[${part.type}]`)).join("");
}

describe("image descriptions follow the receiving model", () => {
	const harness = useSessionHarness();
	let fixtures = 0;

	/** With `hold`, the first turn stays open until released, so messages can queue behind it. */
	function createFixture(
		startOn: "vision" | "text-only",
		options: { description?: string; obfuscator?: SecretObfuscator; hold?: boolean } = {},
	) {
		vi.spyOn(harness.modelRegistry, "refreshSelectedModelMetadata").mockImplementation(async model => model);
		const descriptions = createTestImageDescriptions({
			modelRegistry: harness.modelRegistry,
			settings: Settings.isolated({ "images.fallbackRouting": "auto" }),
			// Descriptions are cached per artifacts dir; each test describes afresh.
			artifactsDir: path.join(harness.cwd, String(++fixtures)),
			description: options.description ?? DESCRIPTION,
		});
		const firstTurnStarted = Promise.withResolvers<void>();
		const firstTurnReleased = Promise.withResolvers<void>();
		if (!options.hold) firstTurnReleased.resolve();
		const requests: Array<{ model: Model; messages: Message[] }> = [];
		const { session, mock } = harness.create({
			model: startOn === "vision" ? vision : textOnly,
			mock: {
				responses: [
					async () => {
						firstTurnStarted.resolve();
						await firstTurnReleased.promise;
						return { content: ["first done"] };
					},
				],
				handler: { content: ["done"] },
			},
			// Compaction summarizes all but the latest turn, and an over-full turn compacts at once.
			settings: {
				"compaction.enabled": true,
				"compaction.asyncEnabled": false,
				"compaction.autoContinue": false,
				"compaction.methodOrder": ["soft"],
				"compaction.keepRecentTokens": 1,
			},
			agent: {
				convertToLlm,
				transformProviderContext: descriptions.transform,
				streamFn: (model, context, streamOptions) => {
					requests.push({ model, messages: structuredClone(context.messages) });
					return mock.stream(model, context, streamOptions);
				},
			},
			config: { imageDescriptions: descriptions.descriptions, obfuscator: options.obfuscator },
		});
		/** Text of every message carrying the question, across requests sent to `model`. */
		const questionsTo = (model: Model) =>
			requests
				.filter(request => request.model.id === model.id)
				.flatMap(request => request.messages.map(text).filter(message => message.includes(QUESTION)));
		return { session, requests, questionsTo, visionCalls: descriptions.calls, firstTurnStarted, firstTurnReleased };
	}

	/** The history text (and compaction model) of each compaction or branch summary request, as serialized. */
	function captureSummaries() {
		const texts: string[] = [];
		const models: string[] = [];
		vi.spyOn(compactionModule, "compact").mockImplementation(async (preparation, model, _r, _i, _s, options) => {
			models.push(model.id);
			const messages = [...preparation.messagesToSummarize, ...preparation.turnPrefixMessages];
			texts.push(compactionModule.serializeConversation(options!.convertToLlm!(messages)));
			const { firstKeptEntryId, tokensBefore } = preparation;
			return { summary: "compacted", firstKeptEntryId, tokensBefore, details: {} };
		});
		vi.spyOn(compactionModule, "generateBranchSummary").mockImplementation(async (entries, options) => {
			const messages = entries.flatMap(entry => compactionModule.getMessageFromEntry(entry) ?? []);
			texts.push(compactionModule.serializeConversation(options.convertToLlm!(messages)));
			return { summary: "summarized", readFiles: [], modifiedFiles: [] };
		});
		return { texts, models };
	}

	it.each(["followUp", "steer"] as const)("describes a %s queued on vision for the text-only receiver", async mode => {
		const f = createFixture("vision", { hold: true });
		const firstTask = f.session.prompt("start the first task");
		await f.firstTurnStarted.promise;
		await f.session[mode](QUESTION, [IMAGE]);
		await f.session.setModel(textOnly);
		f.firstTurnReleased.resolve();
		await firstTask;
		await f.session.agent.waitForIdle();

		const [delivered] = f.questionsTo(textOnly);
		expect(delivered).toContain(DESCRIPTION);
		expect(delivered).not.toContain("[image]");
		expect(f.visionCalls).toHaveLength(1);
	});

	it("describes an image already in history once a text-only model takes over, and only once", async () => {
		const f = createFixture("vision");
		await f.session.prompt(QUESTION, { images: [IMAGE] });
		expect(f.questionsTo(vision)).toEqual([expect.stringContaining("[image]")]);
		expect(f.visionCalls).toHaveLength(0);

		await f.session.setModel(textOnly);
		await f.session.prompt("and now?");
		await f.session.prompt("anything else?");
		const described = expect.stringContaining(DESCRIPTION);
		expect(f.questionsTo(textOnly)).toEqual([described, described]);

		// A text-only turn that fills the context auto-compacts, summarizing the image by the same description.
		const summaries = captureSummaries();
		const compacted = Promise.withResolvers<void>();
		f.session.subscribe(event => {
			if (event.type === "auto_compaction_end") compacted.resolve();
		});
		const usage = { ...assistantMessage().usage, input: 195_000, output: 1_000, totalTokens: 196_000 };
		const full = assistantMessage("Done.", { model: textOnly.id, usage });
		f.session.agent.emitExternalEvent({ type: "message_end", message: full });
		f.session.agent.emitExternalEvent({ type: "agent_end", messages: [full] });
		await compacted.promise;
		expect(summaries).toEqual({ models: [textOnly.id], texts: [described] });
		expect(f.visionCalls).toHaveLength(1);
	});

	it("sends the image itself, undescribed, once a vision model takes over", async () => {
		// The description reads a secret off the image; summaries must redact it.
		const secret = "sk-live-4f9c2e7a1b8d6053";
		const described = "a terminal showing the token";
		const f = createFixture("text-only", {
			description: `${described} ${secret}`,
			obfuscator: new SecretObfuscator([{ type: "plain", content: secret }]),
		});
		await f.session.prompt(QUESTION, { images: [IMAGE] });
		expect(f.questionsTo(textOnly)).toEqual([expect.stringContaining(described)]);

		await f.session.setModel(vision);
		await f.session.prompt("and now?");
		const visionMessages = f.requests.filter(request => request.model.id === vision.id)[0].messages.map(text);
		expect(visionMessages).toContainEqual(expect.stringContaining("[image]"));
		expect(visionMessages.join("\n")).not.toContain(described);

		// A vision compaction model of a text-only session still summarizes the image by its description.
		const summaries = captureSummaries();
		await f.session.setModel({ ...textOnly, compactionModel: `${vision.provider}/${vision.id}` });
		await f.session.compact();
		expect(summaries).toEqual({ models: [vision.id], texts: [expect.stringContaining(described)] });
		expect(summaries.texts[0]).not.toContain(secret);
		expect(f.visionCalls).toHaveLength(1);
	});

	it("asks for no description when the compaction model can see images", async () => {
		const f = createFixture("vision");
		await f.session.prompt(QUESTION, { images: [IMAGE] });
		await f.session.prompt("and now?");
		const summaries = captureSummaries();

		await f.session.compact();

		expect(summaries.texts).toEqual([expect.stringContaining(QUESTION)]);
		expect(summaries.texts[0]).not.toContain(DESCRIPTION);
		expect(f.visionCalls).toHaveLength(0);
	});

	it("summarizes an abandoned branch's image by its description for a text-only model", async () => {
		const f = createFixture("vision");
		await f.session.prompt("start here");
		await f.session.prompt(QUESTION, { images: [IMAGE] });
		const summaries = captureSummaries();
		await f.session.setModel(textOnly);

		await f.session.navigateTree(f.session.sessionManager.getTree()[0]!.entry.id, { summarize: true });

		expect(summaries.texts).toEqual([expect.stringContaining(DESCRIPTION)]);
	});
});
