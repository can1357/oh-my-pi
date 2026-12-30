import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { Api, AssistantMessage, Model } from "@oh-my-pi/pi-ai";
import * as ai from "@oh-my-pi/pi-ai";
import { EditTool } from "@oh-my-pi/pi-coding-agent/edit";
import { attemptEditAutoRepair } from "@oh-my-pi/pi-coding-agent/edit/auto-repair";
import type { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { CostCapError, CostGate } from "@oh-my-pi/pi-coding-agent/session/cost-gate";
import type { ModelUsageEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage } from "./helpers/agent-session-setup";

const PREV = ["export function beta(b: number): number {", "\tconst doubled = b * 2;", "\treturn doubled;", "}"].join(
	"\n",
);

const BROKEN = PREV.replace("const doubled = b * 2;", "const doubled = (b * 2;");

const FIXED = BROKEN.replace("(b * 2;", "(b * 2);");

const REPAIR_MODEL = {
	id: "repair-model",
	name: "Repair Model",
	api: "openai-responses",
	provider: "llama.cpp",
	baseUrl: "http://127.0.0.1:8080/v1",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 4096,
	maxTokens: 1024,
} as Model<Api>;

/** A session whose `smol` role resolves to {@link REPAIR_MODEL}, with auto-repair on. */
function repairSession(settings: Settings, extra: Partial<ToolSession>): ToolSession {
	settings.setModelRole("smol", "llama.cpp/repair-model");
	return {
		settings,
		modelRegistry: {
			getAvailable: () => [REPAIR_MODEL],
			getApiKey: async () => "test-key",
			resolver: () => async () => "test-key",
		} as unknown as ModelRegistry,
		getSessionId: () => "sess",
		...extra,
	} as unknown as ToolSession;
}

/** A retryable provider failure that still billed the session. */
function billedOverload(cost: number): AssistantMessage {
	const message = createAssistantMessage("");
	message.stopReason = "error";
	message.errorStatus = 529;
	message.errorMessage = "Anthropic stream error (overloaded_error): Overloaded";
	message.usage.cost.total = cost;
	return message;
}

afterEach(() => {
	vi.restoreAllMocks();
});

/** Run one auto-repair of a broken file; `respond` answers each provider call (1-based). */
async function repairWith(session: ToolSession, respond: (call: number) => AssistantMessage) {
	using tempDir = TempDir.createSync("omp-edit-repair-");
	const filePath = path.join(tempDir.path(), "sample.ts");
	await Bun.write(filePath, BROKEN);
	let providerCalls = 0;
	vi.spyOn(ai, "completeSimple").mockImplementation(() => Promise.resolve(respond(++providerCalls)));
	const outcome = await attemptEditAutoRepair({
		session,
		snapshot: { path: filePath, prev: PREV, next: BROKEN },
		writethrough: () => {
			throw new Error("repair wrote a file it should not have");
		},
	}).then(
		repaired => ({ repaired, error: undefined as unknown }),
		(error: unknown) => ({ repaired: undefined, error }),
	);
	return { ...outcome, providerCalls };
}

describe("edit auto-repair", () => {
	it("does not send another repair request when the cost cap is reached before the retry", async () => {
		const settings = Settings.isolated({ "edit.autoRepair.enabled": true, "session.maxCost": 1 });
		const costGate = new CostGate(settings, 0, () => {});
		// The first attempt is billed $0.40 and fails transiently while a sibling request spends
		// $0.70. Only a repair that records the failed attempt's cost before deciding to retry sees
		// $1.10 against the $1 cap and refuses the second request.
		const { error, providerCalls } = await repairWith(repairSession(settings, { costGate }), call => {
			if (call === 1) costGate.record(0.7);
			return billedOverload(0.4);
		});
		expect(providerCalls).toBe(1);
		expect(error).toBeInstanceOf(CostCapError);
		expect(costGate.spent).toBeCloseTo(1.1, 10);
	}, 20_000);

	it("journals every billed repair attempt once as `edit-repair`, the retried failure included", async () => {
		const sessionManager = SessionManager.inMemory();
		const session = repairSession(Settings.isolated({ "edit.autoRepair.enabled": true }), { sessionManager });
		// The first request fails transiently and is replaced by its retry; neither candidate parses,
		// so the repair gives up after its feedback retry.
		const { repaired, error } = await repairWith(session, call => {
			if (call === 1) return billedOverload(0.4);
			const unusable = createAssistantMessage("(((");
			unusable.usage.cost.total = 0.1;
			return unusable;
		});
		expect(error).toBeUndefined();
		expect(repaired).toBeUndefined();
		const journaled = sessionManager
			.getEntries()
			.filter((entry): entry is ModelUsageEntry => entry.type === "model_usage");
		expect(journaled.map(entry => [entry.purpose, entry.stopReason, entry.usage.cost.total])).toEqual([
			["edit-repair", "error", 0.4],
			["edit-repair", "stop", 0.1],
			["edit-repair", "stop", 0.1],
		]);
		expect(journaled.every(entry => entry.completion === undefined)).toBe(true);
		expect(sessionManager.getUsageStatistics().cost).toBeCloseTo(0.6, 10);
	}, 20_000);

	it("repairs a parse regression on disk when the file is untouched during repair", async () => {
		using tempDir = TempDir.createSync("omp-edit-repair-");
		const filePath = path.join(tempDir.path(), "sample.ts");
		await Bun.write(filePath, BROKEN);
		let writethroughCalls = 0;
		const completeSpy = vi
			.spyOn(ai, "completeSimple")
			.mockImplementation(() => Promise.resolve(createAssistantMessage(FIXED)));
		const session = repairSession(Settings.isolated({ "edit.autoRepair.enabled": true }), {});
		const outcome = await attemptEditAutoRepair({
			session,
			snapshot: { path: filePath, prev: PREV, next: BROKEN },
			writethrough: async (dst, content) => {
				writethroughCalls++;
				await Bun.write(dst, content);
				return { finalContent: content };
			},
		});
		expect(completeSpy).toHaveBeenCalledTimes(1);
		expect(writethroughCalls).toBe(1);
		expect(outcome).toEqual({
			status: "repaired",
			model: "llama.cpp/repair-model",
			attempts: 1,
			diff: expect.any(String),
		});
		expect(await Bun.file(filePath).text()).toBe(FIXED);
	});

	it("skips writing the repair when the file changes concurrently on disk", async () => {
		using tempDir = TempDir.createSync("omp-edit-repair-");
		const filePath = path.join(tempDir.path(), "sample.ts");
		await Bun.write(filePath, BROKEN);
		const concurrentSave = "export function beta(b: number): number {\n\treturn b * 3;\n}\n";
		let writethroughCalls = 0;
		const completeSpy = vi.spyOn(ai, "completeSimple").mockImplementation(async () => {
			await Bun.write(filePath, concurrentSave);
			return createAssistantMessage(FIXED);
		});
		const session = repairSession(Settings.isolated({ "edit.autoRepair.enabled": true }), {});
		const outcome = await attemptEditAutoRepair({
			session,
			snapshot: { path: filePath, prev: PREV, next: BROKEN },
			writethrough: () => {
				writethroughCalls++;
				throw new Error("repair overwrote a concurrent save");
			},
		});
		expect(completeSpy).toHaveBeenCalledTimes(1);
		expect(outcome).toEqual({ status: "skipped", reason: "changed" });
		expect(writethroughCalls).toBe(0);
		expect(await Bun.file(filePath).text()).toBe(concurrentSave);
	});

	it("skips writing the repair when the file is atomically replaced via rename during repair", async () => {
		using tempDir = TempDir.createSync("omp-edit-repair-");
		const filePath = path.join(tempDir.path(), "sample.ts");
		const siblingPath = path.join(tempDir.path(), "sample.ts.tmp");
		await Bun.write(filePath, BROKEN);
		const replacement = "export function beta(b: number): number {\n\treturn b * 4;\n}\n";
		let writethroughCalls = 0;
		vi.spyOn(ai, "completeSimple").mockImplementation(async () => {
			await Bun.write(siblingPath, replacement);
			await fs.rename(siblingPath, filePath);
			return createAssistantMessage(FIXED);
		});
		const session = repairSession(Settings.isolated({ "edit.autoRepair.enabled": true }), {});
		const outcome = await attemptEditAutoRepair({
			session,
			snapshot: { path: filePath, prev: PREV, next: BROKEN },
			writethrough: () => {
				writethroughCalls++;
				throw new Error("repair overwrote an atomic rename");
			},
		});
		expect(outcome).toEqual({ status: "skipped", reason: "changed" });
		expect(writethroughCalls).toBe(0);
		expect(await Bun.file(filePath).text()).toBe(replacement);
	});

	it("skips writing the repair when a UTF-8 BOM is added on disk during repair", async () => {
		using tempDir = TempDir.createSync("omp-edit-repair-");
		const filePath = path.join(tempDir.path(), "sample.ts");
		await Bun.write(filePath, BROKEN);
		const bomBytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(BROKEN)]);
		let writethroughCalls = 0;
		vi.spyOn(ai, "completeSimple").mockImplementation(async () => {
			await Bun.write(filePath, bomBytes);
			return createAssistantMessage(FIXED);
		});
		const session = repairSession(Settings.isolated({ "edit.autoRepair.enabled": true }), {});
		const outcome = await attemptEditAutoRepair({
			session,
			snapshot: { path: filePath, prev: PREV, next: BROKEN },
			writethrough: () => {
				writethroughCalls++;
				throw new Error("repair overwrote a BOM change");
			},
		});
		expect(outcome).toEqual({ status: "skipped", reason: "changed" });
		expect(writethroughCalls).toBe(0);
		expect(Buffer.compare(new Uint8Array(await Bun.file(filePath).bytes()), bomBytes)).toBe(0);
	});

	it("skips writing the repair when the file is deleted from disk during repair", async () => {
		using tempDir = TempDir.createSync("omp-edit-repair-");
		const filePath = path.join(tempDir.path(), "sample.ts");
		await Bun.write(filePath, BROKEN);
		let writethroughCalls = 0;
		vi.spyOn(ai, "completeSimple").mockImplementation(async () => {
			await fs.unlink(filePath);
			return createAssistantMessage(FIXED);
		});
		const session = repairSession(Settings.isolated({ "edit.autoRepair.enabled": true }), {});
		const outcome = await attemptEditAutoRepair({
			session,
			snapshot: { path: filePath, prev: PREV, next: BROKEN },
			writethrough: () => {
				writethroughCalls++;
				throw new Error("repair recreated a deleted file");
			},
		});
		expect(outcome).toEqual({ status: "skipped", reason: "removed" });
		expect(writethroughCalls).toBe(0);
		expect(await Bun.file(filePath).exists()).toBe(false);
	});

	it("tells the caller to re-read instead of emitting a stale parse warning when EditTool skips repair", async () => {
		using tempDir = TempDir.createSync("omp-edit-repair-");
		const filePath = path.join(tempDir.path(), "sample.ts");
		await Bun.write(filePath, PREV);
		const concurrentSave = "export function beta(b: number): number {\n\treturn b * 5;\n}\n";
		vi.spyOn(ai, "completeSimple").mockImplementation(async () => {
			await Bun.write(filePath, concurrentSave);
			return createAssistantMessage(FIXED);
		});
		const session = repairSession(Settings.isolated({ "edit.autoRepair.enabled": true }), {
			cwd: tempDir.path(),
			hasUI: false,
			enableLsp: false,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			getArtifactsDir: () => null,
			getPlanModeState: () => undefined,
		});
		const tool = new EditTool(session, "replace");
		const result = await tool.execute("call", {
			path: "sample.ts",
			old_string: "const doubled = b * 2;",
			new_string: "const doubled = (b * 2;",
		});
		const text = result.content.map(block => (block.type === "text" ? block.text : "")).join("\n");
		expect(text).toContain("changed on disk while automatic syntax repair ran; the repair was skipped");
		expect(text).toContain("Re-read the file");
		expect(text).not.toContain("no longer parses");
		expect(await Bun.file(filePath).text()).toBe(concurrentSave);
	});

	it("decodes BOM-marked UTF-16LE bytes before checking whether the file still has a parse regression", async () => {
		using tempDir = TempDir.createSync("omp-edit-repair-");
		const filePath = path.join(tempDir.path(), "sample.ts");
		const utf16Bytes = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(PREV, "utf16le")]);
		await Bun.write(filePath, utf16Bytes);
		let writethroughCalls = 0;
		const spy = vi
			.spyOn(ai, "completeSimple")
			.mockImplementation(() => Promise.resolve(createAssistantMessage("(((")));
		const session = repairSession(Settings.isolated({ "edit.autoRepair.enabled": true }), {});
		const outcome = await attemptEditAutoRepair({
			session,
			snapshot: { path: filePath, prev: PREV, next: BROKEN },
			writethrough: () => {
				writethroughCalls++;
				throw new Error("repair should not run on valid UTF-16LE file");
			},
		});
		expect(outcome).toBeUndefined();
		expect(spy).not.toHaveBeenCalled();
		expect(writethroughCalls).toBe(0);
		expect(Buffer.compare(new Uint8Array(await Bun.file(filePath).bytes()), utf16Bytes)).toBe(0);
	});

	it("returns skipped when the file changes on disk during repair even if the repair model returns a rejected candidate", async () => {
		using tempDir = TempDir.createSync("omp-edit-repair-");
		const filePath = path.join(tempDir.path(), "sample.ts");
		await Bun.write(filePath, BROKEN);
		const concurrentSave = "export function beta(b: number): number {\n\treturn b * 5;\n}\n";
		let writethroughCalls = 0;
		vi.spyOn(ai, "completeSimple").mockImplementation(async () => {
			await Bun.write(filePath, concurrentSave);
			return createAssistantMessage(PREV);
		});
		const session = repairSession(Settings.isolated({ "edit.autoRepair.enabled": true }), {});
		const outcome = await attemptEditAutoRepair({
			session,
			snapshot: { path: filePath, prev: PREV, next: BROKEN },
			writethrough: () => {
				writethroughCalls++;
				throw new Error("repair should not write when file changed on disk");
			},
		});
		expect(outcome).toEqual({ status: "skipped", reason: "changed" });
		expect(writethroughCalls).toBe(0);
		expect(await Bun.file(filePath).text()).toBe(concurrentSave);
	});

	it.each([
		[
			"timeout",
			false,
			true,
			new RegExp(`auto-repair.*timed out.*${RegExp.escape(`${REPAIR_MODEL.provider}/${REPAIR_MODEL.id}`)}`),
		],
		["caller cancellation", true, false, /auto-repair.*aborted/],
		["both timeout and caller cancellation", true, true, /auto-repair.*aborted/],
	])("reports %s during retry backoff", async (_label, cancelCaller, fireTimeout, expectedMessage) => {
		using tempDir = TempDir.createSync("omp-edit-repair-");
		const filePath = path.join(tempDir.path(), "sample.ts");
		await Bun.write(filePath, BROKEN);
		const caller = new AbortController();
		const timeoutController = new AbortController();
		if (fireTimeout) vi.spyOn(AbortSignal, "timeout").mockReturnValue(timeoutController.signal);
		vi.spyOn(ai, "completeSimple").mockImplementation(async (_model, _context, options) => {
			const signal = options?.signal;
			if (!signal) throw new Error("expected completeSimple to receive an AbortSignal");
			const addEventListener = signal.addEventListener.bind(signal);
			vi.spyOn(signal, "addEventListener").mockImplementation((...args) => {
				addEventListener(...args);
				if (args[0] !== "abort") return;
				if (fireTimeout) {
					timeoutController.abort(new DOMException("The operation timed out.", "TimeoutError"));
				}
				if (cancelCaller) caller.abort();
			});
			const failure = createAssistantMessage("");
			failure.stopReason = "error";
			failure.errorStatus = 503;
			failure.errorMessage = "overloaded retry-after-ms=5000";
			return failure;
		});

		const session = repairSession(Settings.isolated({ "edit.autoRepair.enabled": true }), {});
		await expect(
			attemptEditAutoRepair({
				session,
				snapshot: { path: filePath, prev: PREV, next: BROKEN },
				signal: cancelCaller ? caller.signal : undefined,
				writethrough: () => {
					throw new Error("repair should not write when aborted");
				},
			}),
		).rejects.toThrow(expectedMessage);
	});

	it("preserves an attempt error when caller cancellation races it", async () => {
		using tempDir = TempDir.createSync("omp-edit-repair-");
		const filePath = path.join(tempDir.path(), "sample.ts");
		await Bun.write(filePath, BROKEN);
		const caller = new AbortController();
		const callerReason = new Error("caller cancelled");
		const attemptError = new DOMException("credential resolver timed out", "TimeoutError");
		vi.spyOn(ai, "completeSimple").mockImplementation(async () => {
			caller.abort(callerReason);
			throw attemptError;
		});

		const session = repairSession(Settings.isolated({ "edit.autoRepair.enabled": true }), {});
		await expect(
			attemptEditAutoRepair({
				session,
				snapshot: { path: filePath, prev: PREV, next: BROKEN },
				signal: caller.signal,
				writethrough: () => {
					throw new Error("repair should not write after an attempt failure");
				},
			}),
		).rejects.toBe(attemptError);
	});
});
