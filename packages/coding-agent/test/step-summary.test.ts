import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as os from "node:os";
import * as ai from "@oh-my-pi/pi-ai";
import type { AssistantMessage, Model, ToolResultMessage } from "@oh-my-pi/pi-ai";
import type { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { getSettingsForTab } from "@oh-my-pi/pi-coding-agent/config/settings-defs";
import { createSettingsHost } from "@oh-my-pi/pi-coding-agent/config/settings-ui";
import { cfgDisplayUsageEnabled, cfgDisplayUsageItems } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { DEFAULT_USAGE_ITEMS } from "@oh-my-pi/pi-coding-agent/modes/view-model/overlays/usage-row";
import { SecretObfuscator } from "@oh-my-pi/pi-coding-agent/secrets/obfuscator";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { journalCompletion } from "@oh-my-pi/pi-coding-agent/session/model-usage-journal";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	buildStepDigest,
	normalizeStepSummary,
	requestStepSummary,
	STEP_SUMMARY_PURPOSE,
	stepSummariesFromUsage,
} from "@oh-my-pi/pi-coding-agent/step-summary/step-summarizer";

let clock = 1_000;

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
		timestamp: ++clock,
	};
}

/** A step that runs one `bash` call. */
function bashStep(id: string, command: string): AssistantMessage {
	return assistant([{ type: "toolCall", id, name: "bash", arguments: { command } }]);
}

function result(toolCallId: string, text: string, isError = false): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId,
		toolName: "bash",
		content: [{ type: "text", text }],
		isError,
		timestamp: ++clock,
	};
}

/** What the `tiny` model replied: its text, and how the attempt ended. */
function reply(text: string, stopReason: AssistantMessage["stopReason"] = "stop"): AssistantMessage {
	return {
		...assistant(text ? [{ type: "text", text }] : []),
		api: "openai-completions",
		provider: "deepseek",
		model: "deepseek-flash",
		stopReason,
		...(stopReason === "error" ? { errorMessage: "402 Insufficient Balance" } : {}),
	};
}

/** A registered session secret: distinctive text, no real credential shape. */
const SECRET = "stepdigestfixture".repeat(2);

/** Whether `text` holds any 8-character stretch of `secret`. */
function leaksSecret(text: string, secret: string): boolean {
	for (let i = 0; i + 8 <= secret.length; i++) if (text.includes(secret.slice(i, i + 8))) return true;
	return false;
}

const obfuscator = () => new SecretObfuscator([{ type: "plain", content: SECRET }]);

/** The most a digest may hold: the total cap the model request allows (6 to 8 KB). */
const DIGEST_CAP = 8_000;

