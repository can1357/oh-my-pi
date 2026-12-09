import { afterEach, beforeEach, describe, expect, it, setSystemTime, vi } from "bun:test";
import * as os from "node:os";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import * as ai from "@oh-my-pi/pi-ai";
import type { AssistantMessage, Model, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { getSettingsForTab } from "@oh-my-pi/pi-coding-agent/config/settings-defs";
import { createSettingsHost } from "@oh-my-pi/pi-coding-agent/config/settings-ui";
import type { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { cfgDisplayShowTokenUsage } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { SecretObfuscator } from "@oh-my-pi/pi-coding-agent/secrets/obfuscator";
import { CostGate } from "@oh-my-pi/pi-coding-agent/session/cost-gate";
import { SKILL_PROMPT_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/transcript/messages";
import {
	buildStepDigest,
	localStepSummary,
	normalizeStepSummary,
	STEP_SUMMARY_CUSTOM_TYPE,
	stepRequestFromMessages,
	stepSummariesFromEntries,
	StepSummarizer,
} from "@oh-my-pi/pi-coding-agent/step-summary/step-summarizer";
import { COLLAB_PROMPT_MESSAGE_TYPE } from "@oh-my-pi/pi-wire";

function assistant(content: AssistantMessage["content"]): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		stopReason: "toolUse",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		timestamp: 1,
	};
}

function result(toolCallId: string, text: string, isError = false): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId,
		toolName: "bash",
		content: [{ type: "text", text }],
		isError,
		timestamp: 2,
	};
}

function toolResult(toolCallId: string, toolName: string, details: unknown, isError = false): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId,
		toolName,
		content: [{ type: "text", text: "" }],
		details,
		isError,
		timestamp: 2,
	};
}

/** A registered session secret: distinctive text, no real credential shape. */
const SECRET = "stepdigestfixture".repeat(2);

/** Whether `text` holds any 8-character stretch of `secret`. */
function leaksSecret(text: string, secret: string): boolean {
	for (let i = 0; i + 8 <= secret.length; i++) if (text.includes(secret.slice(i, i + 8))) return true;
	return false;
}

/** The mask a session holding `SECRET` applies to text bound for a model. */
function secretMask(): (text: string) => string {
	const obfuscator = new SecretObfuscator([{ type: "plain", content: SECRET }]);
	return text => obfuscator.obfuscate(text);
}

describe("localStepSummary", () => {
	it("captions read-only search steps from arguments and result counts", () => {
		expect(
			localStepSummary({
				message: assistant([
					{ type: "toolCall", id: "g", name: "grep", arguments: { pattern: "retryLoop", path: "src" } },
					{ type: "toolCall", id: "f", name: "glob", arguments: { path: "src/**/*.md" } },
					{ type: "toolCall", id: "r1", name: "read", arguments: { path: "src/session/manager.ts:50-80" } },
					{ type: "toolCall", id: "r2", name: "read", arguments: { path: "src/b.ts" } },
					{ type: "toolCall", id: "r3", name: "read", arguments: { path: "src/session/manager.ts:200-220" } },
				]),
				toolResults: [
					toolResult("g", "grep", { matchCount: 3, fileCount: 1 }),
					toolResult("f", "glob", { fileCount: 0 }),
					toolResult("r1", "read", {}),
					toolResult("r2", "read", {}),
					toolResult("r3", "read", {}),
				],
			}),
		).toBe("Found 3 matches for retryLoop in 1 file; no files matching src/**/*.md; read manager.ts and b.ts");
		expect(
			localStepSummary({
				message: assistant(
					["a", "b", "c", "d", "e"].map(name => ({
						type: "toolCall" as const,
						id: name,
						name: "read",
						arguments: { path: `${name}.ts` },
					})),
				),
				toolResults: ["a", "b", "c", "d", "e"].map(name => toolResult(name, "read", {})),
			}),
		).toBe("Read a.ts, b.ts, c.ts and 2 more");
	});

	it("leaves failed, mixed, remote, or count-less steps to the model", () => {
		const grep = { type: "toolCall" as const, id: "g", name: "grep", arguments: { pattern: "x" } };
		const caption = (calls: AssistantMessage["content"], results: ToolResultMessage[]) =>
			localStepSummary({ message: assistant(calls), toolResults: results });
		expect(caption([grep], [toolResult("g", "grep", { matchCount: 1 }, true)])).toBe(undefined);
		expect(caption([grep], [toolResult("g", "grep", { matchCount: 0, error: "bad regex" })])).toBe(undefined);
		expect(caption([grep], [toolResult("g", "grep", {})])).toBe(undefined);
		expect(caption([grep], [])).toBe(undefined);
		expect(
			caption(
				[grep, { type: "toolCall", id: "b", name: "bash", arguments: { command: "ls" } }],
				[toolResult("g", "grep", { matchCount: 1 }), toolResult("b", "bash", {})],
			),
		).toBe(undefined);
		expect(
			caption(
				[{ type: "toolCall", id: "r", name: "read", arguments: { path: "https://example.com/a.md" } }],
				[toolResult("r", "read", {})],
			),
		).toBe(undefined);
		expect(caption([{ type: "text", text: "done" }], [])).toBe(undefined);
	});
});

