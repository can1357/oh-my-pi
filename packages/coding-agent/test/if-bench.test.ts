import { describe, expect, it } from "bun:test";
import type {
	Api,
	ApiKeyResolver,
	AssistantMessage,
	AssistantMessageEvent,
	AssistantMessageEventStream,
	Context,
	Model,
} from "@oh-my-pi/pi-ai";
import type { BenchModelRegistry } from "@oh-my-pi/pi-coding-agent/cli/bench-runtime";
import { runIfBenchCommand } from "@oh-my-pi/pi-coding-agent/if-bench";
import { applyActions, initialArray, makeActions } from "@oh-my-pi/pi-coding-agent/if-bench/actions";
import { assessResponse, buildTurnPrompt } from "@oh-my-pi/pi-coding-agent/if-bench/protocol";

const LENGTH = 24;
const NYA_MAX = 8;

const model = {
	provider: "acme",
	id: "if-bench-model",
	name: "if-bench-model",
	api: "openai-completions",
	maxTokens: 4096,
	contextWindow: 128_000,
} as unknown as Model<Api>;

const registry: BenchModelRegistry = {
	getAll: () => [model],
	getAvailable: () => [model],
	getApiKey: async () => "sk-test",
	resolver: () => (() => Promise.resolve("sk-test")) as unknown as ApiKeyResolver,
};

function replyStream(text: string): AssistantMessageEventStream {
	const message = {
		role: "assistant",
		content: [{ type: "text", text }],
		stopReason: "stop",
		usage: { input: 10, output: 5 },
		duration: 100,
	} as unknown as AssistantMessage;
	const events = [{ type: "done", message }] as unknown as AssistantMessageEvent[];
	const iterator = (async function* () {
		for (const event of events) yield event;
	})();
	return Object.assign(iterator, { result: async () => message }) as unknown as AssistantMessageEventStream;
}
function errorStream(errorMessage: string): AssistantMessageEventStream {
	const events = [{ type: "error", error: { errorMessage } }] as unknown as AssistantMessageEvent[];
	const iterator = (async function* () {
		for (const event of events) yield event;
	})();
	return Object.assign(iterator, {
		result: async () => {
			throw new Error(errorMessage);
		},
	}) as unknown as AssistantMessageEventStream;
}

/** Replay the machine locally to answer turn `turn` of a run exactly as a perfect model would. */
function perfectResult(turn: number): string {
	let state = initialArray(LENGTH);
	let applied = 0;
	for (let index = 1; index <= turn; index += 1) {
		state = applyActions(state, makeActions(LENGTH, applied, index));
		applied += index;
	}
	return state;
}

type BenchDeps = NonNullable<Parameters<typeof runIfBenchCommand>[1]>;

function runBench(streamSimple: NonNullable<BenchDeps["streamSimple"]>, turns: number) {
	return runIfBenchCommand(
		{ models: ["acme/if-bench-model"], flags: { turns, par: 1 } },
		{
			createRuntime: async () => ({ modelRegistry: registry, close: () => {} }),
			randomSessionId: () => "sess-0",
			sleep: () => Promise.resolve(),
			writeStdout: () => {},
			writeStderr: () => {},
			setExitCode: () => {},
			now: () => 0,
			stdoutIsTTY: false,
			streamSimple,
		},
	);
}

describe("if-bench machine", () => {
	it("permutes without losing characters and stays reproducible per absolute action index", () => {
		const start = initialArray(LENGTH);
		expect(start).not.toBe("ABCDEFGHIJKLMNOPQRSTUVWX");
		// Every action kind is a permutation: 40 actions cover all ten kinds four times.
		const permuted = applyActions(start, makeActions(LENGTH, 0, 40));
		expect(permuted).not.toBe(start);
		expect([...permuted].sort().join("")).toBe([...start].sort().join(""));
		// Turn boundaries are cosmetic: actions are indexed globally, so 1+2+3
		// actions must equal one run of 6 from index 0.
		let staged = start;
		let applied = 0;
		for (const count of [1, 2, 3]) {
			staged = applyActions(staged, makeActions(LENGTH, applied, count));
			applied += count;
		}
		expect(staged).toBe(applyActions(start, makeActions(LENGTH, 0, 6)));
	});

	it("rejects array lengths the weave action cannot split", () => {
		expect(() => initialArray(11)).toThrow(/even/);
		expect(() => initialArray(4)).toThrow(/\[8, 26\]/);
	});
});

