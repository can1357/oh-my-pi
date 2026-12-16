/**
 * Memory of many concurrent task subagents that each hold a Python kernel.
 *
 * The CLI runs in RPC mode against a local Anthropic stub, every subagent on the main thread
 * (`task.workerThreads: 0`) with session kernels (`python.kernelMode: session`). Each helper's first
 * call is one Python `eval`, which starts the kernel it keeps and prints that kernel's pid; then it makes
 * `BASH_CALLS` `bash` calls that print 40 KiB each, about 800 KiB of context. The stub holds each bash
 * reply `HOLD_MS` and helper i's eval reply `HOLD_MS + i * EVAL_STAGGER_MS`, so that the kernels start
 * over about 25 s at 100 helpers. It holds each helper's last request, once that request carries the
 * whole output of each of the helper's bash calls, until the test releases them all. A failed eval, a
 * short or failed bash result, or a dropped last request fails the test before any verdict.
 *
 * A process is the run's when its environment holds the run's marker, `TMPDIR=<the run's temp dir>`, as
 * one entry: the CLI's TMPDIR, which its kernels and any other process it starts inherit. The sampler
 * and the teardown read /proc by one rule: a process of another user is passed over before anything of
 * it is read, one born before the CLI before anything but its stat is, ENOENT and ESRCH mean a process
 * has vanished, and any other error rejects the sample or fails the teardown. A process once read as
 * ours whose owner later reads as another user is not read again, and is no exit either: it rejects
 * the sample, or fails the teardown.
 *
 * Once every helper waits, the test takes `SAMPLES_AT_BARRIER` samples, each with every helper waiting
 * and the same kernels: one per helper, the pid its eval printed, a live descendant of the parent that
 * runs the runner script and holds the run's marker, with the same start time in each sample and still
 * live, with that start time, once the sample's last read is done. A sample counts the parent, those
 * kernels and every other live process that holds the marker (a daemon the CLI started, say), each by
 * its `Pss` (/proc/<pid>/smaps_rollup); one of those others that exits during the sample holds no
 * memory and is left out. The growth is that sum at the barrier sample with the largest growth less
 * the same sum with the parent ready and idle (no kernel yet), the smallest of `BASELINE_SAMPLES`. Pss
 * divides a page that several processes map among them, so a page the kernels share counts once; a sum
 * of resident sizes counts it in every kernel. A process whose smaps lacks a valid `Pss:` or `Rss:`
 * line rejects the sample, and a rejected barrier sample fails the test.
 *
 * The teardown ends the CLI through Bun's own handle, signalled only while Bun reports it running, and
 * then, once it is gone, sweeps: every process of this user born since the CLI started is opened as a
 * pidfd, its stat and environ are read after that, and each that holds the marker is killed through
 * its pidfd and waited on, round after round until a round finds none. An error other than a vanished
 * process, or a process still running, fails the teardown. Controls check the sampler's and the
 * teardown's rules on stand-ins before the run. Only after a teardown that saw each process exit, and
 * the removal of the run's home, does the test print its one `result` line, JSON with every figure of
 * the verdict and each process counted at the deciding sample and at the baseline (pid, start time,
 * role and memory), and then its PASS or FAIL line.
 *
 * Gated by `PI_TEST_SUBAGENT_MEMORY_HELPERS=<count>`, the number of helpers: a `PI_TEST_` name, which a
 * test preload that clears the other `PI_` names keeps. At 100 the growth must stay within 4 GiB, and
 * the test prints PASS or FAIL. Any other count prints the figures and no verdict, under a title that
 * says so. At 100 on a host with no /proc/self/smaps_rollup, where Pss may not divide shared pages
 * (gVisor's equals Rss), the test is skipped before it starts, and prints why.
 *
 *   PI_TEST_SUBAGENT_MEMORY_HELPERS=100 bun test test/subagent-memory.integration.test.ts
 */
import { describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { quotePosixArgument } from "@oh-my-pi/pi-coding-agent/utils/shell-quote";
import { $which, formatBytes, hasFsCode, isEnoent, readLines, TempDir, withTimeout } from "@oh-my-pi/pi-utils";

const HELPERS_SETTING = Bun.env.PI_TEST_SUBAGENT_MEMORY_HELPERS;
const VERDICT_HELPERS = 100;
/** Without it Pss may not divide shared pages, so a run of `VERDICT_HELPERS` could give no verdict. */
const HAS_ROLLUP = await Bun.file("/proc/self/smaps_rollup").exists();
const BOUND_BYTES = 4 * 1024 ** 3;
const BASH_CALLS = 20;
const PAYLOAD_BYTES = 40 * 1024;
// Real time on purpose: the samples read live processes, and the hold paces each helper as a model's reply would.
const HOLD_MS = 1000;
/**
 * Added to helper i's eval reply per i. Started all at once on a small host, a hundred kernels miss
 * their start budget (`STARTUP_TIMEOUT_MS`, 10 s, in eval/py/kernel.ts) and die.
 */
const EVAL_STAGGER_MS = 250;
const SAMPLE_MS = 2000;
/** After the ready frame and before the baseline, so that the parent's own start is not part of the growth. */
const SETTLE_MS = 4000;
/** The baseline is the smallest of these samples, taken 2 s apart once the parent has settled. */
const BASELINE_SAMPLES = 10;
/** Samples taken once every helper waits on its held last request, before the run ends. */
const SAMPLES_AT_BARRIER = 3;
const READY_TIMEOUT_MS = 120_000;
const RUN_TIMEOUT_MS = 20 * 60_000;
/** The bound on each wait for a process: the CLI's exit, its kernels' exits, its pipes' ends, the stand-ins' start. */
const EXIT_WAIT_MS = 20_000;
/** The smaps field the growth sums: proportional, so that a shared page counts once. */
const MEASURE = "Pss";
/** What the sampler's control's marked stand-in holds, which a sample must count as an other process. */
const OTHER_CONTROL_BYTES = 64 * 1024 ** 2;
const PARENT_MARK = "MEMORY-TEST-PARENT";
const HELPER_PATTERN = /memory-helper-(\d+)/;
/** `stageRunnerScript` stages the Python runner as `runner-<hash>.py` in a directory named for this under the temp dir. */
const KERNEL_MARK = "omp-python-runner";
const MODEL = "stub-model";
/** What each helper's eval prints, then its kernel's pid: only a kernel that started and ran the cell prints it. */
const EVAL_OUTPUT = "kernel up";
const KERNEL_PID = new RegExp(`${EVAL_OUTPUT} pid=(\\d+)`);

const log = (line: string): void => console.log(`subagent memory: ${line}`);
/** Whether `promise` resolves within `ms`; a rejection within them passes through. */
async function within(promise: Promise<unknown>, ms: number): Promise<boolean> {
	const timedOut = new Error(`not settled in ${ms} ms`);
	try {
		await withTimeout(promise, ms, timedOut);
		return true;
	} catch (err) {
		if (err === timedOut) return false;
		throw err;
	}
}

type Block = { type: "text"; text: string } | { type: "tool_use"; name: string; input: Record<string, unknown> };
type Message = { role?: string; content?: unknown };
type MessagesRequest = { system?: unknown; tools?: Array<{ name?: string }>; messages?: Message[] };
type ContentBlock = {
	type?: string;
	id?: string;
	name?: string;
	input?: { command?: unknown };
	tool_use_id?: string;
	is_error?: boolean;
	content?: unknown;
	text?: unknown;
};
type ToolResult = { isError: boolean; text: string };

/** An Anthropic Messages stub driving one parent through one batch of helpers. */
class Stub {
	readonly #helpers: number;
	readonly #payloadPath: string;
	readonly #payload: string;
	readonly #barrier = Promise.withResolvers<void>();
	readonly #started = new Set<number>();
	readonly #waiting = new Set<number>();
	readonly #finished = new Set<number>();
	#messageId = 0;
	#toolId = 0;
	taskCalls = 0;
	/** Helpers whose request offered no `eval` or no `bash` tool. */
	readonly refused = new Set<number>();
	/** Helpers whose eval failed, with the start of its tool result. */
	readonly evalFailed = new Map<number, string>();
	/** Helpers whose last request lacked the whole result of one of their bash calls, with what was wrong. */
	readonly bashFailed = new Map<number, string>();
	/** Helpers whose held last request was closed before the release. */
	readonly dropped = new Set<number>();
	/** Each helper's kernel: the pid its eval printed. */
	readonly kernels = new Map<number, number>();

	constructor(helpers: number, payloadPath: string, payload: string) {
		this.#helpers = helpers;
		this.#payloadPath = payloadPath;
		this.#payload = payload;
	}

	get active(): number {
		return this.#started.size - this.#finished.size;
	}

	get waiting(): number {
		return this.#waiting.size;
	}

	release(): void {
		this.#barrier.resolve();
	}

	async answer(raw: string, signal: AbortSignal): Promise<Response> {
		const inputTokens = Math.ceil(Buffer.byteLength(raw) / 4);
		const request = JSON.parse(raw) as MessagesRequest;
		const messages = request.messages ?? [];
		const tools = (request.tools ?? []).map(tool => tool.name ?? "");
		const texts = userTexts(messages);

		if (texts.includes(PARENT_MARK)) {
			const prompt = messages.findLastIndex(m => m.role === "user" && userTexts([m]).includes(PARENT_MARK));
			const answered = messages.slice(prompt + 1).some(m => m.role === "assistant");
			if (!answered && tools.includes("task")) {
				this.taskCalls++;
				return this.#stream([this.#taskCall()], "tool_use", inputTokens);
			}
			return this.#stream([{ type: "text", text: "The helpers are done." }], "end_turn", inputTokens);
		}

		const match = HELPER_PATTERN.exec(systemText(request.system)) ?? HELPER_PATTERN.exec(texts);
		if (!match) return this.#stream([{ type: "text", text: "Stub reply." }], "end_turn", inputTokens);
		const helper = Number(match[1]);
		this.#started.add(helper);
		if (!tools.includes("eval") || !tools.includes("bash")) {
			this.refused.add(helper);
			this.#finished.add(helper);
			return this.#stream([{ type: "text", text: "No eval or bash tool." }], "end_turn", inputTokens);
		}
		const calls = messages.filter(m => m.role === "assistant").length;
		if (calls === 1) {
			const result = firstToolResult(messages);
			const pid =
				result && !result.isError && !result.text.includes("KeyboardInterrupt")
					? KERNEL_PID.exec(result.text)
					: null;
			if (!pid) {
				this.evalFailed.set(helper, (result?.text ?? "no tool result").slice(0, 200));
				this.#finished.add(helper);
				return this.#stream([{ type: "text", text: "The eval failed." }], "end_turn", inputTokens);
			}
			this.kernels.set(helper, Number(pid[1]));
		}
		if (calls <= BASH_CALLS) {
			await Bun.sleep(calls === 0 ? HOLD_MS + helper * EVAL_STAGGER_MS : HOLD_MS);
			const call: Block =
				calls === 0
					? {
							type: "tool_use",
							name: "eval",
							input: { language: "py", code: `import os; print(f"${EVAL_OUTPUT} pid={os.getpid()}")` },
						}
					: { type: "tool_use", name: "bash", input: { command: this.#bashCommand(helper, calls) } };
			return this.#stream([call], "tool_use", inputTokens);
		}
		const problem = bashProblem(messages, helper, this.#payload, call => this.#bashCommand(helper, call));
		if (problem) {
			this.bashFailed.set(helper, problem);
			this.#finished.add(helper);
			return this.#stream([{ type: "text", text: "The bash results are short." }], "end_turn", inputTokens);
		}
		this.#waiting.add(helper);
		const drop = (): void => {
			this.#waiting.delete(helper);
			this.dropped.add(helper);
		};
		signal.addEventListener("abort", drop, { once: true });
		await this.#barrier.promise;
		signal.removeEventListener("abort", drop);
		this.#finished.add(helper);
		const done = `helper ${helper} done`;
		return tools.includes("yield")
			? this.#stream([{ type: "tool_use", name: "yield", input: { data: done } }], "tool_use", inputTokens)
			: this.#stream([{ type: "text", text: done }], "end_turn", inputTokens);
	}

	/** Fails when the payload cannot be read, so that a short output is a failed call. */
	#bashCommand(helper: number, call: number): string {
		return `cat ${quotePosixArgument(this.#payloadPath)} && echo "${bashMarker(helper, call)}"`;
	}

	#taskCall(): Block {
		const tasks = [];
		for (let i = 1; i <= this.#helpers; i++) {
			const id = String(i).padStart(3, "0");
			tasks.push({
				name: `Helper${id}`,
				task: `memory-helper-${id}: run one Python eval, then the payload command ${BASH_CALLS} times with bash.`,
				solutionSpace: "Only the eval and bash calls; no edits.",
			});
		}
		return { type: "tool_use", name: "task", input: { context: "A memory measurement.", tasks } };
	}

	#stream(blocks: Block[], stopReason: "end_turn" | "tool_use", inputTokens: number): Response {
		const events: Array<Record<string, unknown>> = [
			{
				type: "message_start",
				message: {
					id: `msg_stub_${++this.#messageId}`,
					type: "message",
					role: "assistant",
					model: MODEL,
					content: [],
					stop_reason: null,
					stop_sequence: null,
					usage: { input_tokens: inputTokens, output_tokens: 0 },
				},
			},
		];
		blocks.forEach((block, index) => {
			if (block.type === "text") {
				events.push({ type: "content_block_start", index, content_block: { type: "text", text: "" } });
				events.push({ type: "content_block_delta", index, delta: { type: "text_delta", text: block.text } });
			} else {
				events.push({
					type: "content_block_start",
					index,
					content_block: { type: "tool_use", id: `toolu_stub_${++this.#toolId}`, name: block.name, input: {} },
				});
				events.push({
					type: "content_block_delta",
					index,
					delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) },
				});
			}
			events.push({ type: "content_block_stop", index });
		});
		events.push({
			type: "message_delta",
			delta: { stop_reason: stopReason, stop_sequence: null },
			usage: { output_tokens: 20 },
		});
		events.push({ type: "message_stop" });
		const body = events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
		return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
	}
}