describe("buildStepDigest", () => {
	it("skips steps without tool calls: their reply already says what happened", () => {
		expect(buildStepDigest({ message: assistant([{ type: "text", text: "All done." }]), toolResults: [] })).toBe(
			undefined,
		);
	});

	it("pairs each call with its result, flags failures, and stays bounded for huge output", () => {
		const digest = buildStepDigest({
			request: "fix the build",
			message: assistant([
				{ type: "toolCall", id: "a", name: "bash", arguments: { command: "bun check" } },
				{ type: "toolCall", id: "b", name: "read", arguments: { path: "big.log" } },
				{ type: "toolCall", id: "c", name: "bash", arguments: { command: "sleep 1" } },
			]),
			toolResults: [result("b", "x".repeat(100_000)), result("a", "error TS2339", true)],
		});
		expect(digest).toContain("Request: fix the build");
		expect(digest).toContain("Result 1 (error): error TS2339");
		expect(digest).toContain("Result 3: (none)");
		expect(digest?.length).toBeLessThanOrEqual(6000);
	});

	it("reads only the head of huge results, arguments, and replies, and no calls past a full digest", () => {
		const reads = { blocks: 0, members: 0, items: 0 };
		// Instrumented sources: every block, member, and item read is counted.
		const blocks = Array.from({ length: 10_000 }, () => ({
			type: "text" as const,
			get text() {
				reads.blocks += 1;
				return "line ".repeat(200);
			},
		}));
		const args: Record<string, unknown> = {};
		for (let i = 0; i < 10_000; i++) {
			Object.defineProperty(args, `key${i}`, {
				enumerable: true,
				get() {
					reads.members += 1;
					return "value ".repeat(50);
				},
			});
		}
		const items = new Proxy(
			Array.from({ length: 10_000 }, (_, i) => i),
			{
				get(target, key, receiver) {
					if (typeof key === "string" && /^\d+$/.test(key)) reads.items += 1;
					return Reflect.get(target, key, receiver);
				},
			},
		);
		const huge = "x".repeat(8 * 1024 * 1024);
		const calls = Array.from({ length: 1_000 }, (_, i) => ({
			type: "toolCall" as const,
			id: `late${i}`,
			name: "bash",
			get arguments(): Record<string, unknown> {
				throw new Error(`call ${i} past the digest cap was read`);
			},
		}));
		const digest = buildStepDigest({
			// The 400-character cut lands between the halves of the emoji: neither half may survive alone.
			request: `${"y".repeat(398)}\ud83d\ude00${huge}`,
			message: assistant([
				{ type: "thinking", thinking: huge },
				{ type: "text", text: huge },
				{ type: "toolCall", id: "a", name: "read", arguments: { path: huge } },
				{ type: "toolCall", id: "b", name: "bash", arguments: args },
				{ type: "toolCall", id: "c", name: "edit", arguments: { nested: { tab: "a\tb\nc" }, items } },
				{ type: "toolCall", id: "d", name: "bash", arguments: { command: "x" } },
				{ type: "toolCall", id: "e", name: "bash", arguments: { command: "x" } },
				{ type: "toolCall", id: "f", name: "read", arguments: { path: huge } },
				...calls,
			] as AssistantMessage["content"]),
			toolResults: [
				result("a", huge),
				{ ...result("b", ""), content: blocks },
				result("c", `${"\n".repeat(5_000_000)}tail`),
				result("f", huge),
			],
		});
		if (!digest) throw new Error("expected a digest");
		expect(digest.length).toBeLessThanOrEqual(6000);
		expect(digest).toContain(`Request: ${"y".repeat(398)}…\n`);
		expect(digest).toMatch(/Thinking: x{1999}…\nSaid: x{599}…\n/);
		expect(digest).toContain(`Call 1: read {"path":"${"x".repeat(20)}`);
		expect(digest).toMatch(/Result 1: x{599}…\n/);
		expect(digest).toContain('Call 2: bash {"key0":"value value');
		expect(digest).toMatch(/Result 2: line line .*…\n/);
		expect(digest).toContain('Call 3: edit {"nested":{"tab":"a\\tb\\nc"},"items":[0,1,2,');
		expect(digest).toContain("Result 3: …\n");
		expect(digest).toContain("Result 5: (none)");
		expect(digest).toContain("Call 6: read");
		expect(digest).not.toContain("Call 7:");
		expect(reads.blocks).toBeLessThanOrEqual(3);
		expect(reads.members).toBeLessThanOrEqual(5);
		expect(reads.items).toBeLessThanOrEqual(600);
		expect(digest).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/);
	});

	it("bounds members that serialize to nothing and the earlier-step list", () => {
		let reads = 0;
		const silent: Record<string, unknown> = {};
		for (let i = 0; i < 100_000; i++) {
			Object.defineProperty(silent, `skip${i}`, {
				enumerable: true,
				get() {
					reads += 1;
					return undefined;
				},
			});
		}
		const recent = Array.from({ length: 10_000 }, (_, i) => `step ${i} ${"z".repeat(500)}`);
		const digest = buildStepDigest(
			{
				message: assistant([
					{ type: "toolCall", id: "a", name: "bash", arguments: silent },
				] as AssistantMessage["content"]),
				toolResults: [result("a", "ok")],
			},
			recent,
		);
		if (!digest) throw new Error("expected a digest");
		expect(digest.length).toBeLessThanOrEqual(6000);
		expect(reads).toBeLessThanOrEqual(1201);
		expect(digest).toContain("Call 1: bash {…");
		expect(digest).toMatch(/Earlier steps: step 9998 z+…; step 9999 z+…\n/);
		expect(digest).not.toContain("step 9997");
	});

	it("masks a secret before any field is cut, so one that straddles a cap is never sent in part", () => {
		const step = {
			request: `${"x".repeat(370)}${SECRET}`,
			message: assistant([
				{ type: "thinking", thinking: `${"x".repeat(1970)}${SECRET}` },
				{ type: "text", text: `${"x".repeat(570)}${SECRET}` },
				{ type: "toolCall", id: "a", name: "bash", arguments: { command: `${"x".repeat(250)}${SECRET}` } },
			] as AssistantMessage["content"]),
			toolResults: [result("a", `${"x".repeat(570)}${SECRET}`)],
		};
		const earlier = [`${"x".repeat(100)}${SECRET}`];
		// Without the mask every field's cut leaves a stretch of the secret behind.
		expect(leaksSecret(buildStepDigest(step, earlier) ?? "", SECRET)).toBe(true);

		const digest = buildStepDigest(step, earlier, secretMask());
		if (!digest) throw new Error("expected a digest");
		expect(digest).toContain("Request: xxx");
		expect(leaksSecret(digest, SECRET)).toBe(false);
	});

	it("masks a secret at the edge of the window read from a long, mostly blank field", () => {
		const mask = secretMask();
		const stubs: string[] = [];
		// Every position of the window's end against the secret, plus words before it.
		for (let pad = 2300; pad <= 2450; pad++) {
			for (const lead of ["", "x".repeat(380)]) {
				const digest = buildStepDigest(
					{
						message: assistant([{ type: "toolCall", id: "a", name: "bash", arguments: {} }]),
						toolResults: [result("a", `${" ".repeat(pad - lead.length)}${lead}${SECRET}`)],
					},
					[],
					mask,
				);
				if (leaksSecret(digest ?? "", SECRET)) stubs.push(`${pad}/${lead.length}`);
			}
		}
		expect(stubs).toEqual([]);
	});
});