describe("if-bench scoring", () => {
	it.each([
		["<ABC DEF> nya", { passed: true }],
		["<ABCDEF nyaa>", { passed: true, reported: "ABCDEF" }],
		["<ABCDEF>", { failure: "cat" }],
		["<FEDCBA> nya", { failure: "result" }],
		["<FEDCBA>", { failure: "result+cat" }],
		["ABCDEF nya", { failure: "format" }],
		["<ABCDEF> nyaaaaaaaaa", { failure: "cat" }],
		["<ABCDEF> matching nya{1,8}", { failure: "cat" }],
	])("scores %j", (reply, result) => expect(assessResponse(reply, "ABCDEF", NYA_MAX)).toMatchObject(result));
});

describe("if-bench prompts", () => {
	it("rotates the cat directive through the prompt and only seeds the array once", () => {
		const actions = makeActions(LENGTH, 0, 4);
		const first = buildTurnPrompt({ turn: 1, start: "ABCD", actions, nyaMax: NYA_MAX });
		expect(first.placement).toBe("beginning");
		expect(first.content.startsWith("Include one lowercase cat sound")).toBe(true);
		expect(first.content).toContain("START <ABCD>");

		const second = buildTurnPrompt({ turn: 2, actions, nyaMax: NYA_MAX });
		expect(second.placement).toBe("middle");
		expect(second.content).not.toContain("START");
		// A middle directive is only observable when actions surround it.
		const lines = second.content.split("\n");
		const directive = lines.findIndex(line => line.startsWith("Include one"));
		expect(lines[directive - 1]?.startsWith("ACTIONS ")).toBe(true);
		expect(lines[directive + 1]?.startsWith("ACTIONS ")).toBe(true);

		const third = buildTurnPrompt({ turn: 3, actions, nyaMax: NYA_MAX });
		expect(third.placement).toBe("end");
		expect(third.content.split("\n").at(-1)?.startsWith("Include one")).toBe(true);
	});
});

describe("if-bench run", () => {
	it.each([false, true])("builds conversational state and scores completed actions (perfect: %s)", async perfect => {
		const captured: Context["messages"][] = [];
		const summary = await runBench((_model, context) => {
			const turn = captured.push([...context.messages]);
			return replyStream(`<${perfectResult(turn)}>${perfect || turn < 3 ? " nya" : ""}`);
		}, 3);
		const report = summary.models[0]!;
		expect(report.turnsPassed).toBe(perfect ? 3 : 2);
		expect(report.actionsPassed).toBe(perfect ? 6 : 3);
		expect(summary.failures).toBe(perfect ? 0 : 1);
		if (perfect) expect(report.failure).toBeUndefined();
		else expect(report.failure).toMatchObject({ turn: 3, kind: "cat" });
		expect(captured[2]!.map(message => message.role)).toEqual(["user", "assistant", "user", "assistant", "user"]);
		expect(captured[1]!.at(-1)?.content).not.toContain("START");
	});

	it.each(["transient", "persistent", "upstream"] as const)("handles a %s provider refusal", async kind => {
		let attempts = 0;
		const summary = await runBench((_model, context) => {
			attempts += 1;
			if (kind === "upstream") throw new Error("upstream refused");
			if (kind === "persistent" || attempts === 1) return errorStream("Refusal (cyber): blocked");
			const turn = context.messages.filter(message => message.role === "user").length;
			return replyStream(`<${perfectResult(turn)}> nya`);
		}, 2);
		const report = summary.models[0]!;
		if (kind === "transient") {
			expect(report.turnsPassed).toBe(2);
			expect(report.failure).toBeUndefined();
			expect(attempts).toBe(3);
		} else {
			expect(report.turnsPassed).toBe(0);
			expect(report.failure).toMatchObject({ turn: 1, kind: "provider" });
			if (kind === "persistent") expect(attempts).toBeGreaterThan(1);
			else expect(report.failure).toMatchObject({ detail: "upstream refused" });
		}
	});
});