/** What bash call `call` of `helper` prints after the payload; no marker is the start of another. */
const bashMarker = (helper: number, call: number): string => `helper ${helper} call ${call} of ${BASH_CALLS}`;

function systemText(system: unknown): string {
	if (typeof system === "string") return system;
	if (!Array.isArray(system)) return "";
	return system.map(part => (typeof part?.text === "string" ? part.text : "")).join("\n");
}

/** Text the user or a prompt template wrote: string content and text blocks, never tool results. */
function userTexts(messages: Message[]): string {
	const parts: string[] = [];
	for (const message of messages) {
		if (message.role !== "user") continue;
		if (typeof message.content === "string") parts.push(message.content);
		else if (Array.isArray(message.content)) {
			for (const block of message.content as ContentBlock[]) {
				if (block?.type === "text" && typeof block.text === "string") parts.push(block.text);
			}
		}
	}
	return parts.join("\n");
}

function toolResult(block: ContentBlock): ToolResult {
	const content = block.content;
	const text =
		typeof content === "string"
			? content
			: Array.isArray(content)
				? content.map(part => (typeof part?.text === "string" ? part.text : "")).join("\n")
				: "";
	return { isError: block.is_error === true, text };
}

/** The first tool result in a helper's request, which is its eval's: a helper's first call is its eval. */
function firstToolResult(messages: Message[]): ToolResult | undefined {
	for (const message of messages) {
		if (message.role !== "user" || !Array.isArray(message.content)) continue;
		for (const block of message.content as ContentBlock[]) {
			if (block?.type === "tool_result") return toolResult(block);
		}
	}
	return undefined;
}

/**
 * Why a helper's last request does not hold, for each of its `BASH_CALLS` bash calls, exactly one
 * result, matched to the call by its id, that is no error and holds the payload followed by the call's
 * marker; undefined when it does.
 */
function bashProblem(
	messages: Message[],
	helper: number,
	payload: string,
	command: (call: number) => string,
): string | undefined {
	const expected = new Map<string, number>();
	for (let call = 1; call <= BASH_CALLS; call++) expected.set(command(call), call);
	const calls = new Map<string, number>();
	const results = new Map<string, ToolResult[]>();
	for (const message of messages) {
		if (!Array.isArray(message.content)) continue;
		for (const block of message.content as ContentBlock[]) {
			if (message.role === "assistant" && block?.type === "tool_use" && block.name === "bash") {
				const call = expected.get(String(block.input?.command));
				if (call === undefined) return `a bash call the stub did not make: ${String(block.input?.command)}`;
				calls.set(String(block.id), call);
			} else if (message.role === "user" && block?.type === "tool_result") {
				const id = String(block.tool_use_id);
				results.set(id, [...(results.get(id) ?? []), toolResult(block)]);
			}
		}
	}
	if (calls.size !== BASH_CALLS || new Set(calls.values()).size !== BASH_CALLS) {
		return `${calls.size} bash calls (${new Set(calls.values()).size} distinct), not ${BASH_CALLS}`;
	}
	for (const [id, call] of calls) {
		const found = results.get(id) ?? [];
		if (found.length !== 1) return `bash call ${call} has ${found.length} results, not one`;
		const [result] = found;
		if (result.isError) return `bash call ${call} failed: ${result.text.slice(0, 200)}`;
		if (!result.text.includes(`${payload}${bashMarker(helper, call)}`)) {
			return (
				`bash call ${call}'s result (${Buffer.byteLength(result.text)} bytes) lacks the ${PAYLOAD_BYTES}-byte ` +
				`payload followed by "${bashMarker(helper, call)}": ${result.text.slice(-200)}`
			);
		}
	}
	return undefined;
}

/** What `procRead` gives for a process that has vanished: its /proc entry is gone (ENOENT, ESRCH). */
const GONE = Symbol("gone");
/** What `procRead` gives for a process of another user, of which it reads nothing. */
const FOREIGN = Symbol("another user's");
type Read<T> = T | typeof GONE | typeof FOREIGN;
/**
 * For controls: `<pid>/<file>` entries, each of whose reads fails as EACCES, and `<pid>/uid` entries,
 * each a process whose owner reads as another user. Only the sampler's control sets them, through
 * `withFaults`, which clears them.
 */
const injected = new Set<string>();

/**
 * `/proc/<pid>/<file>`, read whole, by the rules of the teardown's helper and of the row's sweep: a
 * process of another user (the owner of /proc/<pid>, checked first) is `FOREIGN`, and nothing of it is
 * read; one that has vanished (ENOENT, ESRCH) is `GONE`; any other error throws.
 */
async function procRead(pid: number, file: string): Promise<Read<string>> {
	try {
		const owner = injected.has(`${pid}/uid`) ? -1 : (await fs.stat(`/proc/${pid}`)).uid;
		if (owner !== process.getuid!()) return FOREIGN;
		if (injected.has(`${pid}/${file}`)) {
			throw Object.assign(new Error(`EACCES: injected on /proc/${pid}/${file}`), { code: "EACCES" });
		}
		return await fs.readFile(`/proc/${pid}/${file}`, "utf8");
	} catch (err) {
		if (isEnoent(err) || hasFsCode(err, "ESRCH")) return GONE;
		throw err;
	}
}

/** Sets `faults` in `injected` for `run`, and clears every injected fault once it ends. */
async function withFaults<T>(faults: string[], run: () => Promise<T>): Promise<T> {
	for (const fault of faults) injected.add(fault);
	try {
		return await run();
	} finally {
		injected.clear();
	}
}

interface ProcStat {
	state: string;
	ppid: number;
	/** Field 22, in clock ticks since boot: with the pid, it names one process. */
	start: number;
}

async function procStat(pid: number): Promise<Read<ProcStat>> {
	const stat = await procRead(pid, "stat");
	if (typeof stat !== "string") return stat;
	// The fields after the parenthesised command name, from field 3 (state) on: field n is at index n - 3.
	const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
	return { state: fields[0], ppid: Number(fields[1]), start: Number(fields[19]) };
}

/** Whether `stat` is a process of this user that has not exited (no zombie). */
const live = (stat: Read<ProcStat>): stat is ProcStat =>
	typeof stat === "object" && stat.state !== "Z" && stat.state !== "X";

async function descends(stat: ProcStat, root: number): Promise<boolean> {
	let ppid = stat.ppid;
	while (ppid !== root) {
		if (ppid <= 1) return false;
		const parent = await procStat(ppid);
		if (typeof parent !== "object") return false;
		ppid = parent.ppid;
	}
	return true;
}

/** The last argument of `pid`'s command line, when it has one past the program. */
async function lastArgument(pid: number): Promise<string | undefined> {
	const cmdline = await procRead(pid, "cmdline");
	const argv = typeof cmdline === "string" ? cmdline.replace(/\0$/, "").split("\0") : [];
	return argv.length < 2 ? undefined : argv[argv.length - 1];
}

/** Whether `pid`'s last argument is the runner script that `stageRunnerScript` staged under `tmp`. */
async function runsRunner(pid: number, tmp: string): Promise<boolean> {
	const script = await lastArgument(pid);
	if (script === undefined) return false;
	const dir = path.dirname(script);
	return (
		path.dirname(dir) === tmp &&
		path.basename(dir).startsWith(`${KERNEL_MARK}-`) &&
		/^runner-[0-9a-z]+\.py$/.test(path.basename(script))
	);
}

/**
 * Each live process of this user born from `born` on (a start time), with its start time. One of
 * another user is passed over before anything of it is read, and one born before `born` before anything
 * but its stat is.
 */
async function candidates(born: number): Promise<Map<number, number>> {
	const found = new Map<number, number>();
	for (const name of await fs.readdir("/proc")) {
		if (!/^\d+$/.test(name)) continue;
		const stat = await procStat(Number(name));
		if (live(stat) && stat.start >= born) found.set(Number(name), stat.start);
	}
	return found;
}

