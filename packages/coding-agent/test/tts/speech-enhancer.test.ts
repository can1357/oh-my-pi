import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "bun:test";
import type { Model } from "@oh-my-pi/pi-ai";
import * as ai from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { BlockAccumulator, SpeechEnhancer } from "@oh-my-pi/pi-coding-agent/tts/speech-enhancer";

const authStorages: AuthStorage[] = [];
const modelConfigDirs: string[] = [];

async function createRegistry(settings: Settings, models: Model[]): Promise<ModelRegistry> {
	const authStorage = await AuthStorage.create(":memory:");
	authStorages.push(authStorage);
	for (const model of models) {
		authStorage.keys.setRuntime(model.provider, model.provider === "local" ? "local-inference" : "test-key");
	}
	const configDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-speech-enhancer-"));
	modelConfigDirs.push(configDir);
	const registry = new ModelRegistry(authStorage, path.join(configDir, "models.yml"), {
		settings,
		cacheDbPath: ":memory:",
	});
	vi.spyOn(registry, "getAvailable").mockReturnValue(models);
	return registry;
}

afterEach(() => {
	vi.restoreAllMocks();
	for (const authStorage of authStorages.splice(0)) authStorage.close();
	for (const configDir of modelConfigDirs.splice(0)) fs.rmSync(configDir, { recursive: true, force: true });
});

describe("SpeechEnhancer rewriting", () => {
	/** Rewrite `**text**` with `tiny` as the tiny role among `available`; returns the result and the completeSimple call. */
	async function rewrite(tiny: Model, available: Model[], text: string) {
		const settings = Settings.isolated({ modelRoles: { tiny: `${tiny.provider}/${tiny.id}` } });
		const registry = await createRegistry(settings, available);
		const complete = vi
			.spyOn(ai, "completeSimple")
			.mockResolvedValue({ stopReason: "stop", content: [{ type: "text", text }] } as never);
		const rewritten = await new SpeechEnhancer({ settings, registry, sessionId: "session" }).rewrite(`**${text}**`);
		expect(rewritten).toBe(text);
		return complete.mock.calls[0]!;
	}

	it("uses a reasoning-safe rewrite budget when the catalog disables reasoning", async () => {
		const model = { ...getBundledModel("anthropic", "claude-sonnet-4-5")!, reasoning: false };
		const [, , options] = await rewrite(model, [model], "Spoken text");
		expect(options).toMatchObject({ disableReasoning: true, maxTokens: 1536 });
	});

	it("selects an available local-inference tiny model", async () => {
		const localModel = getBundledModel("local", "lfm2.5-230m")!;
		const [model] = await rewrite(
			localModel,
			[localModel, getBundledModel("anthropic", "claude-haiku-4-5")!],
			"Local spoken text",
		);
		expect(model).toBe(localModel);
	});
});

/** Push each delta in order; returns blocks completed by pushes plus the flush tail. */
function feed(...deltas: string[]): { blocks: string[]; tail: string | null } {
	const acc = new BlockAccumulator();
	const blocks = deltas.flatMap(delta => acc.push(delta));
	return { blocks, tail: acc.flush() };
}

describe("BlockAccumulator", () => {
	it.each([
		[
			"blank-line paragraphs in order",
			"First paragraph.\n\nSecond paragraph.\n\n",
			["First paragraph.", "Second paragraph."],
		],
		[
			"a ``` fence with an internal blank line as one block",
			"Intro text.\n\n```ts\nconst a = 1;\n\nconst b = 2;\n```\n\nOutro text.\n\n",
			["Intro text.", "```ts\nconst a = 1;\n\nconst b = 2;\n```", "Outro text."],
		],
		[
			"a ~~~ fence as one block",
			"~~~\nfirst line\n\nsecond line\n~~~\n\nAfter.\n\n",
			["~~~\nfirst line\n\nsecond line\n~~~", "After."],
		],
		[
			"a ``` line inside an open ~~~ fence without closing it",
			"~~~\n```\nstill code\n\nstill code too\n~~~\n\nAfter.\n\n",
			["~~~\n```\nstill code\n\nstill code too\n~~~", "After."],
		],
	])("emits %s", (_label, input, blocks) => {
		expect(feed(input)).toEqual({ blocks, tail: null });
	});

	it("keeps single-newline lines (a multi-line list) in one block until flush", () => {
		expect(feed("- item one\n- item two\n- item three\n")).toEqual({
			blocks: [],
			tail: "- item one\n- item two\n- item three",
		});
	});

	it("one-character deltas yield the same blocks and flush tail as a single push", () => {
		const input = "Intro text.\n\n```ts\nconst a = 1;\n\nconst b = 2;\n```\n\nOutro text.\nTrailing partial";
		expect(feed(...input.split(""))).toEqual(feed(input));
	});

	it("flushPartial returns null mid-fence and preserves fence state for the eventual close", () => {
		const acc = new BlockAccumulator();
		expect(acc.push("```ts\nconst x = 1;\nconst y")).toEqual([]);
		expect(acc.flushPartial()).toBeNull();
		expect(acc.push(" = 2;\n```\n\n")).toEqual(["```ts\nconst x = 1;\nconst y = 2;\n```"]);
	});

	it("flushPartial drains a pending line outside a fence, and later pushes continue cleanly", () => {
		const acc = new BlockAccumulator();
		expect(acc.push("Stalled sentence with no newline")).toEqual([]);
		expect(acc.flushPartial()).toBe("Stalled sentence with no newline");
		expect(acc.push("Fresh paragraph after the stall.\n\n")).toEqual(["Fresh paragraph after the stall."]);
		expect(acc.flush()).toBeNull();
	});

	it("flush drops an unterminated fence from its opening line but keeps preceding prose", () => {
		expect(feed("Prose before the code:\n```ts\nconst broken = ")).toEqual({
			blocks: [],
			tail: "Prose before the code:",
		});
	});
});
