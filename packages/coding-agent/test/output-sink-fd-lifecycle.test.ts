import { afterEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import { outputMeta } from "@oh-my-pi/pi-coding-agent/tools/output-meta";
import { formatOutputNotice } from "@oh-my-pi/pi-coding-agent/tools/output-meta-format";
import { OutputSink, type OutputSummary } from "@oh-my-pi/pi-coding-agent/tools/streaming-output";
import { sanitizeText, TempDir } from "@oh-my-pi/pi-utils";
import { flush } from "./helpers/fake-clock";
import { spillTo } from "./helpers/spill";
import { toolText } from "./helpers/tool-text";

afterEach(() => vi.restoreAllMocks());

type SinkOptions = ConstructorParameters<typeof OutputSink>[0];
const CHUNK = `${"x".repeat(64)}\n`;
const INCOMPLETE = "not saved completely";
const LINK = /local:\/\/\d+\.log/;

function outputSink(path: string, id: string, options: SinkOptions = {}) {
	return new OutputSink({ allocateArtifact: spillTo(path, id), spillThreshold: 4, ...options });
}

function artifactNotice(summary: OutputSummary) {
	return formatOutputNotice(outputMeta().truncationFromSummary(summary, { direction: "tail" }).get());
}

/** Sink spilling to `<tmp>/<id>.txt` whose artifact writer is spied, retaining real file/descriptor behavior. */
function instrumented(id: string, options: SinkOptions = {}) {
	const temp = TempDir.createSync("@output-sink-fd-");
	const artifactPath = temp.join(`${id}.txt`);
	const file = Bun.file(artifactPath);
	const writer = file.writer();
	vi.spyOn(file, "writer").mockReturnValue(writer);
	const realFile = Bun.file.bind(Bun);
	vi.spyOn(Bun, "file").mockImplementation((source, opts) =>
		source === artifactPath ? file : realFile(source as string, opts),
	);
	const write = writer.write.bind(writer);
	const close = writer.end.bind(writer);
	const end = vi.spyOn(writer, "end");
	return {
		temp,
		writer,
		write,
		close,
		end,
		sink: outputSink(artifactPath, id, options),
		text: () => realFile(artifactPath).text(),
		[Symbol.dispose]: () => temp[Symbol.dispose](),
	};
}

/** The artifact failed: no recovery id, and the notice says so without a link. */
function expectLost(summary: OutputSummary, error: OutputSummary["artifactError"]) {
	expect(summary.artifactError).toBe(error);
	expect(summary.artifactId).toBeUndefined();
	const notice = artifactNotice(summary);
	expect(notice).toContain(INCOMPLETE);
	expect(notice).not.toMatch(LINK);
	return notice;
}

describe("OutputSink fd lifecycle", () => {
	test("dispose() releases the spill descriptor on error/abort paths that skip dump()", async () => {
		using temp = TempDir.createSync("@output-sink-fd-");
		const skill = temp.join("SKILL.md");
		await Bun.write(skill, "# skill\n");
		// Cross the 64-descriptor limit used by the leak repro.
		for (let i = 0; i < 72; i++) {
			const artifactPath = temp.join(`spill-${i}.txt`);
			const sink = outputSink(artifactPath, `art-${i}`, { spillThreshold: 16 });
			sink.push(CHUNK);
			await sink.dispose();
			// Descriptor released → artifact complete and readable; the skill read never hits EMFILE.
			expect(await Bun.file(artifactPath).text()).toContain("x".repeat(64));
			await Bun.file(skill).text();
		}
	});

	test.each([false, true])("closes once and drops late chunks (dump first: %s)", async dumpFirst => {
		using h = instrumented("spill", { spillThreshold: 16 });
		h.sink.push(CHUNK);
		if (dumpFirst) expect(await h.sink.dump()).toMatchObject({ artifactId: "spill", truncated: true });
		await h.sink.dispose();
		h.sink.push("late chunk");
		await h.sink.dispose();
		expect(h.end).toHaveBeenCalledTimes(1);
		expect(await h.text()).toBe(CHUNK);
	});

	test("dispose() preserves cancellation cleanup when capped tail replay fails", async () => {
		using h = instrumented("capped", { spillThreshold: 16, artifactMaxBytes: 40, artifactHeadBytes: 20 });
		vi.spyOn(h.writer, "write").mockImplementation(chunk => {
			if (typeof chunk === "string" && chunk.includes("[ARTIFACT TRUNCATED")) throw new Error("disk write failure");
			return h.write(chunk);
		});
		h.sink.push("h".repeat(30));
		h.sink.push("t".repeat(60));
		await h.sink.dispose();
		await h.sink.dispose();
		h.sink.push("late callback");

		const summary = await h.sink.dump();
		expect(summary.output).toBe("t".repeat(16));
		expectLost(summary, "flush");
		expect(h.end).toHaveBeenCalledTimes(1);
		expect(await h.text()).toBe("h".repeat(20));
	});

	test("an artifact open failure is terminal even when its target becomes writable", async () => {
		using temp = TempDir.createSync("@output-sink-fd-");
		const artifactPath = temp.join("blocked");
		await fs.mkdir(artifactPath);
		const sink = outputSink(artifactPath, "incomplete");
		sink.push("lost-before-failure");
		// Let the spill claim settle so the open fails before the target changes.
		await flush();
		await fs.rmdir(artifactPath);
		sink.push("tail");
		const summary = await sink.dump();
		expect(summary.output).toBe("tail");
		expectLost(summary, "open");
		expect(await Bun.file(artifactPath).exists()).toBe(false);
	});

	test("a write failure preserves bounded output and stops subsequent capture writes", async () => {
		using h = instrumented("write");
		h.sink.push("prefix");
		// Let the spill claim settle so "prefix" reaches the real writer.
		await flush();
		const write = vi.spyOn(h.writer, "write").mockImplementation(() => {
			throw new Error("write failed");
		});
		h.sink.push("failed");
		h.sink.push("tail");
		const summary = await h.sink.dump();
		await h.sink.dispose();
		expect(summary).toMatchObject({ output: "tail", totalBytes: 16 });
		expectLost(summary, "write");
		expect(write).toHaveBeenCalledTimes(1);
		expect(h.end).toHaveBeenCalledTimes(1);
		expect(await h.text()).toBe("prefix");
	});

	test("dump waits for rejected asynchronous writes before reporting recovery availability", async () => {
		using h = instrumented("async");
		const pendingWrite = Promise.withResolvers<number>();
		vi.spyOn(h.writer, "write").mockReturnValue(pendingWrite.promise);
		h.sink.push("prefix");
		const dumping = h.sink.dump();
		pendingWrite.reject(new Error("asynchronous write failed"));
		const summary = await dumping;
		expect(summary.output).toBe("efix");
		expectLost(summary, "write");
		expect(h.end).toHaveBeenCalledTimes(1);
	});

	test("flush failure still closes the writer and is surfaced without a recovery link", async () => {
		using h = instrumented("flush");
		vi.spyOn(h.writer, "flush").mockImplementation(() => {
			throw new Error("flush failed");
		});
		h.sink.push("prefix");
		const summary = await h.sink.dump();
		await h.sink.dispose();
		expectLost(summary, "flush");
		expect(h.end).toHaveBeenCalledTimes(1);
	});

	test("concurrent finalization waits for end failure even after output was minimized", async () => {
		using h = instrumented("end");
		const closing = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		h.end.mockImplementation(async () => {
			await h.close();
			closing.resolve();
			await release.promise;
			throw new Error("end failed");
		});
		h.sink.push("prefix");
		h.sink.replace("ok");
		const disposing = h.sink.dispose();
		await closing.promise;
		const dumping = h.sink.dump();
		release.resolve();
		await disposing;
		const summary = await dumping;
		await h.sink.dispose();

		expect(summary).toMatchObject({ output: "ok", truncated: false });
		const notice = expectLost(summary, "end");
		expect(h.end).toHaveBeenCalledTimes(1);
		expect(await h.text()).toBe("prefix");
		const meta = outputMeta().truncationFromSummary(summary, { direction: "tail" }).get();
		const rendered = sanitizeText(
			toolText({
				name: "bash",
				args: { command: "printf ok" },
				result: { content: [{ type: "text", text: summary.output + notice }], details: { meta }, isError: false },
				expanded: true,
				width: 160,
			}),
		);
		expect(rendered).toContain(INCOMPLETE);
		expect(rendered).not.toMatch(LINK);
	});
});