/**
 * Every process that `candidates(born)` gives whose last argument is the runner script staged under
 * `tmp`, the run's temp dir, with its start time, whatever its parent is now.
 */
async function census(tmp: string, born: number): Promise<Map<number, number>> {
	const found = new Map<number, number>();
	for (const [pid, start] of await candidates(born)) {
		if (await runsRunner(pid, tmp)) found.set(pid, start);
	}
	return found;
}

/** Whether `pid`'s environment holds `marker` as one entry, equal to it; false once it has vanished. */
async function hasMarker(pid: number, marker: string): Promise<boolean> {
	const environ = await procRead(pid, "environ");
	return typeof environ === "string" && environ.split("\0").includes(marker);
}

/** Every process that `candidates(born)` gives whose environment holds `marker`, with its start time. */
async function markedProcesses(marker: string, born: number): Promise<Map<number, number>> {
	const found = new Map<number, number>();
	for (const [pid, start] of await candidates(born)) {
		if (await hasMarker(pid, marker)) found.set(pid, start);
	}
	return found;
}

/**
 * python3 code that ends every process of the run through a pidfd. A process is the run's when its
 * environment holds the run's marker (`TMPDIR=<the run's temp dir>`) as one entry, byte for byte; no
 * ancestry and no command line count. Its reads keep `procRead`'s rules: a process of another user (the
 * owner of /proc/<pid>) is passed over before it is opened or read, ENOENT and ESRCH mean it has
 * vanished, and any other error is reported. Each other pid is opened as a pidfd first, and its stat and
 * environ are read after that, so they are the pidfd's process's while it lives; the signal goes through
 * the pidfd. Both stay bytes: a process name, which the stat holds, need not be UTF-8.
 *
 * First, each recorded `[pid, start time]`, a process once read as ours: `gone` (vanished, or a zombie),
 * `replaced` (another start time: not signalled), `refused` (no marker: not signalled), `killed`, or
 * `exited` (no environment left, so already exiting: waited on, not signalled); one whose owner is now
 * another user is neither opened, read nor signalled, and since it is no exit it is an error. Then rounds
 * over every pid: one born before `born` (a start time) is passed over before
 * its environ is read; each other one that holds the marker is killed (`swept`). Each round waits for
 * its kills, bounded, and rounds repeat until one finds no marked process, so that one born after a
 * round's listing is found by the next. An error (EACCES, EIO, a refused signal, a process still
 * running at the bound) is reported. It skips its own pid and those of `exclude`. For controls:
 * `vanish`, pids it kills and waits on after the first listing, before their reads; `handshake`,
 * `[listed, ready]`, two paths: once that listing is done it creates `listed`, then waits for `ready`
 * to exist before its reads, an error at the bound; and `inject`, `[pid, "uid" | "stat" | "environ" |
 * "signal"]` pairs, each an owner read as another user, or a read failing as EACCES, or a refused signal.
 */
const PIDFD_SWEEP = [
	"import errno, json, os, select, signal, sys, time",
	"marker, records, born, exclude, timeout, handshake, vanish, inject = json.loads(sys.argv[1])",
	"marker = os.fsencode(marker)",
	"exclude = set(exclude) | {os.getpid()}",
	"inject = {(pid, what) for pid, what in inject}",
	"uid = os.getuid()",
	"deadline = time.monotonic() + timeout",
	"VANISHED = (errno.ENOENT, errno.ESRCH)",
	"recorded, swept, errors, waiting, done, failed = {}, {}, [], {}, set(), set()",
	"def foreign(pid):",
	"    if (pid, 'uid') in inject:",
	"        return True",
	"    return os.stat(f'/proc/{pid}').st_uid != uid",
	"def read(pid, what):",
	"    if (pid, what) in inject:",
	"        raise PermissionError(errno.EACCES, f'injected on /proc/{pid}/{what}')",
	"    with open(f'/proc/{pid}/{what}', 'rb') as f:",
	"        return f.read()",
	"def stat(pid):",
	"    data = read(pid, 'stat')",
	"    fields = data[data.rindex(b')') + 2:].split(b' ')",
	"    return fields[0], int(fields[19])",
	"def kill(fd, pid, start, table):",
	"    done.add((pid, start))",
	"    try:",
	"        if (pid, 'signal') in inject:",
	"            raise PermissionError(errno.EPERM, 'injected on the signal')",
	"        signal.pidfd_send_signal(fd, signal.SIGKILL)",
	"    except ProcessLookupError:",
	"        table[pid] = 'gone'",
	"        return False",
	"    except OSError as e:",
	"        table[pid] = f'error: pidfd_send_signal: {e}'",
	"        failed.add(pid)",
	"        return False",
	"    waiting[fd] = (pid, table, 'killed')",
	"    return True",
	"for pid, start0 in records:",
	"    try:",
	"        if foreign(pid):",
	"            recorded[pid] = 'error: another user owns it now (neither opened, read nor signalled)'",
	"            failed.add(pid)",
	"            continue",
	"        fd = os.pidfd_open(pid)",
	"    except OSError as e:",
	"        if e.errno in VANISHED:",
	"            recorded[pid] = 'gone'",
	"        else:",
	"            recorded[pid] = f'error: {e}'",
	"            failed.add(pid)",
	"        continue",
	"    kept = False",
	"    try:",
	"        state, start = stat(pid)",
	"        if start != start0:",
	"            recorded[pid] = 'replaced'",
	"        elif state in (b'Z', b'X'):",
	"            recorded[pid] = 'gone'",
	"        else:",
	"            env = read(pid, 'environ')",
	"            if marker in env.split(b'\\0'):",
	"                kept = kill(fd, pid, start, recorded)",
	"            elif env == b'':",
	"                done.add((pid, start))",
	"                waiting[fd] = (pid, recorded, 'exited')",
	"                kept = True",
	"            else:",
	"                recorded[pid] = 'refused'",
	"    except OSError as e:",
	"        if e.errno in VANISHED:",
	"            recorded[pid] = 'gone'",
	"        else:",
	"            recorded[pid] = f'error: {e}'",
	"            failed.add(pid)",
	"    finally:",
	"        if not kept:",
	"            os.close(fd)",
	"def sweep(first):",
	"    names = os.listdir('/proc')",
	"    if first:",
	"        for pid in vanish:",
	"            fd = os.pidfd_open(pid)",
	"            signal.pidfd_send_signal(fd, signal.SIGKILL)",
	"            select.select([fd], [], [], timeout)",
	"            os.close(fd)",
	"        if handshake:",
	"            listed, ready = handshake",
	"            open(listed, 'w').close()",
	"            while not os.path.exists(ready) and time.monotonic() < deadline:",
	"                time.sleep(0.01)",
	"            if not os.path.exists(ready):",
	"                errors.append(f'{ready} did not appear by the bound')",
	"    found = 0",
	"    for name in names:",
	"        if not name.isdigit() or int(name) in exclude or int(name) in failed:",
	"            continue",
	"        pid = int(name)",
	"        try:",
	"            if foreign(pid):",
	"                continue",
	"            fd = os.pidfd_open(pid)",
	"        except OSError as e:",
	"            if e.errno not in VANISHED:",
	"                errors.append(f'{pid}: {e}')",
	"                failed.add(pid)",
	"            continue",
	"        kept = False",
	"        try:",
	"            state, start = stat(pid)",
	"            if start >= born and state not in (b'Z', b'X') and (pid, start) not in done:",
	"                if marker in read(pid, 'environ').split(b'\\0'):",
	"                    found += 1",
	"                    kept = kill(fd, pid, start, swept)",
	"        except OSError as e:",
	"            if e.errno not in VANISHED:",
	"                errors.append(f'{pid}: {e}')",
	"                failed.add(pid)",
	"        finally:",
	"            if not kept:",
	"                os.close(fd)",
	"    return found",
	"rounds = []",
	"while True:",
	"    found = sweep(not rounds)",
	"    rounds.append(found)",
	"    while waiting and time.monotonic() < deadline:",
	"        for fd in select.select(list(waiting), [], [], max(0, deadline - time.monotonic()))[0]:",
	"            pid, table, outcome = waiting.pop(fd)",
	"            os.close(fd)",
	"            table[pid] = outcome",
	"    if waiting:",
	"        for fd, (pid, table, outcome) in waiting.items():",
	"            table[pid] = 'error: still running at the bound'",
	"            os.close(fd)",
	"        break",
	"    if found == 0:",
	"        break",
	"    if time.monotonic() >= deadline:",
	"        errors.append('marked processes still appeared at the bound')",
	"        break",
	"name = lambda table: {str(pid): said for pid, said in table.items()}",
	"print(json.dumps({'recorded': name(recorded), 'swept': name(swept), 'errors': errors, 'found': rounds}))",
].join("\n");

interface Sweep {
	recorded: Map<number, string>;
	swept: Map<number, string>;
	/** How many marked processes each round found; the last found none, unless the sweep failed. */
	found: number[];
}

/**
 * Runs `PIDFD_SWEEP` for `marker` over `owned` (pid to start time) and every process born from `born`
 * on, and returns what it did. Throws naming each process it could not end, or when the helper does not
 * answer in time: an error or a process still running fails the teardown.
 */
