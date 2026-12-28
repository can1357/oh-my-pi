import { describe, expect, it } from "bun:test";
import { type PipeStreamInfo, type PipeStreams, Shell } from "@oh-my-pi/pi-natives";
import { TempDir } from "@oh-my-pi/pi-utils";
import type { AsyncJob } from "../src/async/job-manager";
import {
	jobOutputSources,
	LineJournal,
	runJobOutputs,
	shellJobOutputs,
	tailOutputSource,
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
	it("reports silence for a quiet shell, not for jobs with no output stream", async () => {
		const shell = row(runJobOutputs(new LineJournal(), undefined));
		const task: AsyncJob = { ...shell, id: "review", type: "task", outputs: undefined };
		const elapsed = await collectElapsedTails(new TailCursorStore(), "main", [task, shell], 100);
		elapsed.session.release();
		expect(elapsed.jobs.map(job => job.jobId)).toEqual([shell.id]);
		expect(elapsed.jobs[0]?.quietText).toContain("no output");
	});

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

	it("reads the newest output as written, with its unfinished line, after the kept bytes wrap", async () => {
		const journal = new LineJournal();
		const outputs = runJobOutputs(journal, undefined, text => text.replaceAll("a\tb\r\nc", "masked"));
		expect(await outputs.readTail(0, 100)).toEqual({ text: "", cut: false });
		journal.push("a\tb\r\nc");
		expect(await outputs.readTail(0, 100)).toEqual({ text: "masked", raw: "a\tb\r\nc", cut: false });
		for (let i = 0; i < 40; i++) journal.push(`${"x".repeat(32 * 1024 - 1)}\n`);
		journal.push("a\tb\r\nc [y/N] ");
		expect(await outputs.readTail(0, 15)).toEqual({
			text: "x\nmasked [y/N] ",
			raw: "x\na\tb\r\nc [y/N] ",
			cut: true,
		});
	});

	it("reads what a shell job wrote to its output and to a file, line ends and unfinished line included", async () => {
		await using dir = await TempDir.create("job-output-tail-");
		const shell = new Shell();
		const { jobs } = await shell.run({
			cwd: dir.path(),
			observeJobs: true,
			jobLimit: 1,
			command: "{ printf 'a\\tb\\r\\nOverwrite? [y/N] '; printf 'log\\r\\nmore' > build.log; sleep 30; } &",
		});
		const { token } = jobs[0]!;
		try {
			const outputs = shellJobOutputs(shell, token);
			let sources = await jobOutputSources(row(outputs));
			for (let i = 0; i < 500 && sources.filter(source => source.bytes > 0).length < 2; i++) {
				await Bun.sleep(10);
				sources = await jobOutputSources(row(outputs));
			}
			const file = sources.find(source => source.kind === "file");
			expect(await tailOutputSource(sources)?.readTail(1000)).toEqual({
				text: "a\tb\r\nOverwrite? [y/N] ",
				cut: false,
			});
			expect(await file?.readTail(1000)).toEqual({ text: "log\r\nmore", cut: false });
			expect(await file?.readTail(4)).toEqual({ text: "more", cut: true });
		} finally {
			shell.cancelJob(token);
		}
	});

	it("shows redirected output but only names an interior pipe, and reads only the prefix not yet committed by this reader", async () => {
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
		const sources = await jobOutputSources(job);
		expect(tailOutputSource(sources)?.id).toBe(file.id);
		expect(tailOutputSource(sources.filter(source => source.kind !== "file"))).toBeUndefined();
		const store = new TailCursorStore();
		const first = await collectElapsedTails(store, "child", [job], 100);
		expect(first.jobs[0]).toMatchObject({
			block: '<tail src="proc://run/streams/2" offset=1>\nnew\nsecond\nthird\n</tail>',
			alsoNew: "also new: proc://run/streams/1 (+1 lines)",
		});
		first.session.commit(first.picks);
		const childAgain = await collectElapsedTails(store, "child", [job], 200);
		expect(childAgain.jobs[0]?.block).toBeUndefined();
		expect(childAgain.picks).toEqual([]);
		expect(childAgain.jobs[0]?.alsoNew).toBe("also new: proc://run/streams/1 (+1 lines)");
		childAgain.session.release();
		const parent = await collectElapsedTails(store, "parent", [job], 200);
		expect(parent.jobs[0]?.block).toBe(first.jobs[0]?.block);
		parent.session.release();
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