describe("buildStepDigest", () => {
	it("renders the step's text, calls, and results, without its thinking", () => {
		const step = assistant([
			{ type: "thinking", thinking: "weighing the options privately" },
			{ type: "text", text: "Running the suite" },
			{ type: "toolCall", id: "a", name: "bash", arguments: { command: "bun test --bail" } },
		]);

		const digest = buildStepDigest(step, [result("a", "3 pass, 1 fail", true)], undefined);

		expect(digest).toContain("Running the suite");
		expect(digest).toContain("bun test --bail");
		expect(digest).toContain("3 pass, 1 fail");
		expect(digest).not.toContain("weighing the options privately");
	});

	it("never lets a secret in tool output, assistant text, or call arguments reach the request", async () => {
		const step = assistant([
			{ type: "text", text: `Checking the token ${SECRET}` },
			{ type: "toolCall", id: "a", name: "bash", arguments: { command: `curl -H "X-Key: ${SECRET}" example.test` } },
		]);
		const complete = vi.spyOn(ai, "completeSimple").mockResolvedValue(reply("Called the API"));
		try {
			const digest = buildStepDigest(step, [result("a", `token=${SECRET}`)], obfuscator());
			await requestStepSummary(owner(), digest, undefined);

			expect(digest).toContain("curl");
			const [, context] = complete.mock.calls[0]!;
			expect(leaksSecret(JSON.stringify(context), SECRET)).toBe(false);
		} finally {
			complete.mockRestore();
		}
	});

	it("cuts the digest after masking, so a secret at the cut never leaks", () => {
		// Secrets at varying offsets, far past any sensible cap: wherever the cut falls, it falls near one.
		const text = Array.from({ length: 600 }, (_, i) => `${"x".repeat(i % 13)}${SECRET}`).join("\n");

		const digest = buildStepDigest(assistant([{ type: "text", text }]), [], obfuscator());

		expect(digest.length).toBeGreaterThan(1_000);
		expect(digest.length).toBeLessThanOrEqual(DIGEST_CAP);
		expect(leaksSecret(digest, SECRET)).toBe(false);
	});

	it("keeps a huge tool result to one bounded digest", () => {
		const digest = buildStepDigest(
			bashStep("a", "cat big.log"),
			[result("a", "line of output\n".repeat(5_000))],
			undefined,
		);

		expect(digest.length).toBeGreaterThan(1_000);
		expect(digest.length).toBeLessThanOrEqual(DIGEST_CAP);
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
		// Only paired marks are markdown: a glob or product keeps its stars.
		expect(normalizeStepSummary("Matched **/*.ts and *.tsx under src")).toBe("Matched **/*.ts and *.tsx under src");
		expect(normalizeStepSummary("Fixed **calc.py**: 2*3 now returns *6*.")).toBe("Fixed calc.py: 2*3 now returns 6");
		expect(normalizeStepSummary("Fixed `*.ts` glob and `**/*` pattern")).toBe("Fixed *.ts glob and **/* pattern");
		expect(normalizeStepSummary("Listed **/* and *.ts,*.tsx")).toBe("Listed **/* and *.ts,*.tsx");
		expect(normalizeStepSummary("Edited **.env** and **.gitignore**")).toBe("Edited .env and .gitignore");
		expect(normalizeStepSummary('"**Ran** the tests (***3 failed***)."')).toBe("Ran the tests (3 failed)");
		// An ellipsis is not a final period.
		expect(normalizeStepSummary('"Build still running..."')).toBe("Build still running...");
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

		cfgDisplayUsageItems.set(Settings.instance, [...DEFAULT_USAGE_ITEMS, "request.input"]);
		expect(stepSummaries.condition()).toBe(true);

		cfgDisplayUsageItems.set(Settings.instance, [...DEFAULT_USAGE_ITEMS]);
		expect(stepSummaries.condition()).toBe(false);
	});

	it("offers the usage items only while usage lines are on", () => {
		const items = getSettingsForTab(createSettingsHost().entries, "appearance").find(
			def => def.path === "display.usage.items",
		);
		if (!items?.condition) throw new Error("display.usage.items should be gated on display.usage.enabled");

		expect(items.condition()).toBe(true);
		cfgDisplayUsageEnabled.set(Settings.instance, false);
		expect(items.condition()).toBe(false);
	});
});

const model = { provider: "deepseek", id: "deepseek-flash", api: "openai-completions" } as Model;
const registry = {
	getAvailable: () => [model],
	getAvailableForProviders: (providers: ReadonlySet<string>) => [model].filter(m => providers.has(m.provider)),
	getApiKey: async () => "key",
	resolver: () => "key",
} as unknown as ModelRegistry;

/** The slice of a session a caption request reads, with the `tiny` role served by a stub model. */
function owner(): AgentSession {
	return {
		settings: Settings.isolated({ modelRoles: { tiny: "deepseek/deepseek-flash" } }),
		sessionId: "s",
		modelRegistry: registry,
		agent: {},
		model: undefined,
		costGate: undefined,
		prepareSimpleStreamOptions: (options: unknown) => options,
	} as unknown as AgentSession;
}

/** A session that ran two steps; `journal` captions the step that just ran, on the branch the session is on now. */
function sessionManagerWithStep() {
	const sessionManager = SessionManager.inMemory(process.cwd());
	const prompt = sessionManager.appendMessage({ role: "user", content: "run the checks", timestamp: ++clock });
	const runStep = (id: string) => {
		const step = bashStep(id, "bun check");
		sessionManager.appendMessage(step);
		sessionManager.appendMessage(result(id, "ok"));
		return step;
	};
	const journal = () => {
		const journal = journalCompletion(sessionManager, { purpose: STEP_SUMMARY_PURPOSE, role: "tiny" });
		if (!journal) throw new Error("an in-memory session should journal usage");
		return journal;
	};
	return { sessionManager, prompt, runStep, journal };
}

const captions = (sessionManager: SessionManager, deobfuscate = (text: string) => text) =>
	stepSummariesFromUsage(sessionManager.getBranch(), sessionManager.getEntries(), deobfuscate);