async function endMarked(
	owned: Map<number, number>,
	marker: string,
	born: number,
	python: string,
	options: {
		exclude?: number[];
		handshake?: [string, string];
		vanish?: number[];
		inject?: Array<[number, "uid" | "stat" | "environ" | "signal"]>;
	} = {},
): Promise<Sweep> {
	const { exclude = [], handshake = null, vanish = [], inject = [] } = options;
	const input = [marker, [...owned], born, exclude, EXIT_WAIT_MS / 1000, handshake, vanish, inject];
	const helper = Bun.spawn([python, "-c", PIDFD_SWEEP, JSON.stringify(input)], {
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	const output = Promise.all([new Response(helper.stdout).text(), new Response(helper.stderr).text()]);
	if (!(await within(helper.exited, EXIT_WAIT_MS * 3))) {
		helper.kill("SIGKILL");
		throw new Error("the pidfd helper did not finish");
	}
	const [stdout, stderr] = await output;
	let said: { recorded: Record<string, string>; swept: Record<string, string>; errors: string[]; found: number[] };
	try {
		said = JSON.parse(stdout);
	} catch {
		throw new Error(`the pidfd helper exited ${helper.exitCode} with no answer: ${stderr.slice(0, 300)}`);
	}
	const recorded = new Map([...owned.keys()].map(pid => [pid, said.recorded[pid] ?? "error: no answer"]));
	const swept = new Map(Object.entries(said.swept).map(([pid, outcome]) => [Number(pid), outcome]));
	const failures = [...recorded, ...swept]
		.filter(([, outcome]) => outcome.startsWith("error"))
		.map(([pid, outcome]) => `${pid} (${outcome})`)
		.concat(said.errors);
	if (failures.length > 0)
		throw new Error(`the teardown could not end every process of the run: ${failures.join(", ")}`);
	return { recorded, swept, found: said.found };
}

interface Memory {
	measured: number;
	pss: number;
	rss: number;
}

/**
 * `MEASURE`, `Pss` and `Rss` of one process in bytes, or why there is no reading: each field needs its
 * line, as `<field>: <n> kB`, one in smaps_rollup or one per mapping in smaps where there is no rollup.
 * `GONE` and `FOREIGN` are `procRead`'s; its other errors throw.
 */
async function readMemory(pid: number): Promise<Read<{ memory: Memory; rollup: boolean }> | string> {
	const rollup = await procRead(pid, "smaps_rollup");
	const text = rollup === GONE ? await procRead(pid, "smaps") : rollup;
	if (typeof text !== "string") return text;
	const lines = text.split("\n");
	const bytes = (field: string): number | undefined => {
		const pattern = new RegExp(`^${field}:\\s+(\\d+) kB$`);
		let count = 0;
		let kib = 0;
		for (const line of lines) {
			if (!line.startsWith(`${field}:`)) continue;
			const match = pattern.exec(line);
			if (!match) return undefined;
			count++;
			kib += Number(match[1]);
		}
		return count > 0 && (typeof rollup !== "string" || count === 1) ? kib * 1024 : undefined;
	};
	const measured = bytes(MEASURE);
	const pss = bytes("Pss");
	const rss = bytes("Rss");
	if (measured === undefined || pss === undefined || rss === undefined) {
		return `pid ${pid}: no valid ${[...new Set([MEASURE, "Pss", "Rss"])].join(", ")} line in its smaps`;
	}
	return { memory: { measured, pss, rss }, rollup: typeof rollup === "string" };
}

type Role = "parent" | "kernel" | "other";

interface Counted {
	pid: number;
	start: number;
	role: Role;
	memory: Memory;
	/** An other process's command line, which names it. */
	command?: string;
}

interface Reading {
	/** Each kernel read, with its start time. */
	kernels: Map<number, number>;
	/** The parent, each kernel and each other live process that holds the run's marker. */
	processes: Counted[];
	rollup: boolean;
}

interface Sample extends Reading {
	atS: number;
	active: number;
	waiting: number;
}

/**
 * The memory of the parent, of `pids`, the kernels, and of every other live process that holds the
 * run's `marker` (of this user and born from `born` on, a start time), or why there is none: an
 * unreadable parent; a pid that is no live kernel of this user under the parent, lacks the marker or
 * has no reading; a marked process with no valid reading; a kernel that, once every read is done, has
 * exited or is another process (another start time); or a /proc read that failed other than for a
 * process that vanished (`procRead`). An other process that has vanished or become a zombie by its
 * memory read, or has exited once every read is done, is left out, since it holds no memory; a kernel
 * that has done the same rejects the sample. A process once read as ours (the parent, a kernel, an
 * other process once its marker is read) that reads as another user's later in the sample is no exit:
 * the sample is rejected, and nothing more of it is read. `onStep` runs at each step of a kernel's or
 * an other process's reads: before its memory is read (once listed, or for a kernel once its checks
 * pass), once its memory is read, once its command line is read (an other process); only the sampler's
 * control passes it.
 */
async function sample(
	parentPid: number,
	pids: Iterable<number>,
	tmp: string,
	marker: string,
	born: number,
	onStep?: (pid: number, step: Step) => Promise<void>,
): Promise<Reading | string> {
	try {
		return await readSample(parentPid, pids, tmp, marker, born, onStep);
	} catch (err) {
		return `a /proc read failed: ${(err as Error).message}`;
	}
}

type Step = "listed" | "memory" | "command";

async function readSample(
	parentPid: number,
	pids: Iterable<number>,
	tmp: string,
	marker: string,
	born: number,
	onStep?: (pid: number, step: Step) => Promise<void>,
): Promise<Reading | string> {
	const parentStat = await procStat(parentPid);
	if (!live(parentStat)) return `the parent (pid ${parentPid}) has exited or is another user's`;
	const parent = await readMemory(parentPid);
	if (typeof parent !== "object") return `the parent (pid ${parentPid}): ${readFailure(parent)}`;
	const processes: Counted[] = [{ pid: parentPid, start: parentStat.start, role: "parent", memory: parent.memory }];
	const kernels = new Map<number, number>();
	let rollup = parent.rollup;
	for (const pid of pids) {
		const stat = await procStat(pid);
		if (!live(stat)) return `kernel ${pid} has exited or is another user's`;
		if (!(await descends(stat, parentPid))) return `pid ${pid} is no descendant of the parent`;
		if (!(await runsRunner(pid, tmp))) return `pid ${pid} does not run the runner script`;
		if (!(await hasMarker(pid, marker))) return `pid ${pid} lacks the run's marker ${marker} in its environment`;
		await onStep?.(pid, "listed");
		const read = await readMemory(pid);
		if (typeof read !== "object") return `kernel ${pid}: ${readFailure(read)}`;
		kernels.set(pid, stat.start);
		processes.push({ pid, start: stat.start, role: "kernel", memory: read.memory });
		rollup &&= read.rollup;
		await onStep?.(pid, "memory");
	}
	for (const [pid, start] of await markedProcesses(marker, born)) {
		if (pid === parentPid || kernels.has(pid)) continue;
		await onStep?.(pid, "listed");
		const read = await readMemory(pid);
		if (read === FOREIGN) return `marked process ${pid} became another user's before its memory was read`;
		if (read === GONE) continue;
		if (typeof read === "string") {
			// An exited process that its parent has not reaped lingers as a zombie, whose smaps reads empty.
			const now = await identity(pid, start);
			if (now === "gone") continue;
			if (now === "foreign") return `marked process ${pid} became another user's before its memory was read`;
			return `marked process ${pid}: ${read}`;
		}
		await onStep?.(pid, "memory");
		const cmdline = await procRead(pid, "cmdline");
		if (cmdline === FOREIGN) return `marked process ${pid} became another user's before its command line was read`;
		if (cmdline === GONE) continue;
		const command = cmdline
			.replace(/\0+$/, "")
			.replace(/[\0\s]+/g, " ")
			.slice(0, 160);
		processes.push({ pid, start, role: "other", memory: read.memory, command });
		rollup &&= read.rollup;
		await onStep?.(pid, "command");
	}
	for (const [pid, start] of kernels) {
		const now = await identity(pid, start);
		if (now === "foreign") return `kernel ${pid} became another user's during the sample`;
		if (now === "gone") return `kernel ${pid} exited during the sample`;
	}
	const counted: Counted[] = [];
	for (const p of processes) {
		const now = p.role === "other" ? await identity(p.pid, p.start) : "live";
		if (now === "foreign") return `marked process ${p.pid} became another user's by the sample's end`;
		if (now === "live") counted.push(p);
	}
	return { kernels, processes: counted, rollup };
}

const readFailure = (read: typeof GONE | typeof FOREIGN | string): string =>
	read === GONE ? "it has exited" : read === FOREIGN ? "it is another user's" : read;

/** The sum of `field` over the processes of `s`, or over those of `role` alone. */
const sum = (s: Reading, field: keyof Memory, role?: Role): number =>
	s.processes.reduce((n, p) => (role === undefined || p.role === role ? n + p.memory[field] : n), 0);
const measured = (s: Reading): number => sum(s, "measured");
const proportional = (s: Reading): number => sum(s, "pss");
const resident = (s: Reading): number => sum(s, "rss");
const others = (s: Reading): Counted[] => s.processes.filter(p => p.role === "other");

type Child = {
	pid: number;
	exitCode: number | null;
	signalCode: string | number | null;
	exited: Promise<number>;
	kill(signal: NodeJS.Signals): void;
};

/**
 * Ends `child` through Bun's own handle, SIGTERM then SIGKILL, each sent only while Bun reports the
 * child running (no exit code and no signal yet): once Bun has reaped it, its pid may be another
 * process's. Each wait is bounded by `EXIT_WAIT_MS`; throws when the child outlives them. Returns the
 * signals sent.
 */
async function endChild(child: Child): Promise<NodeJS.Signals[]> {
	const sent: NodeJS.Signals[] = [];
	for (const signal of ["SIGTERM", "SIGKILL"] as const) {
		if (child.exitCode !== null || child.signalCode !== null) break;
		child.kill(signal);
		sent.push(signal);
		if (await within(child.exited, EXIT_WAIT_MS)) return sent;
	}
	if (!(await within(child.exited, EXIT_WAIT_MS))) throw new Error(`child ${child.pid} did not exit`);
	return sent;
}

/**
 * One stand-in process under this process for each of `scripts`, each a python3 running it with `env`
 * (this process's when none is given), registered on `stack` for its end as soon as it is spawned, so
 * that none outlives a control, whatever fails; an end that is not seen within `EXIT_WAIT_MS` throws.
 * Returns once each runs its script.
 */
async function spawnStandIns(
	stack: AsyncDisposableStack,
	python: string,
	scripts: string[],
	env?: Record<string, string | undefined>,
): Promise<Child[]> {
	const procs = scripts.map(script => {
		const proc = Bun.spawn([python, script], { env, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
		stack.defer(async () => {
			proc.kill("SIGKILL");
			if (!(await within(proc.exited, EXIT_WAIT_MS))) throw new Error(`stand-in ${proc.pid} did not exit`);
		});
		return proc;
	});
	const deadline = Date.now() + EXIT_WAIT_MS;
	for (const [i, proc] of procs.entries()) {
		while ((await lastArgument(proc.pid)) !== scripts[i]) {
			if (Date.now() > deadline) throw new Error(`stand-in ${proc.pid} did not start ${scripts[i]}`);
			await Bun.sleep(50);
		}
	}
	return procs;
}

/** The start time of each of `procs`, read now; throws when one has already exited. */
async function startsOf(procs: Child[]): Promise<Map<number, number>> {
	const starts = new Map<number, number>();
	for (const proc of procs) {
		const stat = await procStat(proc.pid);
		if (!live(stat)) throw new Error(`stand-in ${proc.pid} exited early`);
		starts.set(proc.pid, stat.start);
	}
	return starts;
}

/**
 * The sampler's control, on stand-in kernels running `runner`, two with `TMPDIR=<markedDir>` as the
 * run's marker and one without, with the first one's start time as the boundary: with both marked ones
 * live a sample reads two and no other process; with a marked stand-in that holds `OTHER_CONTROL_BYTES`
 * started, and one without the marker, the next sample counts the marked one alone as an other process,
 * holding at least those bytes, and its sum grows by about them beside the parent's own change. An
 * injected EACCES on the marked holder's environ, on its stat, or on its stat once its memory is read,
 * rejects the sample; with its owner read as another user, the sample passes it over before any of
 * those faults, or one on its smaps or command line, is reached. With its owner read as another user
 * once it is listed, once its memory is read, or once its command line is read, the sample is
 * rejected, and so it is with the first kernel's owner read as another user once the second's memory is
 * read. With the first kernel killed after its read, during the read of the second, the sample is
 * rejected; with the first dead before the sample, so is that one; and one without the marker is
 * rejected. Then, on marked children of a stand-in that never reaps them, each exiting once told to:
 * an EACCES injected on the holder's smaps and smaps_rollup rejects the sample; an other process that
 * becomes a zombie once listed, before its memory is read, is left out of a sample that passes; and a
 * kernel that does so once its checks pass rejects the sample. Returns what the readings said; throws
 * when the sampler accepts a sample it must not or miscounts.
 */
async function checkSampler(tmp: string, python: string, runner: string, markedDir: string): Promise<string> {
	const marker = `TMPDIR=${markedDir}`;
	const marked = { ...process.env, TMPDIR: markedDir };
	await using standIns = new AsyncDisposableStack();
	const procs = await spawnStandIns(standIns, python, [runner, runner], marked);
	const [bare] = await spawnStandIns(standIns, python, [runner]);
	const pids = procs.map(proc => proc.pid);
	const born = Math.min(...(await startsOf(procs)).values());
	const whole = await sample(process.pid, pids, tmp, marker, born);
	if (typeof whole === "string" || whole.kernels.size !== 2 || others(whole).length > 0) {
		throw new Error(
			`the sampler's control: two live stand-in kernels read as ${typeof whole === "string" ? whole : `${whole.kernels.size} kernels and ${others(whole).length} other process(es)`}`,
		);
	}
	const holder = path.join(tmp, "holder.py");
	const bareHolder = path.join(tmp, "holder-bare.py");
	for (const script of [holder, bareHolder]) {
		await Bun.write(
			script,
			`import time\ndata = b"x" * ${OTHER_CONTROL_BYTES}\nopen(__file__ + ".ready", "w").close()\ntime.sleep(60)\n`,
		);
	}
	const [held] = await spawnStandIns(standIns, python, [holder], marked);
	await spawnStandIns(standIns, python, [bareHolder]);
	const deadline = Date.now() + EXIT_WAIT_MS;
	while (!(await Bun.file(`${holder}.ready`).exists()) || !(await Bun.file(`${bareHolder}.ready`).exists())) {
		if (Date.now() > deadline) throw new Error("the sampler's control: the stand-ins holding memory did not fill it");
		await Bun.sleep(50);
	}
	const heldStart = (await startsOf([held])).get(held.pid);
	const after = await sample(process.pid, pids, tmp, marker, born);
	if (typeof after === "string") throw new Error(`the sampler's control: with a stand-in holding memory: ${after}`);
	const [other, ...more] = others(after);
	if (!other || more.length > 0 || other.pid !== held.pid || other.start !== heldStart) {
		const counted = others(after).map(p => `${p.pid} (${p.command})`);
		throw new Error(
			`the sampler's control: the marked stand-in ${held.pid} holding memory, alone, is not what was counted as ` +
				`other: ${counted.join(", ") || "none"}`,
		);
	}
	const added =
		measured(after) - measured(whole) - (sum(after, "measured", "parent") - sum(whole, "measured", "parent"));
	if (other.memory.measured < OTHER_CONTROL_BYTES || added < OTHER_CONTROL_BYTES * 0.9) {
		throw new Error(
			`the sampler's control: the marked stand-in ${held.pid} holding ${OTHER_CONTROL_BYTES} bytes read as ` +
				`${other.memory.measured} bytes, and the sum grew ${added} bytes beside the parent's own change`,
		);
	}
	const faulted: string[] = [];
	for (const [file, late] of [
		["environ", false],
		["stat", false],
		["stat", true],
	] as const) {
		const fault = `${held.pid}/${file}`;
		const read = await withFaults(late ? [] : [fault], () =>
			sample(process.pid, pids, tmp, marker, born, async (pid, step) => {
				if (late && pid === held.pid && step === "memory") injected.add(fault);
			}),
		);
		if (typeof read !== "string" || !read.includes("EACCES")) {
			throw new Error(
				`the sampler's control: with EACCES injected on /proc/${fault}${late ? " once its memory was read" : ""}, ` +
					`a sample read ${typeof read === "string" ? read : `${others(read).length} other process(es)`}`,
			);
		}
		faulted.push(`${file}${late ? " once read" : ""} rejects it (${read})`);
	}
	const gated = await withFaults(
		["uid", "stat", "environ", "smaps_rollup", "smaps", "cmdline"].map(file => `${held.pid}/${file}`),
		() => sample(process.pid, pids, tmp, marker, born),
	);
	if (typeof gated === "string" || others(gated).length > 0) {
		throw new Error(
			`the sampler's control: the holder ${held.pid}, its owner read as another user, was not passed over before ` +
				`its reads: ${typeof gated === "string" ? gated : `${others(gated).length} other process(es) counted`}`,
		);
	}
	const turned: string[] = [];
	for (const [target, trigger, when] of [
		[held.pid, held.pid, "listed"],
		[held.pid, held.pid, "memory"],
		[held.pid, held.pid, "command"],
		[pids[0], pids[1], "memory"],
	] as const) {
		const read = await withFaults([], () =>
			sample(process.pid, pids, tmp, marker, born, async (pid, step) => {
				if (pid === trigger && step === when) injected.add(`${target}/uid`);
			}),
		);
		if (typeof read !== "string" || !read.includes("another user's")) {
			throw new Error(
				`the sampler's control: with ${target}'s owner read as another user once ${trigger}'s ${when} step was ` +
					`done, a sample read ${typeof read === "string" ? read : `${others(read).length} other process(es)`}`,
			);
		}
		turned.push(`after ${trigger === held.pid ? "its" : `kernel ${trigger}'s`} ${when} step (${read})`);
	}
	const cut = await sample(process.pid, pids, tmp, marker, born, async (pid, step) => {
		if (pid !== pids[1] || step !== "memory") return;
		procs[0].kill("SIGKILL");
		await procs[0].exited;
	});
	if (typeof cut !== "string") {
		throw new Error(`the sampler's control: a sample counted stand-in kernel ${pids[0]}, killed after its read`);
	}
	const dead = await sample(process.pid, pids, tmp, marker, born);
	if (typeof dead !== "string") {
		throw new Error(`the sampler's control: a sample counted stand-in kernel ${pids[0]}, dead before it`);
	}
	const unmarked = await sample(process.pid, [bare.pid], tmp, marker, born);
	if (typeof unmarked !== "string") {
		throw new Error(`the sampler's control: a sample counted stand-in kernel ${bare.pid}, which lacks the marker`);
	}
	const unreadable = await withFaults([`${held.pid}/smaps_rollup`, `${held.pid}/smaps`], () =>
		sample(process.pid, [], tmp, marker, born),
	);
	if (typeof unreadable !== "string" || !unreadable.includes("EACCES")) {
		throw new Error(
			`the sampler's control: with EACCES injected on the memory files of other process ${held.pid}, a sample ` +
				`read ${typeof unreadable === "string" ? unreadable : `${others(unreadable).length} other process(es)`}`,
		);
	}
	const exiting = path.join(tmp, "exiting.py");
	await Bun.write(
		exiting,
		[
			"import os, subprocess, sys, time",
			"wait = 'import os, sys, time\\nend = time.monotonic() + 60\\nwhile not os.path.exists(sys.argv[1]) and time.monotonic() < end:\\n    time.sleep(0.01)'",
			"other = subprocess.Popen([sys.executable, '-c', wait, __file__ + '.other'])",
			`kernel = subprocess.Popen([sys.executable, '-c', wait, __file__ + '.kernel', ${JSON.stringify(runner)}])`,
			"open(__file__ + '.tmp', 'w').write(f'{other.pid} {kernel.pid}')",
			"os.replace(__file__ + '.tmp', __file__ + '.pids')",
			"time.sleep(60)",
			"",
		].join("\n"),
	);
	const [reaper] = await spawnStandIns(standIns, python, [exiting], marked);
	// Run before the stand-ins' ends, which were registered first: its children exit, so none outlives it.
	standIns.defer(async () => {
		await Bun.write(`${exiting}.other`, "");
		await Bun.write(`${exiting}.kernel`, "");
	});
	let children: number[] = [];
	const childrenBy = Date.now() + EXIT_WAIT_MS;
	while (children.length !== 2) {
		if (Date.now() > childrenBy) throw new Error(`the sampler's control: stand-in ${reaper.pid} started no children`);
		await Bun.sleep(50);
		try {
			children = (await Bun.file(`${exiting}.pids`).text()).split(" ").map(Number);
		} catch (err) {
			if (!isEnoent(err)) throw err;
		}
	}
	const [otherChild, kernelChild] = children;
	const zombie = async (pid: number): Promise<boolean> => {
		const stat = await procStat(pid);
		return typeof stat === "object" && stat.state === "Z";
	};
	/** Before `pid`'s memory is read, tells it to exit, then waits until it is a zombie. */
	const exitBeforeRead =
		(pid: number, told: string) =>
		async (at: number, step: Step): Promise<void> => {
			if (at !== pid || step !== "listed") return;
			await Bun.write(told, "");
			const by = Date.now() + EXIT_WAIT_MS;
			while (!(await zombie(pid)) && Date.now() < by) await Bun.sleep(10);
		};
	const omitted = await sample(process.pid, [], tmp, marker, born, exitBeforeRead(otherChild, `${exiting}.other`));
	if (
		!(await zombie(otherChild)) ||
		typeof omitted === "string" ||
		others(omitted).some(p => p.pid === otherChild) ||
		!others(omitted).some(p => p.pid === reaper.pid)
	) {
		throw new Error(
			`the sampler's control: other process ${otherChild}, a zombie before its memory read, was not left out of a ` +
				`sample that counts its parent ${reaper.pid}: ` +
				(typeof omitted === "string" ? omitted : `others ${others(omitted).map(p => p.pid)}`),
		);
	}
	const exited = await sample(
		process.pid,
		[kernelChild],
		tmp,
		marker,
		born,
		exitBeforeRead(kernelChild, `${exiting}.kernel`),
	);
	if (!(await zombie(kernelChild)) || typeof exited !== "string" || !exited.startsWith(`kernel ${kernelChild}: `)) {
		throw new Error(
			`the sampler's control: kernel ${kernelChild}, a zombie before its memory read, did not reject the sample: ` +
				(typeof exited === "string" ? exited : `${exited.kernels.size} kernel(s) read`),
		);
	}
	return (
		`2 live stand-in kernels read as 2 and no other process; a marked stand-in holding ${OTHER_CONTROL_BYTES} ` +
		`bytes counted as other (pid ${other.pid}, ${MEASURE} ${other.memory.measured}), the sum growing ${added} ` +
		`bytes beside the parent's own change, and an unmarked one not counted; EACCES injected on its ` +
		`${faulted.join("; ")}; its owner read as another user, it is passed over before its reads; an owner ` +
		`read as another user once counted rejects the sample: ${turned.join("; ")}; one kernel killed after its ` +
		`read rejects the sample (${cut}); one dead before rejects it (${dead}); one without the marker rejects it ` +
		`(${unmarked}); EACCES injected on an other's memory files rejects it (${unreadable}); an other process ` +
		`that became a zombie before its memory read is left out (${otherChild}), and a kernel that did so ` +
		`rejects the sample (${exited})`
	);
}

/** The first live child of `pid` found, with its start time, within `EXIT_WAIT_MS`. */
async function childOf(pid: number): Promise<[number, number]> {
	const deadline = Date.now() + EXIT_WAIT_MS;
	for (;;) {
		for (const name of await fs.readdir("/proc")) {
			if (!/^\d+$/.test(name)) continue;
			const stat = await procStat(Number(name));
			if (live(stat) && stat.ppid === pid) return [Number(name), stat.start];
		}
		if (Date.now() > deadline) throw new Error(`stand-in ${pid} started no child`);
		await Bun.sleep(50);
	}
}

/**
 * Whether the process `pid` with start time `start` still lives (`live`), has gone (exited, or its pid
 * another process's), or is now another user's (`foreign`), of which nothing more is read.
 */
async function identity(pid: number, start: number): Promise<"live" | "gone" | "foreign"> {
	const stat = await procStat(pid);
	if (stat === FOREIGN) return "foreign";
	return live(stat) && stat.start === start ? "live" : "gone";
}

/** Whether the process `pid` with start time `start` still lives. */
async function alive(pid: number, start: number): Promise<boolean> {
	return (await identity(pid, start)) === "live";
}

/**
 * The teardown's control: `endMarked` on stand-ins under `dir`, the marked ones with
 * `TMPDIR=<dir>/marked`. Recorded: one marked, which must be killed; one unmarked with another start
 * time, standing for a pid another process took after the last read (replaced); one unmarked with its
 * own start time, a pid reused by a process without the marker (refused); and one that has exited
 * (gone). Not recorded, so found by the sweep alone: one marked, which must be killed; one that exits
 * after the first listing, before its reads, which must add nothing and no error; one that keeps
 * starting marked children and, once the first listing is done, starts one more and says that it runs
 * before the sweep reads on, so that one is born after a listing and must be found by a later round;
 * and one marked whose child lacks the marker, which must be left running. An unmarked one whose
 * arguments name the marked dir must be left running too, and no marked process may remain. Then, on
 * three recorded marked ones that the sweep is told to skip, an injected EACCES on a stat and on an
 * environ, and a refused signal, must each fail the teardown as recorded; and on three unrecorded marked
 * ones, the same three faults must each fail it from the sweep. And with their owners read as another
 * user, a recorded marked one must fail the teardown as unresolved, and an unrecorded one be passed over
 * with no error, each before an EACCES injected on its stat and environ is reached, and both be left
 * running. Whatever fails, a last sweep ends each marked process left, the spawner's children too, and
 * then, once every stand-in has ended, the unmarked child is released and must end within
 * `EXIT_WAIT_MS`; unreleased, it ends at its own limit, whatever the sweep did.
 */
async function checkTeardown(python: string, dir: string): Promise<string> {
	const markedDir = path.join(dir, "marked");
	const marker = `TMPDIR=${markedDir}`;
	const marked = { ...process.env, TMPDIR: markedDir };
	const sleeper = path.join(dir, "sleeper.py");
	const spawner = path.join(dir, "spawner.py");
	const parent = path.join(dir, "parent.py");
	const naming = path.join(markedDir, "inspect.py");
	await Bun.write(sleeper, "import time\ntime.sleep(60)\n");
	await Bun.write(naming, "import time\ntime.sleep(60)\n");
	// Bounded, so that it cannot outlive a control that fails before its end: it stops once its parent is gone.
	// A child it starts once `.listed` exists, which the sweep creates after its first listing, is born after
	// that listing; `.spawned` says that such a child runs, and the sweep reads on only once it exists.
	await Bun.write(
		spawner,
		[
			"import os, subprocess, time",
			"p, end = os.getppid(), time.monotonic() + 60",
			"listed, spawned = __file__ + '.listed', __file__ + '.spawned'",
			"while os.getppid() == p and time.monotonic() < end:",
			"    after = os.path.exists(listed)",
			"    subprocess.Popen(['sleep', '30'])",
			"    if after and not os.path.exists(spawned):",
			"        open(spawned, 'w').close()",
			"    time.sleep(0.02)",
			"",
		].join("\n"),
	);
	// Its child reads nothing of its parent, so the sweep's order cannot strand it: it waits for `.release`,
	// which the control's cleanup writes, or for a limit of its own.
	const release = `${parent}.release`;
	await Bun.write(
		parent,
		[
			"import os, subprocess, sys, time",
			"env = {key: value for key, value in os.environ.items() if key != 'TMPDIR'}",
			"child = 'import os, sys, time\\nend = time.monotonic() + 60\\nwhile not os.path.exists(sys.argv[1]) and time.monotonic() < end:\\n    time.sleep(0.1)'",
			"subprocess.Popen([sys.executable, '-c', child, __file__ + '.release'], env=env)",
			"time.sleep(60)",
			"",
		].join("\n"),
	);
	await using standIns = new AsyncDisposableStack();
	const unmarked: Array<[number, number]> = [];
	// Registered first, so run last, after its parent's end.
	standIns.defer(async () => {
		await Bun.write(release, "");
		const deadline = Date.now() + EXIT_WAIT_MS;
		for (const [pid, start] of unmarked) {
			while (await alive(pid, start)) {
				if (Date.now() > deadline) throw new Error(`the teardown's control: unmarked ${pid} outlived its release`);
				await Bun.sleep(100);
			}
		}
	});
	const ownedProcs = await spawnStandIns(
		standIns,
		python,
		[sleeper, sleeper, sleeper, sleeper, spawner, parent],
		marked,
	);
	const [ours, dead, found, vanishing, spawning, parentOfUnmarked] = ownedProcs;
	const strangers = await spawnStandIns(standIns, python, [sleeper, sleeper, naming]);
	const [moved, stranger, namer] = strangers;
	const starts = await startsOf([...ownedProcs, ...strangers]);
	const born = Math.min(...starts.values());
	standIns.defer(async () => {
		await endMarked(new Map(), marker, born, python);
	});
	const [unmarkedChild, unmarkedChildStart] = await childOf(parentOfUnmarked.pid);
	unmarked.push([unmarkedChild, unmarkedChildStart]);
	dead.kill("SIGKILL");
	await dead.exited;
	const sweep = await endMarked(
		new Map([
			[ours.pid, starts.get(ours.pid)!],
			[moved.pid, starts.get(moved.pid)! + 1],
			[stranger.pid, starts.get(stranger.pid)!],
			[dead.pid, starts.get(dead.pid)!],
		]),
		marker,
		born,
		python,
		{ handshake: [`${spawner}.listed`, `${spawner}.spawned`], vanish: [vanishing.pid] },
	);
	const wrong = (what: string): Error => new Error(`the teardown's control: ${what}`);
	for (const [proc, want] of [
		[ours, "killed"],
		[moved, "replaced"],
		[stranger, "refused"],
		[dead, "gone"],
	] as const) {
		if (sweep.recorded.get(proc.pid) !== want)
			throw wrong(`recorded ${proc.pid} read ${sweep.recorded.get(proc.pid)}, not ${want}`);
	}
	for (const proc of [found, spawning, parentOfUnmarked]) {
		if (sweep.swept.get(proc.pid) !== "killed")
			throw wrong(`marked ${proc.pid} was swept as ${sweep.swept.get(proc.pid)}`);
	}
	if (sweep.swept.has(vanishing.pid)) throw wrong(`${vanishing.pid}, exited during the listing, was swept`);
	const children = [...sweep.swept.keys()].filter(pid => !starts.has(pid));
	if (children.length === 0 || !(sweep.found[1] > 0)) {
		throw wrong(`${children.length} children of the spawner swept, rounds finding ${sweep.found.join(", ")}`);
	}
	const left = [...(await markedProcesses(marker, born)).keys()];
	if (left.length > 0) throw wrong(`marked ${left.join(", ")} still run(s) after the sweep`);
	for (const [pid, start] of [
		[moved.pid, starts.get(moved.pid)!],
		[stranger.pid, starts.get(stranger.pid)!],
		[namer.pid, starts.get(namer.pid)!],
		[unmarkedChild, unmarkedChildStart],
	]) {
		if (!(await alive(pid, start))) throw wrong(`unmarked ${pid} did not survive the sweep`);
	}
	const faults = (procs: Child[]): Array<[number, "stat" | "environ" | "signal"]> => [
		[procs[0].pid, "stat"],
		[procs[1].pid, "environ"],
		[procs[2].pid, "signal"],
	];
	const failing = await spawnStandIns(standIns, python, [sleeper, sleeper, sleeper], marked);
	const failingStarts = await startsOf(failing);
	const blocked = await endMarked(failingStarts, marker, Math.min(...failingStarts.values()), python, {
		exclude: failing.map(proc => proc.pid),
		inject: faults(failing),
	}).then(
		() => undefined,
		(err: Error) => err.message,
	);
	if (!blocked || failing.some(proc => !blocked.includes(`${proc.pid} (error: `))) {
		throw wrong(`injected errors on recorded processes did not each fail the teardown: ${blocked ?? "it passed"}`);
	}
	const unrecorded = await spawnStandIns(standIns, python, [sleeper, sleeper, sleeper], marked);
	const unrecordedStarts = await startsOf(unrecorded);
	const swept = await endMarked(new Map(), marker, Math.min(...unrecordedStarts.values()), python, {
		inject: faults(unrecorded),
	}).then(
		() => undefined,
		(err: Error) => err.message,
	);
	const sweepFailures = [
		`${unrecorded[0].pid}: [Errno 13] injected on /proc/${unrecorded[0].pid}/stat`,
		`${unrecorded[1].pid}: [Errno 13] injected on /proc/${unrecorded[1].pid}/environ`,
		`${unrecorded[2].pid} (error: pidfd_send_signal: `,
	];
	if (!swept || sweepFailures.some(failure => !swept.includes(failure))) {
		throw wrong(`injected errors on unrecorded processes did not each fail the sweep: ${swept ?? "it passed"}`);
	}
	const gated = await spawnStandIns(standIns, python, [sleeper, sleeper], marked);
	const gatedStarts = await startsOf(gated);
	const [recordedGated, sweptGated] = gated;
	const gate = await endMarked(
		new Map([[recordedGated.pid, gatedStarts.get(recordedGated.pid)!]]),
		marker,
		Math.min(...gatedStarts.values()),
		python,
		{
			inject: gated.flatMap(proc =>
				(["uid", "stat", "environ"] as const).map((what): [number, typeof what] => [proc.pid, what]),
			),
		},
	).then(
		() => undefined,
		(err: Error) => err.message,
	);
	const gatedLeft = await Promise.all(gated.map(proc => alive(proc.pid, gatedStarts.get(proc.pid)!)));
	if (
		!gate?.includes(`${recordedGated.pid} (error: another user owns it now`) ||
		gate.includes("injected") ||
		gate.includes(`${sweptGated.pid} (`) ||
		gate.includes(`${sweptGated.pid}: `) ||
		gatedLeft.includes(false)
	) {
		throw wrong(
			`with their owners read as another user, recorded ${recordedGated.pid} and unrecorded ` +
				`${sweptGated.pid}: ${gate ?? "the teardown passed"}; ${gatedLeft.filter(Boolean).length} of 2 still run`,
		);
	}
	return (
		`recorded: killed ${ours.pid}, replaced ${moved.pid}, refused ${stranger.pid}, gone ${dead.pid}; swept in ` +
		`rounds finding ${sweep.found.join(", ")}: ${found.pid}, ${spawning.pid}, ${parentOfUnmarked.pid} and ` +
		`${children.length} children of the spawner; nothing for ${vanishing.pid}, exited after the first listing; ` +
		`left running: ${unmarkedChild} (unmarked child), ${namer.pid} (names the dir); recorded with injected ` +
		`errors: ${blocked}; unrecorded with injected errors: ${swept}; owners read as another user, both left ` +
		`running and neither read: ${gate}, and unrecorded ${sweptGated.pid} passed over with no error`
	);
}

/**
 * The CLI's end's control, on two stand-ins seen through a handle that records each signal `endChild`
 * sends: a running one must be ended with one signal; one that a signal ended and Bun reaped (a signal
 * code and no exit code) must not be signalled again.
 */
async function checkEndChild(python: string, runner: string): Promise<string> {
	await using standIns = new AsyncDisposableStack();
	const [running, reaped] = await spawnStandIns(standIns, python, [runner, runner]);
	const watch = (proc: Child, sent: string[]): Child => ({
		pid: proc.pid,
		get exitCode() {
			return proc.exitCode;
		},
		get signalCode() {
			return proc.signalCode;
		},
		exited: proc.exited,
		kill(signal) {
			sent.push(signal);
			proc.kill(signal);
		},
	});
	const toRunning: string[] = [];
	await endChild(watch(running, toRunning));
	if (toRunning.length !== 1 || running.signalCode === null) {
		throw new Error(`the CLI's end's control: a running stand-in got ${toRunning.join(", ") || "no signal"}`);
	}
	reaped.kill("SIGKILL");
	await reaped.exited;
	if (reaped.signalCode === null || reaped.exitCode !== null) {
		throw new Error(`the CLI's end's control: stand-in ${reaped.pid} did not read as reaped by a signal`);
	}
	const toReaped: string[] = [];
	await endChild(watch(reaped, toReaped));
	if (toReaped.length > 0) {
		throw new Error(
			`the CLI's end's control: stand-in ${reaped.pid}, reaped by a signal, got ${toReaped.join(", ")}`,
		);
	}
	return (
		`a running stand-in got ${toRunning.join(", ")} and exited (${running.pid}); one reaped by ` +
		`${reaped.signalCode} got no signal (${reaped.pid})`
	);
}

/** The sampler's, the teardown's and the CLI's end's controls, on stand-ins under this process with their scripts under `dir`. */
async function checkControls(dir: string, python: string): Promise<string[]> {
	const runner = path.join(dir, `${KERNEL_MARK}-control`, "runner-control.py");
	await Bun.write(runner, "import time\ntime.sleep(60)\n");
	// The controls' marked stand-ins carry this marker; printed so that a sweep of the printed markers covers them.
	log(`run marker TMPDIR=${path.join(dir, "marked")}`);
	return [
		await checkSampler(dir, python, runner, path.join(dir, "marked")),
		await checkTeardown(python, dir),
		await checkEndChild(python, runner),
	];
}

/**
 * Ends the CLI, then every process of the run. The CLI is ended through Bun's handle (`endChild`), and
 * only once it is gone, so that it starts nothing more, does the sweep run: `endMarked` with the run's
 * `marker`, over `owned` (the kernels the sampler verified) and every process of this user born from
 * `born` (the CLI's start time) on, rescanning until none holds the marker. While Bun reports the CLI
 * running its pid is left out of the sweep, which never signals it. Every failure is kept and thrown
 * together at the end, so that the sweep runs even when the CLI outlived its signals; so do pipes that
 * do not close.
 */
async function stopRun(
	child: Child,
	owned: Map<number, number>,
	marker: string,
	born: number | undefined,
	python: string,
	pipes: Promise<unknown>[],
): Promise<void> {
	const errors: Error[] = [];
	let sent: NodeJS.Signals[] = [];
	try {
		sent = await endChild(child);
	} catch (err) {
		errors.push(err as Error);
	}
	let swept = "no sweep: the CLI's start time was never read";
	if (born !== undefined) {
		const running = child.exitCode === null && child.signalCode === null;
		try {
			const sweep = await endMarked(owned, marker, born, python, { exclude: running ? [child.pid] : [] });
			const tally = (outcomes: Map<number, string>): string => {
				const counts = new Map<string, number>();
				for (const outcome of outcomes.values()) counts.set(outcome, (counts.get(outcome) ?? 0) + 1);
				return [...counts].map(([outcome, n]) => `${n} ${outcome}`).join(", ") || "none";
			};
			swept =
				`${sweep.recorded.size} recorded (${tally(sweep.recorded)}), ${sweep.swept.size} swept ` +
				`(${tally(sweep.swept)}) in ${sweep.found.length} round(s)`;
		} catch (err) {
			errors.push(err as Error);
			swept = "failed";
		}
	}
	if (!(await within(Promise.allSettled(pipes), EXIT_WAIT_MS))) {
		errors.push(new Error(`the CLI's pipes did not close in ${EXIT_WAIT_MS / 1000} s`));
	}
	log(`teardown: the CLI got ${sent.join(" then ") || "no signal"}; processes with the run's marker: ${swept}`);
	if (errors.length === 1) throw errors[0];
	if (errors.length > 1) throw new AggregateError(errors, errors.map(err => err.message).join("; "));
}

/** One process counted in a sample, as the result record lists it. */
interface Entry {
	pid: number;
	start: number;
	role: Role;
	measured: number;
	pss: number;
	rss: number;
	command?: string;
}

interface Result {
	metric: string;
	helpers: number;
	bash_calls: number;
	payload_bytes: number;
	baseline: number;
	parent: number;
	kernels: number;
	others: number;
	growth: number;
	bound: number;
	barrier_samples: number;
	kernel_count: number;
	pss_growth: number;
	rss_growth: number;
	smaps_rollup: boolean;
	verdict: "PASS" | "FAIL" | null;
	/** Each process counted at the deciding sample. */
	processes: Entry[];
	/** Each process counted at the baseline sample. */
	baseline_processes: Entry[];
}

/**
 * One run of `helpers` helpers, to its result. Its resources are disposed of in reverse before it
 * returns: the CLI and every kernel the run owns end before the server stops and the home goes. A
 * disposal that fails throws, so a result comes only after a verified teardown.
 */
async function measure(helpers: number): Promise<Result> {
	const python = $which("python3");
	if (!python) throw new Error("the controls and the teardown need python3 on PATH");
	await using cleanup = new AsyncDisposableStack();
	// Not `cleanup.use`: its `Symbol.asyncDispose` swallows a removal that fails.
	const homeDir = TempDir.createSync("@omp-subagent-memory-");
	cleanup.defer(() => homeDir.remove());
	const home = homeDir.path();
	const agentDir = path.join(home, ".omp/agent");
	const cwd = path.join(home, "work");
	const tmp = path.join(home, "tmp");
	await fs.mkdir(cwd, { recursive: true });
	await fs.mkdir(tmp, { recursive: true });
	/** What makes a process the run's: the CLI's TMPDIR, which its kernels inherit, as one environ entry. */
	const marker = `TMPDIR=${tmp}`;
	log(`run marker ${marker}`);
	const [samplerControl, teardownControl, endControl] = await checkControls(path.join(home, "control"), python);
	log(`sampler control: ${samplerControl}`);
	log(`teardown control: ${teardownControl}`);
	log(`CLI's end control: ${endControl}`);
	const payloadPath = path.join(home, "payload.txt");
	const line = "the payload line: a fixed text that every bash call prints, about one hundred bytes of it.\n";
	const payload = line.repeat(Math.ceil(PAYLOAD_BYTES / line.length)).slice(0, PAYLOAD_BYTES);
	await Bun.write(payloadPath, payload);

	const stub = new Stub(helpers, payloadPath, payload);
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		idleTimeout: 0,
		async fetch(request) {
			if (request.method === "POST" && new URL(request.url).pathname.endsWith("/v1/messages")) {
				return stub.answer(await request.text(), request.signal);
			}
			return Response.json({ data: [], has_more: false });
		},
	});
	cleanup.defer(async () => {
		stub.release();
		await server.stop(true);
	});
	await Bun.write(
		path.join(agentDir, "models.yml"),
		[
			"providers:",
			"  stub:",
			`    baseUrl: http://127.0.0.1:${server.port}`,
			"    apiKey: placeholder-not-a-credential",
			"    api: anthropic-messages",
			"    auth: apiKey",
			"    disableStrictTools: true",
			"    models:",
			`      - id: ${MODEL}`,
			"        name: Stub",
			"        reasoning: false",
			"        input: [text]",
			"        contextWindow: 1000000",
			"        maxTokens: 8192",
			"        cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0}",
			"",
		].join("\n"),
	);
	await Bun.write(
		path.join(agentDir, "config.yml"),
		[
			"compaction:",
			"  enabled: false",
			"retry:",
			"  enabled: false",
			"providers:",
			"  cacheWarming: off",
			"task:",
			`  maxConcurrency: ${helpers}`,
			"  workerThreads: 0",
			"python:",
			"  kernelMode: session",
			"",
		].join("\n"),
	);

	const child = Bun.spawn(
		[
			process.execPath,
			path.join(import.meta.dir, "../src/cli.ts"),
			"--mode",
			"rpc",
			"--no-ui",
			"--no-extensions",
			"--no-skills",
			"--no-rules",
			"--model",
			`stub/${MODEL}`,
		],
		{
			cwd,
			env: {
				HOME: home,
				PATH: process.env.PATH,
				TMPDIR: tmp,
				XDG_CONFIG_HOME: home,
				XDG_DATA_HOME: home,
				PI_CODING_AGENT_DIR: agentDir,
				NO_COLOR: "1",
			},
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
		},
	);
	/** The kernels the sampler verified, each with its start time, for the teardown's sweep to account for. */
	const owned = new Map<number, number>();
	// Read while the CLI is surely Bun's unreaped child, so that it is the CLI's. A read that fails is
	// thrown only once the CLI's end is registered.
	const bornRead = await procStat(child.pid).then(
		stat => (typeof stat === "object" ? stat.start : readFailure(stat)),
		(err: Error) => err.message,
	);
	const born = typeof bornRead === "number" ? bornRead : undefined;
	const stderr = new Response(child.stderr).text();
	const ready = Promise.withResolvers<void>();
	let promptSettled = false;
	const frames = (async () => {
		const decoder = new TextDecoder();
		for await (const raw of readLines(child.stdout)) {
			const text = decoder.decode(raw);
			if (!text.startsWith("{")) continue;
			let frame: { type?: string };
			try {
				frame = JSON.parse(text);
			} catch {
				continue;
			}
			if (frame.type === "ready") ready.resolve();
			if (frame.type === "prompt_result") promptSettled = true;
		}
	})();
	cleanup.defer(() => stopRun(child, owned, marker, born, python, [frames, stderr]));
	if (born === undefined) throw new Error(`the CLI's start time (pid ${child.pid}) could not be read: ${bornRead}`);
	let childExited = false;
	void child.exited.then(() => {
		childExited = true;
	});
	const startedAt = Date.now();
	const take = async (pids: Iterable<number>): Promise<Sample | string> => {
		const reading = await sample(child.pid, pids, tmp, marker, born);
		if (typeof reading === "string") return reading;
		for (const [pid, start] of reading.kernels) owned.set(pid, start);
		return {
			...reading,
			atS: Math.round((Date.now() - startedAt) / 1000),
			active: stub.active,
			waiting: stub.waiting,
		};
	};
	const fault = async (): Promise<string | undefined> => {
		if (childExited) return `the CLI exited during the run: ${await stderr}`;
		if (stub.refused.size > 0) return `${stub.refused.size} helper(s) were offered no eval or bash tool`;
		const [evalFailed] = stub.evalFailed;
		if (evalFailed) return `helper ${evalFailed[0]}: its eval failed: ${evalFailed[1]}`;
		const [bashFailed] = stub.bashFailed;
		if (bashFailed) return `helper ${bashFailed[0]}: ${bashFailed[1]}`;
		const [dropped] = stub.dropped;
		if (dropped !== undefined) return `helper ${dropped}: its held last request was closed`;
		if (promptSettled && stub.taskCalls === 0) return "the parent turn ended without the task call";
		return undefined;
	};

	const start = await withTimeout(
		Promise.race([ready.promise.then(() => "ready"), child.exited.then(() => "exited")]),
		READY_TIMEOUT_MS,
		`no ready frame in ${READY_TIMEOUT_MS / 1000} s`,
	);
	if (start === "exited") {
		throw new Error(`the CLI exited (${child.exitCode}) before its ready frame: ${await stderr}`);
	}
	await Bun.sleep(SETTLE_MS);
	const figures = (s: Sample): string =>
		`parent ${MEASURE}=${sum(s, "measured", "parent")} kernels ${MEASURE}=${sum(s, "measured", "kernel")} ` +
		`others=${others(s).length} others ${MEASURE}=${sum(s, "measured", "other")}`;
	const idle: Sample[] = [];
	for (let i = 0; i < BASELINE_SAMPLES; i++) {
		if (i > 0) await Bun.sleep(SAMPLE_MS);
		const early = await census(tmp, born);
		if (early.size > 0) throw new Error(`kernel(s) ${[...early.keys()].join(", ")} ran before the prompt`);
		const s = await take([]);
		if (typeof s === "string") throw new Error(`idle sample ${i + 1}: ${s}`);
		idle.push(s);
		log(`t=${s.atS}s idle ${MEASURE}=${measured(s)} ${figures(s)}`);
	}
	const base = idle.reduce((best, s) => (measured(s) < measured(best) ? s : best));
	const baseline = measured(base);
	const growthOf = (s: Sample): number => measured(s) - baseline;

	child.stdin.write(
		`${JSON.stringify({ id: "memory-test", type: "prompt", message: `${PARENT_MARK}: spawn the helpers with one task call.` })}\n`,
	);
	await child.stdin.flush();
	const deadline = Date.now() + RUN_TIMEOUT_MS;
	while (stub.waiting < helpers) {
		const why = await fault();
		if (why) throw new Error(why);
		if (Date.now() > deadline) {
			throw new Error(
				`${stub.waiting} of ${helpers} helpers reached their last request in ${RUN_TIMEOUT_MS / 1000} s`,
			);
		}
		await Bun.sleep(SAMPLE_MS);
		const s = await take(stub.kernels.values());
		log(
			typeof s === "string"
				? `active=${stub.active} waiting=${stub.waiting}: no sample: ${s}`
				: `t=${s.atS}s active=${s.active} kernels=${s.kernels.size} waiting=${s.waiting} ` +
						`growth=${growthOf(s)} ${figures(s)}`,
		);
	}

	const pids = new Set(stub.kernels.values());
	if (stub.kernels.size !== helpers || pids.size !== helpers) {
		throw new Error(`${pids.size} distinct kernel pids from ${stub.kernels.size} evals, not ${helpers}`);
	}
	log(
		`all ${helpers} helpers wait, each with ${BASH_CALLS} bash results holding the ${PAYLOAD_BYTES}-byte ` +
			`payload and the call's marker, none failed; kernel pids ${[...pids].sort((a, b) => a - b).join(" ")}`,
	);
	const barrier: Sample[] = [];
	for (let i = 1; i <= SAMPLES_AT_BARRIER; i++) {
		if (i > 1) await Bun.sleep(SAMPLE_MS);
		const s = await take(pids);
		if (typeof s === "string") throw new Error(`barrier sample ${i}: ${s}`);
		// A helper that stopped waiting during the reads is in `stub.dropped`, which `fault` reports.
		const why = (await fault()) ?? (s.waiting === helpers ? undefined : `${s.waiting} of ${helpers} helpers wait`);
		if (why) throw new Error(`barrier sample ${i}: ${why}`);
		const moved = [...(barrier[0]?.kernels ?? [])].find(([pid, start]) => s.kernels.get(pid) !== start);
		if (moved) {
			throw new Error(
				`barrier sample ${i}: kernel ${moved[0]} started at ${s.kernels.get(moved[0])}, not ${moved[1]}`,
			);
		}
		barrier.push(s);
		log(
			`barrier sample ${i}: t=${s.atS}s waiting=${s.waiting} kernels=${s.kernels.size}, the same pids and ` +
				`start times as the first, all still live at the end of the sample; growth=${growthOf(s)} ` +
				`${figures(s)}; Pss growth ${proportional(s) - proportional(base)}, resident-sum growth ` +
				`${resident(s) - resident(base)}`,
		);
	}

	const deciding = barrier.reduce((best, s) => (growthOf(s) > growthOf(best) ? s : best));
	const growth = growthOf(deciding);
	const pssGrowth = proportional(deciding) - proportional(base);
	const rssGrowth = resident(deciding) - resident(base);
	const rollup = idle.every(s => s.rollup) && barrier.every(s => s.rollup);
	log(
		`${helpers} helpers, each one Python eval then ${BASH_CALLS} bash calls of ${PAYLOAD_BYTES} bytes, ` +
			`all on the main thread; ${MEASURE} from /proc/<pid>/${rollup ? "smaps_rollup" : "smaps"}`,
	);
	log(
		`baseline ${baseline} bytes at t=${base.atS}s: the smallest of ${BASELINE_SAMPLES} samples of the processes ` +
			`with the run's marker, the parent ready and idle; ${figures(base)}`,
	);
	for (const [when, s] of [
		["baseline", base],
		["deciding sample", deciding],
	] as const) {
		for (const p of others(s)) {
			log(`${when}: other process ${p.pid} (start ${p.start}), ${MEASURE} ${p.memory.measured}: ${p.command}`);
		}
	}
	log(
		`deciding sample t=${deciding.atS}s, the largest growth of ${barrier.length} barrier samples: ` +
			`${deciding.kernels.size} kernels, ${figures(deciding)}, growth ${growth} bytes (${formatBytes(growth)}); Pss ` +
			`grew ${pssGrowth} bytes and the sum of resident sizes ${rssGrowth} bytes`,
	);
	const entries = (s: Sample): Entry[] =>
		s.processes.map(p => ({
			pid: p.pid,
			start: p.start,
			role: p.role,
			measured: p.memory.measured,
			pss: p.memory.pss,
			rss: p.memory.rss,
			...(p.command === undefined ? {} : { command: p.command }),
		}));
	return {
		metric: MEASURE,
		helpers,
		bash_calls: BASH_CALLS,
		payload_bytes: PAYLOAD_BYTES,
		baseline,
		parent: sum(deciding, "measured", "parent"),
		kernels: sum(deciding, "measured", "kernel"),
		others: sum(deciding, "measured", "other"),
		growth,
		bound: BOUND_BYTES,
		barrier_samples: barrier.length,
		kernel_count: deciding.kernels.size,
		pss_growth: pssGrowth,
		rss_growth: rssGrowth,
		smaps_rollup: rollup,
		verdict: helpers !== VERDICT_HELPERS || !rollup ? null : growth <= BOUND_BYTES ? "PASS" : "FAIL",
		processes: entries(deciding),
		baseline_processes: entries(base),
	};
}

describe.skipIf(HELPERS_SETTING === undefined)("subagent memory", () => {
	const helpers = Number(HELPERS_SETTING);
	const judged = helpers === VERDICT_HELPERS;
	const unmeasurable = judged && !HAS_ROLLUP;
	if (unmeasurable) {
		log(
			`skipped: no /proc/self/smaps_rollup, so ${MEASURE} may not divide the kernels' shared pages and ` +
				`${VERDICT_HELPERS} helpers could give no verdict`,
		);
	}
	test.skipIf(unmeasurable)(
		Number.isSafeInteger(helpers) && !judged
			? `the run's processes measured with ${helpers} helpers on the main thread, with no verdict`
			: "the run's processes grow by at most 4 GiB with 100 helpers on the main thread",
		async () => {
			if (!Number.isSafeInteger(helpers) || helpers < 1) {
				throw new Error(
					`PI_TEST_SUBAGENT_MEMORY_HELPERS must be a positive integer, not ${JSON.stringify(HELPERS_SETTING)}`,
				);
			}
			const result = await measure(helpers);
			log(`result ${JSON.stringify(result)}`);
			if (!judged) {
				log(`no verdict: the ${formatBytes(BOUND_BYTES)} bound is for ${VERDICT_HELPERS} helpers, not ${helpers}`);
				return;
			}
			if (result.verdict === null) {
				throw new Error("no verdict: a sample read /proc/<pid>/smaps, not the smaps_rollup that /proc/self has");
			}
			const cmp = result.verdict === "PASS" ? "<=" : ">";
			log(
				`${result.verdict}: growth ${formatBytes(result.growth)} ${cmp} ${formatBytes(BOUND_BYTES)} ` +
					`(${result.growth} ${cmp} ${BOUND_BYTES} bytes)`,
			);
			expect(result.growth).toBeLessThanOrEqual(BOUND_BYTES);
		},
		RUN_TIMEOUT_MS + 5 * 60_000,
	);
});
