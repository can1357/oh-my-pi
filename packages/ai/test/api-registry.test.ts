import { afterEach, describe, expect, test } from "bun:test";
import {
	type CustomStreamSimpleFn,
	clearCustomApis,
	getCustomApi,
	registerCustomApi,
	unregisterCustomApis,
} from "@oh-my-pi/pi-ai/api-registry";
import { sendsAudioInputOnWire, sendsVideoInputOnWire } from "@oh-my-pi/pi-ai/providers/vision-guard";
import type { Api, AssistantMessageEventStream, Model } from "@oh-my-pi/pi-ai/types";

afterEach(() => {
	clearCustomApis();
});

describe("custom API registry", () => {
	const streamSimple: CustomStreamSimpleFn = () => ({}) as unknown as AssistantMessageEventStream;

	test("rejects registrations that collide with built-in API names", () => {
		expect(() => registerCustomApi("openai-responses", streamSimple)).toThrow(
			'Cannot register custom API "openai-responses": built-in API names are reserved.',
		);
	});

	test("unregisters one source without losing the other, then clears all custom registrations", () => {
		registerCustomApi("custom-a", streamSimple, "ext-a");
		registerCustomApi("custom-b", streamSimple, "ext-b");
		unregisterCustomApis("ext-a");
		expect(getCustomApi("custom-a")).toBeUndefined();
		expect(getCustomApi("custom-b")).toMatchObject({ streamSimple });
		registerCustomApi("custom-a", streamSimple, "ext-a");
		clearCustomApis();
		expect(getCustomApi("custom-a")).toBeUndefined();
		expect(getCustomApi("custom-b")).toBeUndefined();
	});

	test("an extension-registered API carries the audio and video its models declare", () => {
		const model = {
			id: "gemini-4-neon",
			name: "Gemini 4 Neon",
			api: "antigravity-acp-provider",
			provider: "antigravity-acp-provider",
			baseUrl: "",
			reasoning: true,
			input: ["text", "image", "audio", "video"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 1_000_000,
			maxTokens: 65_536,
		} as unknown as Model<Api>;
		expect(sendsAudioInputOnWire(model)).toBe(false);
		expect(sendsVideoInputOnWire(model)).toBe(false);
		registerCustomApi("antigravity-acp-provider", streamSimple, "ext");
		expect(sendsAudioInputOnWire(model)).toBe(true);
		expect(sendsVideoInputOnWire(model)).toBe(true);
		const textOnly = { ...model, input: ["text", "image"] } as Model<Api>;
		expect(sendsAudioInputOnWire(textOnly)).toBe(false);
		expect(sendsVideoInputOnWire(textOnly)).toBe(false);
	});
});