describe("requestStepSummary", () => {
	afterEach(() => vi.restoreAllMocks());

	it("answers with the reply as the model wrote it, secret placeholders included", async () => {
		const placeholder = obfuscator().obfuscate(SECRET);
		vi.spyOn(ai, "completeSimple").mockResolvedValue(reply(`Rotated ${placeholder}`));

		expect(await requestStepSummary(owner(), "digest", undefined)).toBe(`Rotated ${placeholder}`);
	});

	it("saves the reply on a usage entry and never the digest", async () => {
		vi.spyOn(ai, "completeSimple").mockResolvedValue(reply("Ran the build checks"));
		const { sessionManager, runStep, journal } = sessionManagerWithStep();
		const step = runStep("a");
		const digest = "unmistakable digest text, short enough that a journal would keep it";

		await requestStepSummary(owner(), digest, journal());

		const usage = sessionManager.getEntries().filter(entry => entry.type === "model_usage");
		expect(usage).toHaveLength(1);
		expect(usage[0]).toMatchObject({ purpose: STEP_SUMMARY_PURPOSE, role: "tiny", stopReason: "stop" });
		expect(usage[0]!.type === "model_usage" && usage[0]!.completion).toEqual({ reply: "Ran the build checks" });
		expect(JSON.stringify(usage)).not.toContain("unmistakable digest text");
		expect(captions(sessionManager).get(step.timestamp)).toBe("Ran the build checks");
	});

	it("journals a failed request, which then never shows as a caption", async () => {
		vi.spyOn(ai, "completeSimple").mockResolvedValue(reply("", "error"));
		const { sessionManager, runStep, journal } = sessionManagerWithStep();
		runStep("a");

		await expect(requestStepSummary(owner(), "digest", journal())).rejects.toThrow("402 Insufficient Balance");

		const usage = sessionManager.getEntries().filter(entry => entry.type === "model_usage");
		expect(usage.map(entry => entry.type === "model_usage" && entry.stopReason)).toEqual(["error"]);
		expect(captions(sessionManager).size).toBe(0);
	});

	it("attaches a reply that lands after the session moved on to its own step", async () => {
		const pending = Promise.withResolvers<AssistantMessage>();
		vi.spyOn(ai, "completeSimple").mockReturnValue(pending.promise as never);
		const { sessionManager, runStep, journal } = sessionManagerWithStep();
		const first = runStep("a");
		const request = requestStepSummary(owner(), "digest", journal());

		// The next prompt and its step arrive while the caption request is still out.
		sessionManager.appendMessage({ role: "user", content: "now lint", timestamp: ++clock });
		const second = runStep("b");
		pending.resolve(reply("Ran the build checks"));
		await request;

		const summaries = captions(sessionManager);
		expect(summaries.get(first.timestamp)).toBe("Ran the build checks");
		expect(summaries.has(second.timestamp)).toBe(false);
	});
});

describe("stepSummariesFromUsage", () => {
	it("hides a rewound step's caption and brings it back when its branch is selected again", () => {
		const { sessionManager, prompt, runStep, journal } = sessionManagerWithStep();
		const first = runStep("a");
		journal()(reply("Ran the build checks"));
		const firstBranchLeaf = sessionManager.getLeafId()!;

		// Rewind to the prompt and run it again: the earlier step is off the selected branch.
		sessionManager.branch(prompt);
		const rerun = runStep("b");
		journal()(reply("Ran the build checks again"));
		expect(captions(sessionManager)).toEqual(new Map([[rerun.timestamp, "Ran the build checks again"]]));

		sessionManager.branch(firstBranchLeaf);
		expect(captions(sessionManager)).toEqual(new Map([[first.timestamp, "Ran the build checks"]]));
	});

	it("shows only a caption's own step: failed or aborted attempts, empty replies, and other purposes make none", () => {
		const { sessionManager, runStep, journal } = sessionManagerWithStep();
		const failedOnly = runStep("a");
		journal()(reply("", "error"));
		journal()(reply("Ran something", "aborted"));
		journal()(reply(""));
		journalCompletion(sessionManager, { purpose: "recap", role: "tiny" })?.(reply("A recap, not a caption"));
		const captioned = runStep("b");
		journal()(reply("Ran the build checks"));
		journal()(reply("", "error"));

		const summaries = captions(sessionManager);
		expect(summaries.has(failedOnly.timestamp)).toBe(false);
		expect(summaries.get(captioned.timestamp)).toBe("Ran the build checks");
	});

	it("unmasks a placeholder for display while the saved reply keeps it", () => {
		const masking = obfuscator();
		const placeholder = masking.obfuscate(SECRET);
		const { sessionManager, runStep, journal } = sessionManagerWithStep();
		const step = runStep("a");
		journal()(reply(`Rotated ${placeholder}`));

		const [saved] = sessionManager.getEntries().filter(entry => entry.type === "model_usage");
		const savedReply = saved?.type === "model_usage" ? saved.completion?.reply : undefined;
		expect(savedReply).toBe(`Rotated ${placeholder}`);
		expect(savedReply).not.toContain(SECRET);
		expect(captions(sessionManager, text => masking.deobfuscate(text)).get(step.timestamp)).toBe(`Rotated ${SECRET}`);
	});
});
