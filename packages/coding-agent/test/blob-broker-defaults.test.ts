import { describe, expect, it } from "bun:test";
import type { Context, ImageContent, Model } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import {
	createImageUrlServiceFromSettings,
	resolveBlobBrokerConfigs,
} from "@oh-my-pi/pi-coding-agent/blob-broker/service";
import { cfgImagesUrlsBackends, cfgImagesUrlsEnabled } from "@oh-my-pi/pi-coding-agent/blob-broker/settings";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as os from "node:os";

const PNG_B64 = Buffer.from("blob-broker-defaults-test-bytes").toString("base64");

function makeModel(): Model {
	return buildModel({
		id: "test-model",
		name: "Test Model",
		api: "anthropic-messages",
		provider: "anthropic",
		baseUrl: "https://example.invalid",
		reasoning: false,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 100_000,
		maxTokens: 8_192,
	});
}

function imageContext(): Context {
	return {
		messages: [
			{
				role: "user",
				content: [
					{ type: "text", text: "look" },
					{ type: "image", data: PNG_B64, mimeType: "image/png" } as ImageContent,
				],
				timestamp: 0,
			},
		],
	};
}

describe("image URL defaults", () => {
	it("does not fall through to a public upload host", () => {
		expect(cfgImagesUrlsBackends.default).toEqual(["provider-files", "tailscale", "cloudflared"]);
	});

	// The reported route: image URLs enabled, the default chain's backends all unusable
	// (provider-files without credentials, tunnels without a binary), no override — the
	// image must stay inline, and Litterbox is structurally out of the chain.
	it("keeps images inline when the default chain has no usable backend", async () => {
		const settings = Settings.isolated({});
		cfgImagesUrlsEnabled.set(settings, true);
		const projectDir = os.tmpdir();

		const service = createImageUrlServiceFromSettings(settings, projectDir, async () => undefined);
		expect(service).toBeDefined();
		expect(resolveBlobBrokerConfigs(settings, projectDir).map(config => config.kind)).toEqual([
			"tailscale",
			"cloudflared",
		]);

		const decorated = await service!.decorateContext(imageContext(), makeModel());
		const content = decorated.messages[0]?.content;
		const image = Array.isArray(content) ? content[1] : undefined;
		expect(image?.type).toBe("image");
		expect((image as ImageContent).url).toBeUndefined();
		expect((image as ImageContent).providerFile).toBeUndefined();
		expect((image as ImageContent).data).toBe(PNG_B64);
		await service!.stop();
	}, 20_000);

	// An explicit litterbox entry reaches the broker chain unchanged (the uploader itself
	// is covered by blob-uploaders-anonymous.test.ts against a local fake fetch).
	it("an explicit litterbox override still reaches the broker chain", () => {
		const settings = Settings.isolated({ "images.urls.backends": ["litterbox"] });
		expect(resolveBlobBrokerConfigs(settings, os.tmpdir()).map(config => config.kind)).toEqual(["litterbox"]);
	});
});