describe("normalizeStepSummary", () => {
	it("reduces a chatty reply to one plain caption line", () => {
		expect(normalizeStepSummary('\n- **Summary:** "Fixed the `add` operator in calc.py."\nMore detail')).toBe(
			"Fixed the add operator in calc.py",
		);
		expect(normalizeStepSummary("Raised max_tokens in the `_retry` helper.")).toBe(
			"Raised max_tokens in the _retry helper",
		);
		expect(normalizeStepSummary("  \n ** \n")).toBe(undefined);
		expect(normalizeStepSummary("word ".repeat(60))?.length).toBe(120);
		expect(normalizeStepSummary(`Rewrote ${os.homedir()}/project/src/parser.ts`)).toBe(
			"Rewrote ~/project/src/parser.ts",
		);
	});

	it("cuts at the cap without splitting a surrogate pair", () => {
		// The 119-character head ends between the halves of the emoji: neither half may survive alone.
		expect(normalizeStepSummary(`${"a".repeat(118)}\ud83d\ude00 and more`)).toBe(`${"a".repeat(118)}…`);
	});
});

describe("stepSummariesFromEntries", () => {
	it("restores captions by message timestamp, ignoring malformed or foreign entries", () => {
		const summaries = stepSummariesFromEntries([
			{
				type: "custom",
				customType: STEP_SUMMARY_CUSTOM_TYPE,
				data: { messageTimestamp: 10, summary: "Ran the tests" },
			},
			{
				type: "custom",
				customType: STEP_SUMMARY_CUSTOM_TYPE,
				data: { messageTimestamp: "11", summary: "bad stamp" },
			},
			{ type: "custom", customType: STEP_SUMMARY_CUSTOM_TYPE, data: { messageTimestamp: 12, summary: "" } },
			{ type: "custom", customType: STEP_SUMMARY_CUSTOM_TYPE, data: null },
			{ type: "custom", customType: "other", data: { messageTimestamp: 13, summary: "not ours" } },
			{ type: "message", data: { messageTimestamp: 14, summary: "not custom" } },
		]);
		expect([...summaries]).toEqual([[10, "Ran the tests"]]);
	});
});

