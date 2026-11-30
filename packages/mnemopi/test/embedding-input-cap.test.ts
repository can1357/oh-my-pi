import { describe, expect, it } from "bun:test";
import { embed } from "@oh-my-pi/pi-mnemopi/core/embeddings";
import { withMnemopiRuntimeOptions } from "@oh-my-pi/pi-mnemopi/core/runtime-options";
import { environment } from "./helpers/Umnemopi1";

async function captureInput(input: string, env?: string, maxInputChars?: number) {
	using _settings = environment({ MNEMOPI_EMBEDDING_MAX_INPUT_CHARS: env });
	const sent: string[][] = [];
	const provider = async function* (texts: readonly string[]) {
		sent.push([...texts]);
		yield texts.map(text => [text.length]);
	};
	await withMnemopiRuntimeOptions({ embeddings: { maxInputChars, provider: { embed: provider } } }, () =>
		embed(["short", input]),
	);
	expect(sent).toHaveLength(1);
	expect(sent[0]?.[0]).toBe("short");
	return sent[0]?.[1] ?? "";
}

describe("embed() input cap (#3126)", () => {
	it.each([
		["default", undefined, undefined, 8192],
		["environment override", "1024", undefined, 1024],
		["disabled", "0", undefined, 40_000],
		["runtime override", undefined, 256, 256],
	] as const)("preserves both transcript ends with the %s cap", async (_name, env, cap, length) => {
		const input = `opening${"x".repeat(39_988)}final`;
		const seen = await captureInput(input, env, cap);
		expect(seen).toHaveLength(length);
		if (env === "0") expect(seen).toBe(input);
		else expect(seen).toMatch(/^openingx+\s+\[\.\.\.\]\s+x+final$/);
	});

	it("does not split surrogate pairs at either end of the default clip (#19455)", async () => {
		const head = "a".repeat(4090);
		const seen = await captureInput(`${head}${"🔍".repeat(4000)}b`);
		expect(seen.isWellFormed()).toBe(true);
		expect(seen.startsWith(`${head}\n`)).toBe(true);
		expect(seen.endsWith("🔍b")).toBe(true);
		expect(seen).toHaveLength(8190);
	});

	it("does not split a surrogate pair in the tiny tail-only clip (#19455)", async () => {
		expect(await captureInput("🔍".repeat(20), undefined, 9)).toBe("🔍".repeat(4));
	});
});
