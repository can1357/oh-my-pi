import type { SentImages } from "@oh-my-pi/pi-coding-agent/session/sent-images";
import { afterEach, expect, it, vi } from "bun:test";
import type { Context, ImageContent } from "@oh-my-pi/pi-ai";
import * as fs from "node:fs";
import { LiveImageUrlService } from "@oh-my-pi/pi-coding-agent/blob-broker/live-service";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SnapcompactInlineTransformer } from "@oh-my-pi/pi-coding-agent/session/snapcompact-inline";
import * as snapcompact from "@oh-my-pi/snapcompact";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { captureFetchBodies, LeanSessionKit } from "./helpers/sdk-lean-session";

afterEach(() => vi.restoreAllMocks());

/** A custom OpenAI-compatible provider, so no bundled catalog row decides the request path. */
const PROXY = {
	baseUrl: "https://capture-proxy.example/v1",
	api: "openai-completions",
	auth: "none",
	models: [{ id: "flash", contextWindow: 128_000, maxTokens: 16_384 }],
};
/** Opening of the auto-learn capture prompt (`autolearn-nudge-autocontinue.md`). */
const CAPTURE_MARKER = "Automated capture turn";

it("runs the primary's snapcompact transform on the auto-learn capture request", async () => {
	await using kit = new LeanSessionKit("pi-autolearn-capture-context-", {
		registry: (authStorage, modelsPath) => {
			// The registry reads its config as it is built, before any await could write it.
			fs.writeFileSync(modelsPath, Bun.YAML.stringify({ providers: { "capture-proxy": PROXY } }));
			return new ModelRegistry(authStorage, modelsPath, { cacheDbPath: ":memory:" });
		},
	});
	const captured = Promise.withResolvers<void>();
	const bodies = captureFetchBodies(sent => sent.some(body => body.includes(CAPTURE_MARKER)) && captured.resolve(), {
		url: PROXY.baseUrl,
	});
	vi.spyOn(SnapcompactInlineTransformer.prototype, "transform").mockImplementation(
		async (context: Context): Promise<Context> => ({
			...context,
			systemPrompt: [...(context.systemPrompt ?? []), "snapcompact-ran"],
		}),
	);
	const session = await kit.start({
		settings: Settings.isolated({
			"compaction.enabled": false,
			"autolearn.enabled": true,
			"autolearn.autoContinue": true,
			"autolearn.minToolCalls": 0,
		}),
		model: kit.modelRegistry.find("capture-proxy", "flash"),
	});
	await session.sendUserMessage("hello");
	// The capture runs in the background after the primary turn ends.
	await captured.promise;

	const primary = bodies.find(body => body.includes("hello") && !body.includes(CAPTURE_MARKER));
	const capture = bodies.find(body => body.includes(CAPTURE_MARKER));
	expect(primary).toContain("snapcompact-ran");
	expect(capture).toContain("snapcompact-ran");
});

it("sends the capture's tool results in the forms the primary sent them", async () => {
	await using kit = new LeanSessionKit("pi-autolearn-capture-forms-", {
		registry: (authStorage, modelsPath) => {
			const vision = {
				...PROXY,
				models: [{ ...PROXY.models[0], input: ["text", "image"], contextWindow: 1_000_000 }],
			};
			fs.writeFileSync(modelsPath, Bun.YAML.stringify({ providers: { "capture-proxy": vision } }));
			return new ModelRegistry(authStorage, modelsPath);
		},
	});
	let captured = Promise.withResolvers<void>();
	const bodies = captureFetchBodies(sent => sent.at(-1)!.includes(CAPTURE_MARKER) && captured.resolve(), {
		url: PROXY.baseUrl,
	});
	const session = await kit.start({
		settings: Settings.isolated({
			"compaction.enabled": false,
			"autolearn.enabled": true,
			"autolearn.autoContinue": true,
			"autolearn.minToolCalls": 0,
			"images.noAutoResize": true,
			"snapcompact.toolResults": true,
			"snapcompact.shape": "6x12-dim",
		}),
		model: kit.modelRegistry.find("capture-proxy", "flash"),
	});
	const { capacity } = snapcompact.geometry(snapcompact.resolveShape(undefined, "6x12-dim"));
	const addResult = (id: string, frames: number) => {
		const text = Array.from({ length: Math.ceil((capacity * frames) / 7) }, (_, i) => `w${(i * 7919) % 100_000}`);
		session.agent.appendMessage({
			...createAssistantMessage(""),
			content: [{ type: "toolCall", id, name: "grep", arguments: {} }],
			stopReason: "toolUse",
		});
		session.agent.appendMessage({
			role: "toolResult",
			toolCallId: id,
			toolName: "grep",
			content: [{ type: "text", text: text.join(" ") }],
			isError: false,
			timestamp: Date.now(),
		});
	};
	const turn = async (text: string, images: ImageContent[] = []) => {
		captured = Promise.withResolvers<void>();
		await session.sendUserMessage([{ type: "text", text }, ...images]);
		await captured.promise;
	};
	const screenshot: ImageContent = {
		type: "image",
		data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
		mimeType: "image/png",
	};

	// The host takes 5 images. c1 and c2 go out as 2 frames each, the screenshots push c2 back to text, and the room
	// it left goes to c3. Planned afresh, c2 claims that room first and c3 stays text.
	addResult("c1", 1.7);
	addResult("c2", 1.7);
	await turn("first");
	await turn("second", [screenshot, screenshot]);
	addResult("c3", 0.9);
	await turn("third");

	const images = (body: string | undefined) => body!.split('"type":"image_url"').length - 1;
	const primary = bodies.findLast(body => !body.includes(CAPTURE_MARKER));
	const capture = bodies.findLast(body => body.includes(CAPTURE_MARKER));
	expect(images(primary)).toBe(5);
	expect(images(capture)).toBe(5);
});

it("lets the capture read the primary's image references without changing them", async () => {
	await using kit = new LeanSessionKit("pi-autolearn-capture-references-", {
		registry: (authStorage, modelsPath) => {
			fs.writeFileSync(modelsPath, Bun.YAML.stringify({ providers: { "capture-proxy": PROXY } }));
			return new ModelRegistry(authStorage, modelsPath);
		},
	});
	const captured = Promise.withResolvers<void>();
	captureFetchBodies(sent => sent.some(body => body.includes(CAPTURE_MARKER)) && captured.resolve(), {
		url: PROXY.baseUrl,
	});
	const decorated: Array<{ capture: boolean; sent: SentImages | undefined }> = [];
	vi.spyOn(LiveImageUrlService.prototype, "decorateContext").mockImplementation(async (context, _model, sent) => {
		decorated.push({
			capture: JSON.stringify(context.messages).includes(CAPTURE_MARKER),
			sent,
		});
		return context;
	});
	const session = await kit.start({
		settings: Settings.isolated({
			"compaction.enabled": false,
			"autolearn.enabled": true,
			"autolearn.autoContinue": true,
			"autolearn.minToolCalls": 0,
		}),
		model: kit.modelRegistry.find("capture-proxy", "flash"),
	});
	await session.sendUserMessage("hello");
	await captured.promise;

	const [primary] = decorated.filter(({ capture }) => !capture);
	const [capture] = decorated.filter(({ capture }) => capture);
	expect(capture!.sent).toBeDefined();
	expect(capture!.sent).not.toBe(primary!.sent);
});