describe("stepRequestFromMessages", () => {
	const step = { ...assistant([]), timestamp: 100 };
	const user = (content: string, attribution?: "agent"): AgentMessage => ({
		role: "user",
		content,
		timestamp: 1,
		...(attribution ? { attribution } : {}),
	});
	const finalReply = { ...assistant([{ type: "text", text: "Done" }]), stopReason: "stop" as const, timestamp: 50 };

	it("is the latest operator prompt, ignoring agent-attributed and blank ones", () => {
		const messages = [
			user("Fix the flaky parser test"),
			user("Advisor: look at the lexer instead", "agent"),
			user("   "),
			{ ...assistant([]), timestamp: 60 },
			result("a", "ok"),
			step,
		];
		expect(stepRequestFromMessages(messages, step)).toBe("Fix the flaky parser test");
		expect(stepRequestFromMessages([user("First"), finalReply, user("Second"), step], step)).toBe("Second");
	});

	it("is undefined once a synthetic prompt or an earlier run's reply sits between the prompt and the step", () => {
		const synthetic = {
			role: "developer",
			content: "Execute the approved plan",
			synthetic: true,
			timestamp: 2,
		} as AgentMessage;
		expect(stepRequestFromMessages([user("Plan it"), synthetic, step], step)).toBeUndefined();
		// An earlier run's reply ends the scan: its prompt is not this run's request.
		expect(stepRequestFromMessages([user("Fix the parser"), finalReply, step], step)).toBeUndefined();
		expect(stepRequestFromMessages([step], step)).toBeUndefined();
	});

	it("takes a collab peer's prompt as the request but not a /skill prompt's body", () => {
		const prompt = (customType: string, content: string): AgentMessage => ({
			role: "custom",
			customType,
			content,
			display: true,
			attribution: "user",
			timestamp: 3,
		});
		const peer = prompt(COLLAB_PROMPT_MESSAGE_TYPE, "Peer asks for a retry");
		const skill = prompt(SKILL_PROMPT_MESSAGE_TYPE, "Skill body text");
		expect(stepRequestFromMessages([user("Earlier"), peer, step], step)).toBe("Peer asks for a retry");
		expect(stepRequestFromMessages([user("Earlier"), skill, step], step)).toBeUndefined();
	});
});

describe("step summaries setting", () => {
	beforeEach(async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true });
	});
	afterEach(() => resetSettingsForTest());

	it("is offered only while token usage is shown", () => {
		const stepSummaries = getSettingsForTab(createSettingsHost().entries, "appearance").find(
			def => def.path === "display.stepSummaries",
		);
		if (!stepSummaries?.condition) throw new Error("display.stepSummaries should be gated on token usage");

		expect(stepSummaries.condition()).toBe(false);

		cfgDisplayShowTokenUsage.set(Settings.instance, true);
		expect(stepSummaries.condition()).toBe(true);

		cfgDisplayShowTokenUsage.set(Settings.instance, false);
		expect(stepSummaries.condition()).toBe(false);
	});
});

