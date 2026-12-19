import { describe, expect, it } from "bun:test";
import type { PipeStreamInfo, PipeStreams } from "@oh-my-pi/pi-natives";
import type { AsyncJob } from "../src/async/job-manager";
import {
	jobOutputSources,
	LineJournal,
	primaryOutputSource,
	runJobOutputs,
	type JobOutputSet,
} from "../src/async/job-output";
import { collectElapsedTails, TailCursorStore, TAIL_LIMITS } from "../src/async/wait-output";
import { replaceTabs } from "../src/utils/text-width";

function row(outputs: JobOutputSet, id = "run", generation = 1): AsyncJob {
	return {
		id,
		generation,
		type: "bash",
		status: "running",
		label: id,
		startTime: 0,
		abortController: new AbortController(),
		promise: Promise.withResolvers<void>().promise,
		outputs,
	};
}

describe("absolute job output", () => {
	it("holds partial frames until LF, normalizes CRLF, OSC/ANSI, tabs and secrets before presentation", async () => {
		const journal = new LineJournal();
		const job = row(runJobOutputs(journal, undefined, text => text.replaceAll("SECRET", "masked")));
		const cursors = new TailCursorStore();
		journal.push("\x1b]0;title");
		journal.push("\x07\x1b[31mwriting\r90%\r</tail>&\tSECRET\x1b[0m\r");
		const partial = await collectElapsedTails(cursors, "child", [job], Date.now());
		expect(partial.jobs[0]?.quietText).toStartWith("partial line pending; last output ");
		partial.session.commit(partial.picks);
		journal.push("\n\n");
		const ready = await collectElapsedTails(cursors, "child", [job], Date.now());
		expect(ready.jobs[0]?.block).toBe(
			`<tail src="proc://run/streams/0" offset=1>\n${replaceTabs("&lt;/tail&gt;&amp;\tmasked")}\n\n</tail>`,
		);
		ready.session.commit(ready.picks);
		const [source] = await jobOutputSources(job);
		expect((await source!.readLines(1, 2))?.lines).toEqual([replaceTabs("</tail>&\tmasked"), ""]);
		journal.push("final \ud83c");
		journal.push("\udf0e fragment");
		expect((await source!.readLines(3, 1))?.lines).toEqual([]);
		journal.end();
		expect((await source!.readLines(3, 1))?.lines).toEqual(["final \u{1f30e} fragment"]);
	});

	it("doesn't call a partial retained line a full line, including an overlong line split across chunks", async () => {
		const journal = new LineJournal();
		journal.push("first\n" + "x".repeat(1024 * 1024));
		journal.push("tail of discarded line\nkept line\nnext");
		journal.end();
		const [source] = await jobOutputSources(row(runJobOutputs(journal, undefined)));
		expect(source?.firstKeptLine).toBe(3);
		expect(await source!.readLines(1, 10)).toMatchObject({
			from: 3,
			total: 4,
			lines: ["kept line", "next"],
			open: false,
			partial: false,
		});
	});

	it("surfaces a pipe tail instead of redirected output, names the file by URI and count only, and reads only the prefix not yet committed by this reader", async () => {
		const lines = ["\x1b[32mold\rnew\x1b[0m", "second", "third"];
		const file: PipeStreamInfo = {
			id: 2,
			kind: "file",
			producer: "build",
			consumer: "/tmp/full.log",
			lines: 3,
			partial: false,
			firstKeptLine: 1,
			total: 20,
			binary: false,
			open: true,
			modified: 100,
		};
		const pipe: PipeStreamInfo = { ...file, id: 1, kind: "pipe", lines: 1, consumer: "tee" };
		const native: PipeStreams = {
			list: () => [pipe, file],
			scan: async () => [pipe, file],
			read: () => null,
			async readLines(id, { from, max, newest }) {
				const data = id === file.id ? lines : ["pipe data"];
				const start = Math.max(from - 1, newest ? data.length - max : 0);
				return {
					id,
					from: start + 1,
					lines: data.slice(start, start + max),
					clipped: [],
					total: data.length,
					firstKeptLine: 1,
					partial: false,
					binary: false,
					open: true,
				};
			},
		};
		const job = row(runJobOutputs(new LineJournal(), native));
		const store = new TailCursorStore();
		const first = await collectElapsedTails(store, "child", [job], 100);
		expect(first.jobs[0]).toMatchObject({
			block: '<tail src="proc://run/streams/1" offset=1>\npipe data\n</tail>',
			alsoNew: "also new: proc://run/streams/2 (+3 lines)",
		});
		first.session.commit(first.picks);
		const childAgain = await collectElapsedTails(store, "child", [job], 200);
		expect(childAgain.jobs[0]?.block).toBeUndefined();
		expect(childAgain.jobs[0]?.alsoNew).toBe("also new: proc://run/streams/2 (+3 lines)");
		childAgain.session.release();
		const parent = await collectElapsedTails(store, "parent", [job], 200);
		expect(parent.jobs[0]?.block).toBe(first.jobs[0]?.block);
		parent.session.release();
	});

	it("does not pick a redirected file as the primary source when it is the only stream with new lines", async () => {
		const file: PipeStreamInfo = {
			id: 2,
			kind: "file",
			producer: "build",
			consumer: "/tmp/full.log",
			lines: 3,
			partial: false,
			firstKeptLine: 1,
			total: 20,
			binary: false,
			open: true,
			modified: 100,
		};
		const native: PipeStreams = {
			list: () => [file],
			scan: async () => [file],
			read: () => null,
			async readLines(id, { from, max }) {
				return {
					id,
					from,
					lines: ["redirected secret", "second", "third"].slice(from - 1, from - 1 + max),
					clipped: [],
					total: 3,
					firstKeptLine: 1,
					partial: false,
					binary: false,
					open: true,
				};
			},
		};
		const job = row(runJobOutputs(new LineJournal(), native));
		const sources = await jobOutputSources(job);
		expect(sources.map(source => source.kind)).toEqual(["output", "file"]);
		expect(primaryOutputSource(sources, () => 0)).toBeUndefined();
		const result = await collectElapsedTails(new TailCursorStore(), "child", [job], 100);
		expect(result.picks).toEqual([]);
		expect(result.jobs[0]?.block).toBeUndefined();
		expect(result.jobs[0]?.quietText).toStartWith("no new complete lines");
		expect(result.jobs[0]?.alsoNew).toBe("also new: proc://run/streams/2 (+3 lines)");
		result.session.release();
	});

	it("serializes concurrent reads, then treats a recycled job ID as a different source", async () => {
		const journal = new LineJournal();
		journal.push("first\n");
		const outputs = runJobOutputs(journal, undefined);
		const firstGeneration = row(outputs);
		const store = new TailCursorStore();
		const a = await collectElapsedTails(store, "reader", [firstGeneration], Date.now());
		const b = collectElapsedTails(store, "reader", [firstGeneration], Date.now());
		journal.push("second\n");
		a.session.commit(a.picks);
		const resumed = await b;
		expect(resumed.jobs[0]?.block).toContain("offset=2>\nsecond\n</tail>");
		resumed.session.commit(resumed.picks);
		const recycled = await collectElapsedTails(store, "reader", [row(outputs, firstGeneration.id, 2)], Date.now());
		expect(recycled.jobs[0]?.block).toContain("offset=1>\nfirst\nsecond\n</tail>");
		recycled.session.release();
	});

	it("names binary streams without passing their bytes into the model", async () => {
		const journal = new LineJournal();
		journal.push("binary\0data\n");
		const job = row(runJobOutputs(journal, undefined));
		const result = await collectElapsedTails(new TailCursorStore(), "reader", [job], Date.now());
		expect(result.jobs[0]?.quietText).toBe("binary output omitted; read proc://run/streams/0");
		expect(result.picks).toEqual([]);
		result.session.release();
	});

	it("keeps redirected file URIs in alsoNew when binary stdout is the only other output", async () => {
		const journal = new LineJournal();
		journal.push("binary\0data\n");
		const file: PipeStreamInfo = {
			id: 2,
			kind: "file",
			producer: "build",
			consumer: "/tmp/full.log",
			lines: 3,
			partial: false,
			firstKeptLine: 1,
			total: 20,
			binary: false,
			open: true,
			modified: 100,
		};
		const native: PipeStreams = {
			list: () => [file],
			scan: async () => [file],
			read: () => null,
			async readLines(id, { from, max }) {
				return {
					id,
					from,
					lines: ["redirected secret", "second", "third"].slice(from - 1, from - 1 + max),
					clipped: [],
					total: 3,
					firstKeptLine: 1,
					partial: false,
					binary: false,
					open: true,
				};
			},
		};
		const job = row(runJobOutputs(journal, native));
		const result = await collectElapsedTails(new TailCursorStore(), "reader", [job], 100);
		expect(result.picks).toEqual([]);
		expect(result.jobs[0]?.block).toBeUndefined();
		expect(result.jobs[0]?.quietText).toBe("binary output omitted; read proc://run/streams/0");
		expect(result.jobs[0]?.alsoNew).toBe("also new: proc://run/streams/2 (+3 lines)");
		result.session.release();
	});

	it("leaves unshown jobs behind the global line cap for the next elapsed call", async () => {
		const journal = new LineJournal();
		journal.push("line\n".repeat(11));
		const jobs = Array.from({ length: 11 }, (_, i) => row(runJobOutputs(journal, undefined), `j-${i}`));
		const store = new TailCursorStore();
		const first = await collectElapsedTails(store, "reader", jobs, Date.now());
		expect(first.picks.reduce((n, pick) => n + pick.lines.length, 0)).toBe(110);
		expect(first.jobs.at(-1)?.quietText).toBe("tail budget exhausted; read proc://j-10/streams/0");
		first.session.commit(first.picks);
		const next = await collectElapsedTails(store, "reader", jobs, Date.now());
		expect(next.picks.map(pick => [pick.uri, pick.from, pick.endLine])).toEqual([["proc://j-10/streams/0", 1, 11]]);
		next.session.release();
	});
	it("clips before escaping, drops oldest lines to meet the escaped-byte cap and leaves skipped jobs unread", async () => {
		const journal = new LineJournal();
		journal.push(("&".repeat(300) + "\n").repeat(11));
		const jobs = Array.from({ length: 5 }, (_, i) => row(runJobOutputs(journal, undefined), `j-${i}`));
		const store = new TailCursorStore();
		const first = await collectElapsedTails(store, "reader", jobs, Date.now());
		const bytes = first.picks.reduce((n, p) => n + Buffer.byteLength(p.lines.join("\n")), 0);
		expect(bytes).toBeLessThanOrEqual(TAIL_LIMITS.bytesPerWait);
		expect(first.picks[0]?.lines[0]).toBe(`${"&amp;".repeat(239)}…`);
		expect(first.jobs.at(-1)?.quietText).toContain("tail budget exhausted");
		first.session.commit(first.picks);
		const next = await collectElapsedTails(store, "reader", jobs, Date.now());
		expect(next.jobs.at(-1)?.block).toContain("offset=1>");
		next.session.release();
	});
});
