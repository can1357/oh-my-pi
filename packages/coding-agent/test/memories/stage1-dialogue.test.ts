import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { lookup } from "@oh-my-pi/pi-coding-agent/config/registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { buildStage1RolloutItems } from "@oh-my-pi/pi-coding-agent/memories";
import { cfgMemoriesStage1Input } from "@oh-my-pi/pi-coding-agent/memories/settings";

function line(message: unknown): string {
	return JSON.stringify({ type: "message", message });
}

describe("stage-1 dialogue input", () => {
	let tempDir: string;

	beforeEach(async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-stage1-dialogue-test-"));
	});

	afterEach(async () => {
		await fs.rm(tempDir, { recursive: true, force: true });
	});

	async function writeRollout(lines: string[]): Promise<string> {
		const filePath = path.join(tempDir, "rollout.jsonl");
		await Bun.write(filePath, `${lines.join("\n")}\n`);
		return filePath;
	}

	it("keeps only what the user and the assistant said", async () => {
		const filePath = await writeRollout([
			'{"type":"session","id":"s"}',
			line({ role: "system", content: "harness rules" }),
			line({ role: "developer", content: [{ type: "text", text: "developer note" }] }),
			line({ role: "user", content: "Find the broken build step" }),
			line({
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "private analysis", thinkingSignature: "signed-reasoning" },
					{ type: "text", text: "I found the failing step" },
					{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: "bun check" } },
				],
			}),
			line({ role: "toolResult", toolName: "bash", content: [{ type: "text", text: "type error in build.ts" }] }),
			line({ role: "assistant", content: [{ type: "toolCall", id: "call-2", name: "read", arguments: {} }] }),
			line({
				role: "user",
				content: [
					{ type: "image", data: "aGk=", mimeType: "image/png" },
					{ type: "text", text: "  Same error on CI  " },
				],
			}),
			line({
				role: "assistant",
				content: [
					{ type: "redactedThinking", data: "opaque-reasoning" },
					{ type: "text", text: "Fix build.ts before running again" },
				],
			}),
		]);

		expect(JSON.parse(await buildStage1RolloutItems(filePath, 1000, "dialogue"))).toEqual([
			{ role: "user", text: "Find the broken build step" },
			{ role: "assistant", text: "I found the failing step" },
			{ role: "user", text: "Same error on CI" },
			{ role: "assistant", text: "Fix build.ts before running again" },
		]);
	});

	it("skips malformed records and blocks between valid turns", async () => {
		const filePath = await writeRollout([
			line({ role: "user", content: "Before the malformed row" }),
			line({ role: "user" }),
			line({ role: "user", content: null }),
			line({ role: "assistant", content: { type: "text", text: "not an array" } }),
			line({
				role: "user",
				content: [
					null,
					{ type: "image", data: "aGk=" },
					{ type: "text", text: 42 },
					{ type: "text", text: "Kept partial block" },
				],
			}),
			line({ role: "assistant", content: [{ type: "text", text: "After the malformed row" }] }),
		]);

		expect(JSON.parse(await buildStage1RolloutItems(filePath, 1000, "dialogue"))).toEqual([
			{ role: "user", text: "Before the malformed row" },
			{ role: "user", text: "Kept partial block" },
			{ role: "assistant", text: "After the malformed row" },
		]);
	});

	it("fits the whole conversation where the full input is cut down to tool output", async () => {
		const turns = Array.from({ length: 40 }, (_, i) => `turn ${i}: decision ${i}`);
		const lines = turns.flatMap((text, i) => [
			line({ role: i % 2 ? "assistant" : "user", content: [{ type: "text", text }] }),
			line({ role: "toolResult", toolName: "bash", content: [{ type: "text", text: `log ${i}\n`.repeat(250) }] }),
		]);
		const filePath = await writeRollout(lines);

		expect(await buildStage1RolloutItems(filePath, 2000)).not.toContain(turns[20]);
		const dialogue: Array<{ role: string; text: string }> = JSON.parse(
			await buildStage1RolloutItems(filePath, 2000, "dialogue"),
		);
		expect(dialogue.map(item => item.text)).toEqual(turns);
	});
});

describe("memories.stage1Input", () => {
	it("defaults to full, accepts dialogue, and rejects unknown modes", () => {
		expect(cfgMemoriesStage1Input.get(Settings.isolated())).toBe("full");
		expect(cfgMemoriesStage1Input.get(Settings.isolated({ "memories.stage1Input": "dialogue" }))).toBe("dialogue");
		expect(() => lookup("memories.stage1Input")?.override(Settings.isolated(), "summary")).toThrow(
			"Invalid value for memories.stage1Input",
		);
	});
});