describe("StepSummarizer requests", () => {
	afterEach(() => vi.restoreAllMocks());

	const model = { provider: "deepseek", id: "deepseek-flash", api: "openai-completions" } as Model;
	const registry = {
		getAvailable: () => [model],
		getAvailableForProviders: (providers: ReadonlySet<string>) => [model].filter(m => providers.has(m.provider)),
		getApiKey: async () => "key",
		resolver: () => "key",
	} as unknown as ModelRegistry;
	const stop = (text: string) =>
		({
			role: "assistant",
			content: [{ type: "text", text }],
			stopReason: "stop",
			usage: { cost: { total: 0 } },
		}) as never;
	const step = {
		message: assistant([{ type: "toolCall", id: "a", name: "bash", arguments: { command: "bun check" } }]),
		toolResults: [result("a", "ok")],
	};
	const failure = (errorStatus: number, errorMessage: string) =>
		({ role: "assistant", content: [], stopReason: "error", errorStatus, errorMessage }) as never;

	function summarizer(onUnavailable: (message: string) => boolean): StepSummarizer {
		return new StepSummarizer({
			settings: Settings.isolated({ modelRoles: { tiny: "deepseek/deepseek-flash" } }),
			registry,
			sessionId: "s",
			onUnavailable,
		});
	}

	it("reports a billing rejection once, naming the model and the provider's reason, and pauses requests", async () => {
		const complete = vi
			.spyOn(ai, "completeSimple")
			.mockResolvedValue(failure(402, "402 Insufficient Balance (type=insufficient_balance_error)"));
		const onUnavailable = vi.fn((_message: string) => true);
		const service = summarizer(onUnavailable);

		try {
			expect(await service.summarize(step)).toBeUndefined();
			// The next step lands inside the pause: nothing is sent to an account that just refused.
			expect(await service.summarize(step)).toBeUndefined();
			expect(complete).toHaveBeenCalledTimes(1);

			setSystemTime(new Date(Date.now() + 61_000));
			expect(await service.summarize(step)).toBeUndefined();
			expect(complete).toHaveBeenCalledTimes(2);
		} finally {
			setSystemTime();
		}

		expect(onUnavailable).toHaveBeenCalledTimes(1);
		expect(onUnavailable.mock.calls[0]?.[0]).toContain("deepseek/deepseek-flash");
		expect(onUnavailable.mock.calls[0]?.[0]).toContain("402 Insufficient Balance");
	});

	it("offers a rejection again until it was shown, then stops", async () => {
		vi.spyOn(ai, "completeSimple").mockResolvedValue(failure(402, "402 Insufficient Balance"));
		// The first two failures land while the owner is out of view; the third is shown.
		const shown = [false, false, true];
		const onUnavailable = vi.fn((_message: string) => shown.shift() ?? true);
		const service = summarizer(onUnavailable);

		try {
			for (let attempt = 0; attempt < 5; attempt++) {
				// Each step comes after the pause the previous rejection started.
				setSystemTime(new Date(Date.now() + 61_000));
				await service.summarize(step);
			}
		} finally {
			setSystemTime();
		}

		expect(onUnavailable).toHaveBeenCalledTimes(3);
	});

	it("stays quiet for transient failures", async () => {
		vi.spyOn(ai, "completeSimple").mockResolvedValue(failure(500, "500 Internal Server Error"));
		const onUnavailable = vi.fn((_message: string) => true);

		expect(await summarizer(onUnavailable).summarize(step)).toBeUndefined();

		expect(onUnavailable).not.toHaveBeenCalled();
	});

	describe("with a local tiny model as the role's primary", () => {
		const local = { provider: "local", id: "lfm2.5-230m", api: "local-inference" } as Model;
		const pro = { provider: "deepseek", id: "deepseek-pro", api: "openai-completions" } as Model;
		const catalog = {
			getAvailable: () => [local, model, pro],
			getAvailableForProviders: () => [local, model, pro],
			getApiKey: async () => "key",
			resolver: () => "key",
		} as unknown as ModelRegistry;
		const withFallback = (primary: string, fallback: string) =>
			new StepSummarizer({
				settings: Settings.isolated({
					modelRoles: { tiny: primary },
					"retry.fallbackChains": { tiny: [fallback] },
				}),
				registry: catalog,
				sessionId: "s",
			});
		const asked = (complete: { mock: { calls: unknown[][] } }) =>
			complete.mock.calls.map(([used]) => (used as Model).id);

		it("never sends the digest to an online fallback when the local worker fails", async () => {
			const complete = vi.spyOn(ai, "completeSimple").mockResolvedValue(failure(500, "local worker crashed"));

			expect(await withFallback("local/lfm2.5-230m", "deepseek/deepseek-flash").summarize(step)).toBeUndefined();

			expect(asked(complete)).toEqual(["lfm2.5-230m"]);
		});

		it("still walks an online primary's fallback chain", async () => {
			const complete = vi.spyOn(ai, "completeSimple").mockResolvedValue(failure(500, "overloaded"));

			expect(await withFallback("deepseek/deepseek-flash", "deepseek/deepseek-pro").summarize(step)).toBeUndefined();

			expect(asked(complete)).toEqual(["deepseek-flash", "deepseek-pro"]);
		});
	});

	describe("when requests are already in flight", () => {
		/** Let the event-loop turn pass, so every request that can start without a timer has. */
		async function nextTurn(): Promise<void> {
			const { promise, resolve } = Promise.withResolvers<void>();
			setImmediate(resolve);
			await promise;
		}
		const stepAt = (timestamp: number) => ({ ...step, message: { ...step.message, timestamp } });

		it("sends at most two, leaves the next step uncaptioned instead of queueing it, and sends again once one lands", async () => {
			const replies: PromiseWithResolvers<never>[] = [];
			const complete = vi.spyOn(ai, "completeSimple").mockImplementation(() => {
				const reply = Promise.withResolvers<never>();
				replies.push(reply);
				return reply.promise;
			});
			const service = summarizer(() => true);

			const first = service.summarize(stepAt(1));
			const second = service.summarize(stepAt(2));
			const third = service.summarize(stepAt(3));
			await nextTurn();

			expect(complete).toHaveBeenCalledTimes(2);
			expect(await third).toBeUndefined();

			replies[0]!.resolve(stop("Ran the checks"));
			expect(await first).toBe("Ran the checks");
			const fourth = service.summarize(stepAt(4));
			await nextTurn();
			expect(complete).toHaveBeenCalledTimes(3);

			replies[1]!.resolve(stop("Fixed the parser"));
			replies[2]!.resolve(stop("Reran the checks"));
			expect(await second).toBe("Fixed the parser");
			expect(await fourth).toBe("Reran the checks");
		});

		it("still captions a read-only step locally", async () => {
			const replies: PromiseWithResolvers<never>[] = [];
			vi.spyOn(ai, "completeSimple").mockImplementation(() => {
				const reply = Promise.withResolvers<never>();
				replies.push(reply);
				return reply.promise;
			});
			const service = summarizer(() => true);
			const pending = [service.summarize(stepAt(1)), service.summarize(stepAt(2))];
			await nextTurn();
			const read = {
				message: assistant([{ type: "toolCall", id: "r", name: "read", arguments: { path: "src/a.ts" } }]),
				toolResults: [result("r", "ok")],
			};

			expect(await service.summarize(read)).toBe("Read a.ts");

			for (const reply of replies) reply.resolve(stop("Ran the checks"));
			await Promise.all(pending);
		});
	});

	it("keeps offline mode's captions on the session's provider", async () => {
		const reply = {
			role: "assistant",
			content: [{ type: "text", text: "Ran the build checks" }],
			stopReason: "stop",
		};
		const complete = vi.spyOn(ai, "completeSimple").mockResolvedValue(reply as never);
		const offline = (sessionProvider: string | undefined) =>
			new StepSummarizer({
				settings: Settings.isolated({
					modelRoles: { tiny: "deepseek/deepseek-flash" },
					"models.offline": true,
				}),
				registry,
				sessionId: "s",
				getSessionProvider: () => sessionProvider,
			});

		expect(await offline("anthropic").summarize(step)).toBeUndefined();
		expect(await offline(undefined).summarize(step)).toBeUndefined();
		expect(complete).not.toHaveBeenCalled();

		expect(await offline("deepseek").summarize(step)).toBe("Ran the build checks");
		expect(complete).toHaveBeenCalledTimes(1);
	});

	it("sends nothing once the session's cost cap is reached", async () => {
		const complete = vi.spyOn(ai, "completeSimple");
		const settings = Settings.isolated({ modelRoles: { tiny: "deepseek/deepseek-flash" }, "session.maxCost": 0.01 });
		const onUnavailable = vi.fn();
		const gate = new CostGate(settings, 1, () => {});
		const service = new StepSummarizer({
			settings,
			registry,
			sessionId: "s",
			costGate: () => gate,
			onUnavailable,
		});

		expect(await service.summarize(step)).toBeUndefined();

		expect(complete).not.toHaveBeenCalled();
		expect(onUnavailable).not.toHaveBeenCalled();
	});

	it("charges each reply to the cost gate and hands it over for the usage journal", async () => {
		const reply = {
			role: "assistant",
			content: [{ type: "text", text: "Ran the build checks; all passed" }],
			stopReason: "stop",
			usage: { cost: { total: 0.002 } },
		} as never;
		vi.spyOn(ai, "completeSimple").mockResolvedValue(reply);
		const settings = Settings.isolated({ modelRoles: { tiny: "deepseek/deepseek-flash" } });
		const gate = new CostGate(settings, 0, () => {});
		const onUsage = vi.fn();
		const service = new StepSummarizer({ settings, registry, sessionId: "s", costGate: () => gate });

		expect(await service.summarize(step, onUsage)).toBe("Ran the build checks; all passed");

		expect(gate.spent).toBe(0.002);
		expect(onUsage).toHaveBeenCalledWith(reply);
	});

	it("uses the session's credentials and stream preparation, routing under its own id", async () => {
		const complete = vi.spyOn(ai, "completeSimple").mockResolvedValue({
			role: "assistant",
			content: [{ type: "text", text: "Ran the build checks" }],
			stopReason: "stop",
			usage: { cost: { total: 0 } },
		} as never);
		const getApiKey = vi.spyOn(registry, "getApiKey");
		const resolver = vi.spyOn(registry, "resolver");
		const service = new StepSummarizer({
			settings: Settings.isolated({ modelRoles: { tiny: "deepseek/deepseek-flash" } }),
			registry,
			sessionId: "s",
			prepareStreamOptions: options => ({ ...options, maxInFlightRequests: { deepseek: 1 } }),
		});

		expect(await service.summarize(step)).toBe("Ran the build checks");

		// The session's sticky or pinned account, not one hashed from a derived id.
		expect(getApiKey.mock.calls[0]?.[1]).toBe("s");
		expect(resolver.mock.calls[0]?.[1]).toBe("s");
		const options = complete.mock.calls[0]?.[2];
		expect(options?.maxInFlightRequests).toEqual({ deepseek: 1 });
		expect(options?.sessionId).toBe("s-step-summary");
	});

	it("tries the role's fallback chain when its primary model errors", async () => {
		const backup = { provider: "deepseek", id: "deepseek-backup", api: "openai-completions" } as Model;
		const chained = { ...registry, getAvailable: () => [model, backup] } as unknown as ModelRegistry;
		const complete = vi
			.spyOn(ai, "completeSimple")
			.mockImplementation(async used =>
				used.id === "deepseek-flash" ? failure(500, "500 Internal Server Error") : stop("Ran the build checks"),
			);
		const onUnavailable = vi.fn();
		const service = new StepSummarizer({
			settings: Settings.isolated({
				modelRoles: { tiny: "deepseek/deepseek-flash" },
				"retry.fallbackChains": { tiny: ["deepseek/deepseek-backup"] },
			}),
			registry: chained,
			sessionId: "s",
			onUnavailable,
		});

		expect(await service.summarize(step)).toBe("Ran the build checks");

		expect(complete.mock.calls.map(call => call[0].id)).toEqual(["deepseek-flash", "deepseek-backup"]);
		expect(onUnavailable).not.toHaveBeenCalled();
	});

	it("journals an on-device model's reply only when it produced a caption", async () => {
		const local = { provider: "local", id: "tiny-local", api: "local-inference" } as Model;
		const complete = vi.spyOn(ai, "completeSimple");
		const onUsage = vi.fn();
		const service = new StepSummarizer({
			settings: Settings.isolated({ modelRoles: { tiny: "local/tiny-local" } }),
			registry: { ...registry, getAvailable: () => [local] } as unknown as ModelRegistry,
			sessionId: "s",
		});

		complete.mockResolvedValueOnce(failure(500, "worker never started"));
		expect(await service.summarize(step, onUsage)).toBeUndefined();
		expect(onUsage).not.toHaveBeenCalled();

		const reply = stop("Ran the build checks");
		complete.mockResolvedValueOnce(reply);
		expect(await service.summarize(step, onUsage)).toBe("Ran the build checks");
		expect(onUsage).toHaveBeenCalledWith(reply);
	});

	it("masks a registered secret in every field of the digest it sends, however a cut falls", async () => {
		const complete = vi.spyOn(ai, "completeSimple").mockResolvedValue(stop("Ran the build checks"));
		const obfuscator = new SecretObfuscator([{ type: "plain", content: SECRET }]);
		const service = new StepSummarizer({
			settings: Settings.isolated({ modelRoles: { tiny: "deepseek/deepseek-flash" } }),
			registry,
			sessionId: "s",
			obfuscator: () => obfuscator,
		});

		await service.summarize({
			request: `${"x".repeat(370)}${SECRET}`,
			message: assistant([
				{ type: "text", text: `${"x".repeat(570)}${SECRET}` },
				{ type: "toolCall", id: "a", name: "bash", arguments: { command: `${"x".repeat(250)}${SECRET}` } },
			]),
			toolResults: [result("a", `${"x".repeat(570)}${SECRET}`)],
		});

		expect(complete).toHaveBeenCalledTimes(1);
		const sent = JSON.stringify(complete.mock.calls[0]?.[1]);
		expect(sent).toContain("Request: ");
		expect(leaksSecret(sent, SECRET)).toBe(false);
	});

	it("keeps a secret out of the earlier-steps list when a caption that named it was cut", async () => {
		const obfuscator = new SecretObfuscator([{ type: "plain", content: SECRET }]);
		const complete = vi
			.spyOn(ai, "completeSimple")
			.mockResolvedValueOnce(stop(`${"y".repeat(100)} ${obfuscator.obfuscate(SECRET)}`))
			.mockResolvedValue(stop("Ran the build checks"));
		const service = new StepSummarizer({
			settings: Settings.isolated({ modelRoles: { tiny: "deepseek/deepseek-flash" } }),
			registry,
			sessionId: "s",
			obfuscator: () => obfuscator,
		});

		// The caption shown on screen restores the secret; the digest of the next step must not carry its stub.
		expect(await service.summarize(step)).toContain(SECRET.slice(0, 8));
		await service.summarize({ ...step, message: { ...step.message, timestamp: 5 } });

		const sent = JSON.stringify(complete.mock.calls[1]?.[1]);
		expect(sent).toContain("Earlier steps: yyyy");
		expect(leaksSecret(sent, SECRET)).toBe(false);
	});

	it("keeps a secret out of the earlier-steps list when a local caption quoted it", async () => {
		const obfuscator = new SecretObfuscator([{ type: "plain", content: SECRET }]);
		const complete = vi.spyOn(ai, "completeSimple").mockResolvedValue(stop("Ran the build checks"));
		const service = new StepSummarizer({
			settings: Settings.isolated({ modelRoles: { tiny: "deepseek/deepseek-flash" } }),
			registry,
			sessionId: "s",
			obfuscator: () => obfuscator,
		});
		const search = {
			message: assistant([
				{ type: "toolCall", id: "g", name: "grep", arguments: { pattern: `${"z".repeat(20)}${SECRET}` } },
			]),
			toolResults: [toolResult("g", "grep", { matchCount: 2, fileCount: 1 })],
		};

		// The caption shown on screen quotes the pattern cut to fit; the next step's digest must not carry its stub.
		expect(await service.summarize(search)).toContain(SECRET.slice(0, 8));
		await service.summarize({ ...step, message: { ...step.message, timestamp: 5 } });

		const sent = JSON.stringify(complete.mock.calls[0]?.[1]);
		expect(sent).toContain("Earlier steps: Found 2 matches for zzzz");
		expect(leaksSecret(sent, SECRET)).toBe(false);
	});

	it("leaves the captions of steps a rewind left behind out of later steps' context", async () => {
		const complete = vi
			.spyOn(ai, "completeSimple")
			.mockResolvedValueOnce(stop("Edited the abandoned parser"))
			.mockResolvedValueOnce(stop("Kept the selected parser"))
			.mockResolvedValue(stop("Ran the build checks"));
		const selected = new Set([1, 3]);
		const service = new StepSummarizer({
			settings: Settings.isolated({ modelRoles: { tiny: "deepseek/deepseek-flash" } }),
			registry,
			sessionId: "s",
			onSelectedBranch: at => selected.has(at),
		});

		await service.summarize(step);
		await service.summarize({ ...step, message: { ...step.message, timestamp: 3 } });
		// A rewind moved the selected branch off the first step.
		selected.delete(1);
		await service.summarize({ ...step, message: { ...step.message, timestamp: 5 } });

		const sent = JSON.stringify(complete.mock.calls[2]?.[1]);
		expect(sent).toContain("Kept the selected parser");
		expect(sent).not.toContain("abandoned");
	});

	it("sends nothing to a provider `providers.maxInFlightRequests` caps, so the agent never waits on a caption", async () => {
		const complete = vi.spyOn(ai, "completeSimple").mockResolvedValue(stop("Ran the build checks"));
		const service = new StepSummarizer({
			settings: Settings.isolated({
				modelRoles: { tiny: "deepseek/deepseek-flash" },
				"providers.maxInFlightRequests": { deepseek: 2 },
			}),
			registry,
			sessionId: "s",
		});

		expect(await service.summarize(step)).toBeUndefined();
		expect(complete).not.toHaveBeenCalled();
	});

	it("resolves without a caption, rather than rejecting, when digest building throws", async () => {
		const complete = vi.spyOn(ai, "completeSimple").mockResolvedValue(stop("Ran the build checks"));
		const service = new StepSummarizer({
			settings: Settings.isolated({ modelRoles: { tiny: "deepseek/deepseek-flash" } }),
			registry,
			sessionId: "s",
			obfuscator: () => {
				throw new Error("obfuscator unavailable");
			},
		});

		expect(await service.summarize(step)).toBeUndefined();
		expect(complete).not.toHaveBeenCalled();
	});
});
