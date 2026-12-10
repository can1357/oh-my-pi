import { describe, expect, test } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { buildAsyncLateResultMessage } from "@oh-my-pi/pi-coding-agent/session/async-job-delivery";
import { cfgAsyncNativeTools, nativeAsyncToolsEnabled } from "@oh-my-pi/pi-coding-agent/tools/settings";

const nativeModel = { compat: { supportsAsyncTools: true } };
const legacyModel = { compat: { supportsAsyncTools: false } };

describe("nativeAsyncToolsEnabled", () => {
	test("off by default, even on a native-capable model", () => {
		const settings = Settings.isolated();
		expect(cfgAsyncNativeTools.get(settings)).toBe(false);
		expect(nativeAsyncToolsEnabled(settings, nativeModel)).toBe(false);
	});

	test("requires the setting and model compat together", () => {
		const settings = Settings.isolated();
		cfgAsyncNativeTools.set(settings, true);
		expect(nativeAsyncToolsEnabled(settings, nativeModel)).toBe(true);
		expect(nativeAsyncToolsEnabled(settings, legacyModel)).toBe(false);
		expect(nativeAsyncToolsEnabled(settings, { compat: undefined })).toBe(false);
		expect(nativeAsyncToolsEnabled(settings, undefined)).toBe(false);
	});
});

describe("buildAsyncLateResultMessage", () => {
	test("completed late result carries the original toolCallId and final status", () => {
		const message = buildAsyncLateResultMessage({
			jobId: "bash-1",
			toolCallId: "toolu_1",
			toolName: "bash",
			result: "done",
			failed: false,
			epoch: 0,
		});
		expect(message.role).toBe("toolResult");
		expect(message.toolCallId).toBe("toolu_1");
		expect(message.toolName).toBe("bash");
		expect(message.status).toBe("completed");
		expect(message.isError).toBe(false);
		expect(message.content).toEqual([{ type: "text", text: "done" }]);
	});

	test("failed late result is marked failed and isError", () => {
		const message = buildAsyncLateResultMessage({
			jobId: "bash-2",
			toolCallId: "toolu_2",
			toolName: "bash",
			result: "boom",
			failed: true,
			epoch: 0,
		});
		expect(message.status).toBe("failed");
		expect(message.isError).toBe(true);
	});
});
