import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import { loadExtensions } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { TempDir } from "@oh-my-pi/pi-utils";

const KEY = "__ompExtensionLoaderConcurrency";
const globals = globalThis as {
	[KEY]?: { events: string[]; release?: Promise<void>; fastEvaluated?: () => void };
};

describe("extension loader concurrency (#7615)", () => {
	let project: TempDir;
	let events: string[];

	beforeEach(() => {
		project = TempDir.createSync("@omp-ext-concurrency-");
		events = [];
		globals[KEY] = { events };
	});

	afterEach(() => {
		project?.removeSync();
		delete globals[KEY];
	});

	function writeModule(file: string, source: string) {
		const modulePath = project.join(file);
		fs.writeFileSync(modulePath, `const { events, release, fastEvaluated } = globalThis.${KEY};\n${source}`);
		return modulePath;
	}

	it("imports modules concurrently but binds factories in path order", async () => {
		const release = Promise.withResolvers<void>();
		const fast = Promise.withResolvers<void>();
		globals[KEY] = { events, release: release.promise, fastEvaluated: fast.resolve };
		const slowPath = writeModule(
			"slow.ts",
			`
			events.push("slow:eval:start");
			await release;
			events.push("slow:eval:end");
			export default () => { events.push("slow:factory"); };
		`,
		);
		const fastPath = writeModule(
			"fast.ts",
			`
			events.push("fast:eval");
			fastEvaluated();
			export default () => { events.push("fast:factory"); };
		`,
		);
		const loading = loadExtensions([slowPath, fastPath], project.path());
		await fast.promise;
		const eventsDuringImport = events.slice();
		release.resolve();
		const result = await loading;

		expect(result.errors).toEqual([]);
		expect(result.extensions.map(ext => ext.path)).toEqual([slowPath, fastPath]);

		// The fast module finished evaluating while the slow import was blocked
		// on its explicit release signal.
		expect(eventsDuringImport).toContain("fast:eval");
		expect(eventsDuringImport).not.toContain("slow:eval:end");
		// Deterministic binding: factories run in the original path order even
		// though the fast module finished importing first.
		expect(events.indexOf("slow:factory")).toBeLessThan(events.indexOf("fast:factory"));
		expect(events.indexOf("slow:eval:end")).toBeLessThan(events.indexOf("slow:factory"));
	});

	it("isolates per-extension import failures without blocking the batch", async () => {
		const brokenPath = writeModule("broken.ts", 'throw new Error("boom at import time");');
		const okPath = writeModule("ok.ts", 'export default () => { events.push("ok:factory"); };');
		const result = await loadExtensions([brokenPath, okPath], project.path());

		expect(result.errors).toHaveLength(1);
		expect(result.errors[0]!.path).toBe(brokenPath);
		expect(result.errors[0]!.error).toContain("boom at import time");
		expect(result.extensions.map(ext => ext.path)).toEqual([okPath]);
		expect(events).toContain("ok:factory");
	});
});
