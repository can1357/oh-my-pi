import { afterEach, describe, expect, it, vi } from "bun:test";
import { toolWireSchema } from "@oh-my-pi/pi-ai";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { jsBackend, pythonBackend } from "@oh-my-pi/pi-coding-agent/eval";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { EvalTool } from "@oh-my-pi/pi-coding-agent/tools/eval";
import { cfgToolsMaxTimeout } from "@oh-my-pi/pi-coding-agent/tools/settings";
import { TOOL_TIMEOUTS } from "@oh-my-pi/pi-coding-agent/tools/tool-timeouts";
import { isRecord } from "@oh-my-pi/pi-utils";
import { evalResult, toolSession } from "../helpers/ucodingagen7";
import { hasV8Binary } from "../helpers/v8-eval-harness";

function makeSession(settings: Settings, asyncJobManager?: AsyncJobManager): ToolSession {
	return toolSession("/tmp/eval-timeout-contract", {
		settings,
		asyncJobManager,
	});
}

const result = evalResult("done");

describe("eval timeout admission contract", () => {
	afterEach(() => vi.restoreAllMocks());

	for (const { label, timeout, cap, effective } of [
		{ label: "per-tool ceiling", timeout: 5400, effective: 3600 },
		{ label: "configured ceiling", timeout: 30, cap: 5, effective: 5 },
		{ label: "minimum", timeout: 0.25, effective: 1 },
		{ label: "negative minimum", timeout: -2, effective: 1 },
		{ label: "fractional deadline", timeout: 1.25, effective: 1.25 },
		{ label: "omitted deadline", effective: 30 },
		{ label: "capped default", cap: 4, effective: 4 },
		{ label: "disabled deadline", timeout: 0, effective: 0 },
		// #21164: a positive tools.maxTimeout bounds `timeout: 0` too.
		{ label: "zero under a configured ceiling", timeout: 0, cap: 5, effective: 5 },
	]) {
		it(`discloses a changed supplied deadline before execution (${label})`, async () => {
			const settings = Settings.isolated(cap === undefined ? {} : { "tools.maxTimeout": cap });
			const updates: string[] = [];
			const clamped = timeout !== undefined && timeout !== effective;
			const execute = vi.spyOn(jsBackend, "execute").mockImplementation(async (_code, options) => {
				expect(options.idleTimeoutMs).toBe(effective === 0 ? undefined : effective * 1000);
				if (clamped) {
					expect(updates[0]).toContain(`${timeout}s`);
					expect(updates[0]).toContain(`${effective}s`);
				} else {
					expect(updates).toEqual([]);
				}
				return result;
			});
			const output = await new EvalTool(makeSession(settings)).execute(
				"timeout-admission",
				{ language: "js", code: "print('done')", ...(timeout === undefined ? {} : { timeout }) },
				undefined,
				update => updates.push(update.content?.find(block => block.type === "text")?.text ?? ""),
			);
			expect(execute).toHaveBeenCalledTimes(1);
			if (clamped) {
				expect(output.details?.notice).toContain(`${timeout}s`);
				expect(output.details?.notice).toContain(`${effective}s`);
				expect(output.content[0]).toMatchObject({ text: expect.stringContaining(output.details!.notice!) });
			} else {
				expect(output.details?.notice).toBeUndefined();
			}
		});
	}

	it("advertises the nonzero range and a live configured ceiling without rejecting clamped inputs", () => {
		const settings = Settings.isolated({ "tools.maxTimeout": 12 });
		const tool = new EvalTool(makeSession(settings));
		const description = () => {
			const schema = toolWireSchema(tool) as { properties: { timeout: { description: string } } };
			return schema.properties.timeout.description;
		};
		expect(description()).toContain("1–3600");
		expect(description()).toContain("12");
		cfgToolsMaxTimeout.override(settings, 7);
		expect(description()).toContain("7");

		const v8SchemaWire = toolWireSchema(new EvalTool(null));
		const v8SchemaDesc =
			isRecord(v8SchemaWire) && isRecord(v8SchemaWire.properties) && isRecord(v8SchemaWire.properties.timeout)
				? v8SchemaWire.properties.timeout.description
				: undefined;
		expect(v8SchemaDesc).toContain("clamps to");

		if (hasV8Binary) {
			const v8EnabledTool = new EvalTool(makeSession(Settings.isolated({ "eval.v8": true })));
			const wire = toolWireSchema(v8EnabledTool);
			const v8EnabledDesc =
				isRecord(wire) && isRecord(wire.properties) && isRecord(wire.properties.timeout)
					? wire.properties.timeout.description
					: undefined;
			expect(v8EnabledDesc).toContain("clamps to");
		}
	});

	it("tells the model the deadline an omitted timeout gets (#18856)", () => {
		const settings = Settings.isolated();
		const tool = new EvalTool(makeSession(settings));
		const timeoutDescription = () =>
			(toolWireSchema(tool) as { properties: { timeout: { description: string } } }).properties.timeout.description;
		const { default: defaultTimeout } = TOOL_TIMEOUTS.eval;
		expect(timeoutDescription()).toContain(`(default ${defaultTimeout})`);
		expect(tool.description).toContain(`without \`timeout\` stops after ${defaultTimeout}s`);
		expect(tool.description).toContain("pass a larger `timeout`");
		// A configured ceiling below the default is the deadline an omitted timeout really gets,
		// and nothing larger can be passed, so the prompt must not suggest it.
		cfgToolsMaxTimeout.override(settings, 12);
		expect(timeoutDescription()).toContain("(default 12)");
		expect(tool.description).toContain("without `timeout` stops after 12s.");
		expect(tool.description).not.toContain("pass a larger `timeout`");
	});

	it("keeps a background cell's deadline and notices fixed at its admitted value", async () => {
		vi.useFakeTimers();
		const manager = new AsyncJobManager({});
		const settings = Settings.isolated({
			"tools.maxTimeout": 2,
		});
		const entered = Promise.withResolvers<void>();
		let signal: AbortSignal | undefined;
		vi.spyOn(pythonBackend, "checkAvailability").mockImplementation(async () => {
			// A live settings update during discovery must not change an admitted deadline.
			cfgToolsMaxTimeout.override(settings, 1);
			return { ok: true };
		});
		vi.spyOn(pythonBackend, "execute").mockImplementation(async (_code, options) => {
			signal = options.signal;
			entered.resolve();
			expect(options.idleTimeoutMs).toBe(2000);
			const aborted = Promise.withResolvers<void>();
			options.signal?.addEventListener("abort", () => aborted.resolve(), { once: true });
			await aborted.promise;
			return { ...result, cancelled: true };
		});
		try {
			const pending = new EvalTool(makeSession(settings, manager)).execute("background-timeout", {
				language: "py",
				code: "await work()",
				timeout: 5400,
			});
			await entered.promise;
			vi.advanceTimersByTime(1000);
			const output = await pending;
			const text = output.content.find(block => block.type === "text")?.text;
			expect(text).toContain("5400s");
			expect(text).toContain("2s");
			expect(output.details?.notice).toContain("2s");
			vi.advanceTimersByTime(999);
			expect(signal?.aborted).toBe(false);
			vi.advanceTimersByTime(1);
			expect(signal?.aborted).toBe(true);
			await manager.waitForAll();
		} finally {
			vi.useRealTimers();
			await manager.dispose();
		}
	});
});
