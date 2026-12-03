import { beforeEach, describe, expect, test } from "bun:test";
import { stringifyJsonIteratively } from "@oh-my-pi/pi-utils";
import { anonymizeSessionTranscripts, SessionAnonymizer } from "../src/session/session-anonymizer";
import type { SessionEntry } from "../src/session/session-entries";
import { DEEP_LEVELS, nestedChain } from "../../ai/test/helpers/deep-nesting";

const SECRET_WORDS = ["acme", "hunter2", "invoiceParser", "Probe", "alice", "launch codes"];
const PLACEHOLDER = /^PLACEHOLDER_\d+$/;
const redacted = (chars: number | string, lines = "1 line") =>
	new RegExp(`^\\[redacted #\\d+: ${chars} chars, ${lines}\\]$`);

/** Walk anonymized JSON by key/index without casting the whole record. */
function at(value: unknown, ...path: Array<string | number>): unknown {
	let current = value;
	for (const step of path) {
		if (typeof current !== "object" || current === null) return undefined;
		current = (current as Record<string | number, unknown>)[step];
	}
	return current;
}

const call = (id: string, name: string, args: Record<string, unknown>) => ({
	type: "toolCall",
	id,
	name,
	arguments: args,
});

function expectAbsent(text: string, words: string[]): void {
	for (const word of words) expect(text).not.toContain(word);
}

describe("SessionAnonymizer", () => {
	let anonymizer: SessionAnonymizer;
	const msg = (message: Record<string, unknown>) => anonymizer.entry({ type: "message", message });
	const json = (...entries: unknown[]) => JSON.stringify(entries);
	const ph = (value: string) => anonymizer.placeholder(value);

	beforeEach(() => {
		anonymizer = new SessionAnonymizer();
	});

	test("redacts parent IRC provenance without losing the transcript card's sender and body fields", () => {
		const output = msg({
			role: "user",
			content: "model-facing envelope with launch codes",
			parentIrc: { from: "Main", body: "secret launch codes" },
			timestamp: 1,
		});
		expect(at(output, "message", "parentIrc", "from")).toBeDefined();
		expect(at(output, "message", "parentIrc", "body")).toMatch(/^\[redacted #\d+:/);
		expect(JSON.stringify(output)).not.toContain("launch codes");
	});

	test("redacts turn content, keeps metadata, and maps tool args consistently across copies", () => {
		const usage = { input: 120, output: 30, cacheRead: 0, cacheWrite: 0, totalTokens: 150, cost: { total: 0.01 } };
		const grepId = "toolu_01MNY3aqvM6YV4Bg";
		const [header, user, assistant, start, toolResult, usageEntry, ttsr] = [
			{
				type: "session",
				version: 3,
				id: "01a0c9ac-8c2d",
				timestamp: "2026-09-22T15:12:03.629Z",
				cwd: "/home/alice/acme",
				taskPromptCacheKey: "customer-acme:reviewer",
			},
			{
				type: "message",
				message: { role: "user", content: [{ type: "text", text: "the launch codes are hunter2" }] },
			},
			{
				type: "message",
				message: {
					role: "assistant",
					content: [
						{ type: "thinking", thinking: "look for invoiceParser", summary: false },
						call(grepId, "grep", {
							pattern: "invoiceParser",
							path: "/home/alice/acme/src/billing.ts:10-20",
							case: "smart",
						}),
						call("toolu_02XYZ9abcd", "task", { tasks: [{ name: "Probe", agent: "scout" }] }),
						call("toolu_03XYZ9abcd", "read", { path: "agent://Probe" }),
					],
					provider: "anthropic",
					model: "claude-opus-5-5",
					usage,
					elidedOutputTokens: 12,
					stopReason: "toolUse",
					providerPayload: {
						items: [
							{
								type: "function_call",
								name: "grep",
								arguments: JSON.stringify({
									pattern: "invoiceParser",
									path: "/home/alice/acme/src/billing.ts",
								}),
							},
						],
					},
				},
			},
			{
				type: "custom",
				customType: "tool_execution_start",
				data: { toolCallId: grepId, toolName: "grep", args: { pattern: "invoiceParser" } },
			},
			{
				type: "message",
				message: {
					role: "toolResult",
					toolCallId: grepId,
					toolName: "grep",
					content: [{ type: "text", text: "src/billing.ts:12: export function invoiceParser() {}" }],
					details: { matchCount: 1, searchPath: "/home/alice/acme" },
				},
			},
			{
				type: "model_usage",
				model: "claude-opus-5-5",
				stopReason: "error",
				errorMessage: "400 prompt contained password=hunter2 for user alice@example.com",
			},
			{ type: "ttsr_injection", injectedRules: ["acme"] },
		].map(record => anonymizer.entry(record));
		expectAbsent(json(header, user, assistant, start, toolResult, usageEntry, ttsr), SECRET_WORDS);

		// Provider errors may echo request content; only the HTTP status survives.
		expect(at(usageEntry, "errorMessage")).toMatch(/^400 \[redacted #\d+: \d+ chars, 1 line\]$/);
		expect(at(ttsr, "injectedRules")).toEqual([expect.stringMatching(PLACEHOLDER)]);
		expect(header).toMatchObject({ type: "session", id: "01a0c9ac-8c2d", timestamp: "2026-09-22T15:12:03.629Z" });
		expect(at(header, "taskPromptCacheKey")).toMatch(redacted(22));
		const cwd = String(at(header, "cwd"));
		expect(cwd).toMatch(/^\/home\/seg\d+\/seg\d+$/);

		expect(at(user, "message", "content", 0, "text")).toMatch(redacted(28));
		expect(at(assistant, "message")).toMatchObject({
			model: "claude-opus-5-5",
			provider: "anthropic",
			usage,
			elidedOutputTokens: 12,
			stopReason: "toolUse",
		});

		const content = (...rest: Array<string | number>) => at(assistant, "message", "content", ...rest);
		expect(content(0, "thinking")).toMatch(redacted(22));
		expect(content(0, "summary")).toBe(false);
		expect(content(1)).toMatchObject({ type: "toolCall", id: grepId, name: "grep" });
		const pattern = String(content(1, "arguments", "pattern"));
		const grepPath = String(content(1, "arguments", "path"));
		expect(pattern).toMatch(PLACEHOLDER);
		expect(content(1, "arguments", "case")).toBe("smart");
		expect(grepPath).toMatch(new RegExp(`^${cwd}/src/seg\\d+\\.ts:10-20$`));

		// Same original → same token everywhere: wire JSON string, execution log, and the agent name/URI pair.
		const wireArgs = JSON.parse(String(at(assistant, "message", "providerPayload", "items", 0, "arguments")));
		expect(wireArgs).toEqual({ pattern, path: grepPath.replace(/:10-20$/, "") });
		expect(at(start, "data", "args", "pattern")).toBe(pattern);
		const agentIndex = String(content(2, "arguments", "tasks", 0, "name")).replace("PLACEHOLDER_", "");
		expect(content(2, "arguments", "tasks", 0, "agent")).toBe("scout");
		expect(content(3, "arguments", "path")).toBe(`agent://seg${agentIndex}`);

		expect(at(toolResult, "message", "content", 0, "text")).toMatch(redacted(53));
		expect(at(toolResult, "message", "details")).toEqual({ matchCount: 1, searchPath: cwd });
	});

	test("keeps a retry fallback's models and trigger but redacts its reason like a provider error", () => {
		const entry = anonymizer.entry({
			type: "model_change",
			model: "openai/gpt-4o-mini",
			role: "fallback",
			resolvedModelIsFallback: true,
			fallback: {
				from: "anthropic/claude-sonnet-4-5:high",
				trigger: "request-error",
				reason: "400 prompt contained password=hunter2 for user alice@example.com",
			},
		});
		expect(entry).toMatchObject({
			model: "openai/gpt-4o-mini",
			fallback: { from: "anthropic/claude-sonnet-4-5:high", trigger: "request-error" },
		});
		expect(at(entry, "fallback", "reason")).toMatch(/^400 \[redacted #\d+: \d+ chars, 1 line\]$/);
	});

	test("keeps a journaled side channel's measurements and none of its content", () => {
		const stateId = "3fa9c1d2e4b5a6978877665544332211ffeeddccbbaa99887766554433221100";
		const judged = anonymizer.entry({
			type: "model_usage",
			purpose: "judge_batch",
			duration: 212,
			judgment: {
				state: stateId,
				answers: { mentions_acme: 0.46, verdict: ["hunter2 leaked", 0.41], grade: [1.7, 0.31] },
				cached: 1,
			},
		});
		const titled = anonymizer.entry({
			type: "model_usage",
			purpose: "title",
			duration: 640,
			ttft: 410,
			completion: { prompt: "<user>\nfind the launch codes\n</user>", reply: "<title>Find launch codes</title>" },
		});

		expectAbsent(json(judged, titled), [...SECRET_WORDS, stateId]);
		// Timings, probabilities, scores, and counts are measurements, not content.
		expect(judged).toMatchObject({ purpose: "judge_batch", duration: 212, judgment: { cached: 1 } });
		expect(at(judged, "judgment", "state")).toMatch(PLACEHOLDER);
		const answers = at(judged, "judgment", "answers") as Record<string, unknown>;
		expect(Object.keys(answers)).toEqual(Array(3).fill(expect.stringMatching(PLACEHOLDER)));
		expect(Object.values(answers)).toEqual([0.46, [expect.stringMatching(PLACEHOLDER), 0.41], [1.7, 0.31]]);
		expect(titled).toMatchObject({ purpose: "title", duration: 640, ttft: 410 });
		expect(at(titled, "completion", "prompt")).toMatch(redacted("\\d+", "3 lines"));
		expect(at(titled, "completion", "reply")).toMatch(redacted("\\d+"));
	});

	test("keeps declared tool-result detail flags and edit error kinds, replacing values outside the vocabulary", () => {
		const bash = msg({ role: "toolResult", toolName: "bash", details: { wallTimeNoticeEmitted: false } });
		expect(at(bash, "message", "details")).toEqual({ wallTimeNoticeEmitted: false });
		const edit = (errorKind: string) =>
			msg({ role: "toolResult", toolName: "edit", isError: true, details: { diff: "", errorKind } });
		expect(at(edit("unseen_lines"), "message", "details", "errorKind")).toBe("unseen_lines");
		expect(JSON.stringify(edit("customer-acme"))).not.toContain("acme");
	});

	test.each([null, "high"])(
		"preserves session_init per-call revival metadata with %s thinking",
		perCallThinkingLevel => {
			const metadata = {
				type: "session_init",
				perCallModel: true,
				perCallModelIdentity: "openrouter/anthropic/claude-sonnet-4-5@anthropic",
				perCallThinkingLevel,
			};
			expect(anonymizer.entry(metadata)).toEqual(metadata);
			expect(anonymizer.entry({ type: "session_init", perCallModel: false })).toEqual({
				type: "session_init",
				perCallModel: false,
			});
		},
	);

	test("keeps a session_init's mounted tool-command list beside its tool list", () => {
		const result = anonymizer.entry({
			type: "session_init",
			tools: ["read", "ast_grep", "mcp__acme__search"],
			mountedTools: ["ast_grep", "mcp__acme__search"],
		});
		const tools = at(result, "tools") as string[];
		expect(tools.slice(0, 2)).toEqual(["read", "ast_grep"]);
		expect(at(result, "mountedTools")).toEqual(["ast_grep", tools[2]]);
	});

	test("rewrites shell commands keeping programs, known flags, operators, and env references", () => {
		const acme = ph("acme");
		expect(
			anonymizer.command(
				`git --no-pager log --oneline -3 acme 2>&1 | grep "hunter2" > /tmp/acme/out.txt && bun run build`,
			),
		).toBe(
			`git --no-pager log --oneline -3 ${acme} 2>&1 | grep "${ph("hunter2")}" > /tmp/seg${acme.slice(12)}/out.txt && bun run ${ph("build")}`,
		);
		expect(anonymizer.command("git log --oneline -3")).toBe("git log --oneline -3");
		// The assignment and its `$` reference share one token.
		const name = ph("ACME_CUSTOMER");
		expect(anonymizer.command("ACME_CUSTOMER=hunter2 env | grep $ACME_CUSTOMER")).toBe(
			`${name}=${ph("hunter2")} env | grep $${name}`,
		);
		// Attached short-option values are tokenized.
		expect(anonymizer.command("grep -ehunter2 -n file.txt")).toBe(`grep -e${ph("hunter2")} -n ${ph("file.txt")}`);
		expect(anonymizer.command("grep -ecustomer=secret file")).not.toMatch(/customer|secret/);
		// Only known subcommands survive in first position (`-C acme` is not a subcommand).
		expect(anonymizer.command("git -C acme status")).toBe(`git -C ${acme} ${ph("status")}`);
		// Numeric operands may be ids or PINs; `-3` style flags and `2>&1` descriptors stay.
		const numeric = anonymizer.command("curl --data 123456789 https://x.test/a 2>&1 | head -3");
		expect(numeric).not.toContain("123456789");
		expect(numeric).toContain("2>&1 | head -3");
		// Every word after `--` is an operand.
		expect(anonymizer.command("head -3 -- file.txt")).toMatch(/^head -3 -- PLACEHOLDER_\d+$/);
		// Unknown long flags and schemes, flags of programs outside the allowlist, and dash-numbers are tokenized.
		const outputs = [
			...["echo --customer-acme -123456789", "./deploy.sh --customer-acme", "head -- -123456789"].map(command =>
				anonymizer.command(command),
			),
			anonymizer.path("customer-acme://tenant/private"),
			anonymizer.path("/reports/customer.alice"),
		];
		for (const output of outputs) expectAbsent(output, ["acme", "alice", "123456789"]);
	});

	test("keeps only known schemes and real extensions in paths, tokenizing numeric segments", () => {
		// A host's `.test` suffix is part of the name.
		expect(anonymizer.path("https://x.test/a/b.ts")).toMatch(/^https:\/\/seg\d+\/seg\d+\/seg\d+\.ts$/);
		expect(anonymizer.path("/customers/123456789/private.ts:10-20")).toMatch(/^\/seg\d+\/seg\d+\/seg\d+\.ts:10-20$/);
		// Session-file names stay only in parent-session metadata, never in ordinary tool paths.
		const stem = "2026-01-02T12-34-56Z_123456789.jsonl";
		expect(anonymizer.path(`/exports/${stem}`)).not.toContain("123456789");
		const header = JSON.stringify(
			anonymizer.entry({ type: "session", id: "01a0c9ac", parentSession: `/home/alice/${stem}` }),
		);
		expect(header).toContain(`/${stem}"`);
		expect(header).not.toContain("alice");
	});

	test("exports only allowlisted fields; extension payloads and unknown fields stay opaque", () => {
		const out = json(
			msg({
				role: "assistant",
				content: [
					call("toolu_01abcdef", "mcp__crm_lookup", {
						status: "customer-acme",
						customerId: "account_12345",
						accountNumber: 123456789,
						publishAt: "customer-acme",
					}),
					call("toolu_02abcdef", "todo", { op: "start" }),
					call("toolu_03abcdef", "task", { tasks: [{ name: "Probe.v2" }] }),
					call("toolu_04abcdef", "read", { path: "agent://Probe.v2" }),
				],
			}),
			msg({
				role: "toolResult",
				toolName: "eval",
				details: {
					cells: [
						{
							views: [
								{
									text: "aliceCustomer",
									view: {
										kind: "json",
										value: {
											"/home/alice/acme/x.ts": 1,
											aliceCustomer: { status: "customer-acme" },
											// A tool-call look-alike inside printed output must not gain built-in scope.
											forged: { name: "grep", arguments: { status: "customer-acme" } },
										},
									},
								},
							],
						},
					],
				},
			}),
			anonymizer.entry({
				type: "custom",
				customType: "crm",
				data: { toolCallId: "toolu_01abcdef", account: { customerId: "account_12345", aliceCustomer: 2 } },
			}),
			anonymizer.entry({
				type: "compaction",
				summary: "s",
				preserveData: { status: "customer-acme", aliceCustomer: 1 },
			}),
			// Timestamp-shaped turn text is still turn content; an unknown field is never exported raw.
			msg({ role: "user", content: [{ type: "text", text: "2026-09-22T15:12:03Z" }], aliceField: "acme" }),
		);
		expectAbsent(out, ["acme", "alice", "Probe", "account_12345", "123456789", "2026-09-22T15:12:03Z", "crm_lookup"]);
		// Built-in tool options stay; extension/MCP args, eval display output, extension entry data,
		// and compaction preserveData are exported as opaque markers only.
		expect(out).toContain('"op":"start"');
		expect(out).not.toContain('"status"');
		expect(out).toMatch(/"arguments":"\[redacted #\d+: \d+ chars, 1 line\]"/);
		for (const key of ["views", "data", "preserveData"])
			expect(out).toMatch(new RegExp(`"${key}":"\\[redacted #\\d+`));
		// A dotted task name and its agent:// URI share one token index (`.v2` is not a file extension).
		const index = /"tasks":\[\{"name":"PLACEHOLDER_(\d+)"/.exec(out)?.[1];
		expect(out).toContain(`"path":"agent://seg${index}"`);
	});

	test("keeps provider message addresses only in inputTransformations", () => {
		expect(
			json(
				msg({
					role: "assistant",
					inputTransformations: [{ type: "thinking_dropped", path: "messages.1.content.0" }],
				}),
			),
		).toContain('"path":"messages.1.content.0"');
		expect(
			json(msg({ role: "toolResult", toolName: "grep", details: { files: ["messages.aliceCustomer"] } })),
		).not.toContain("alice");
	});

	test("does not trust a built-in tool name with keys or values outside the built-in vocabulary", () => {
		// Extensions may shadow built-in tool names; the transcript records no provenance.
		const out = json(
			msg({
				role: "assistant",
				content: [
					call("toolu_01abcdef", "grep", { pattern: 123456789, aliceCustomer: "x", limit: 5 }),
					call("toolu_02abcdef", "todo", { op: "start", status: "customer-acme", jobId: "account_12345" }),
				],
			}),
			msg({
				role: "toolResult",
				toolCallId: "toolu_01abcdef",
				toolName: "task",
				details: {
					status: "customer-acme",
					jobId: "account_12345",
					wallTimeNoticeEmitted: "customer-acme",
					results: [{ structuredOutput: { data: { status: "customer-acme" } } }],
					progress: [{ status: "completed", tokens: 12 }],
				},
			}),
			// Execution-log entries are projected onto their schema, since extensions can spoof the custom type.
			anonymizer.entry({
				type: "custom",
				customType: "tool_execution_start",
				data: { toolCallId: "account_99999", toolName: "grep", provider: "customer-acme" },
			}),
		);
		expectAbsent(out, ["acme", "alice", "123456789", "account_12345", "account_99999"]);
		for (const kept of [
			'"limit":5',
			'"op":"start"',
			'"progress":[{"status":"completed","tokens":12}]',
			'"toolName":"grep"',
		])
			expect(out).toContain(kept);
	});

	test("redacts primitive extension payloads and projects tool-built content blocks", () => {
		const out = json(
			anonymizer.entry({ type: "custom", customType: "crm", data: 123456789 }),
			msg({
				role: "toolResult",
				toolCallId: "toolu_01abcdef",
				toolName: "mcp__crm_lookup",
				details: 987654321,
				content: [
					{ type: "image", data: "AAAA", mimeType: "image/png", status: "customer-acme" },
					{ type: "acmeBlock", text: "s" },
				],
			}),
			// Usage counters stay even though `input` is also the tool-call arguments key.
			msg({ role: "assistant", usage: { input: 120, output: 30 } }),
		);
		expectAbsent(out, ["123456789", "987654321", "acme", "status"]);
		// Replay tells text from image blocks by `type`; an unknown block type stays opaque.
		expect(out).toContain('{"type":"image",');
		expect(out).toContain('"mimeType":"image/png"');
		expect(out).toContain('"usage":{"input":120,"output":30}');
	});

	test("keeps the build version and commit of a runtime stamp and tokenizes the rest consistently", () => {
		const runtime = {
			version: "18.10.4",
			commit: "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678",
			branch: "alice/acme-billing",
			diff: "3f2a9c0112345678",
			label: "customer-acme",
		};
		const first = anonymizer.entry({ type: "message", runtime });
		const second = anonymizer.entry({ type: "label", runtime });
		expect(at(first, "runtime")).toMatchObject({ version: "18.10.4", commit: runtime.commit });
		expect(JSON.stringify(first)).not.toMatch(/acme|3f2a9c01/);
		// Equal stamps stay comparable after anonymization, so build changes remain visible.
		expect(at(second, "runtime")).toEqual(at(first, "runtime"));
	});
});

/**
 * `bottom` wrapped {@link DEEP_LEVELS} times by `wrap`: a chain of another key
 * than `next`, or of arrays, around any bottom, which `nestedChain` does not build.
 */
function nest(bottom: unknown, wrap: (inner: unknown) => unknown): unknown {
	let node = bottom;
	for (let level = 0; level < DEEP_LEVELS; level++) node = wrap(node);
	return node;
}

/** How many times `unwrap` opens `value` before it returns undefined, and the value at the bottom. */
function depthOf(value: unknown, unwrap: (node: unknown) => unknown): { levels: number; bottom: unknown } {
	let levels = 0;
	let node = value;
	for (let inner = unwrap(node); inner !== undefined; inner = unwrap(node)) {
		node = inner;
		levels++;
	}
	return { levels, bottom: node };
}

/** The one record of the anonymized `session.jsonl` an entry-only export of `entries` writes. */
async function anonymizedRecords(entries: unknown[]): Promise<unknown[]> {
	const { files } = await anonymizeSessionTranscripts({ header: null, entries: entries as SessionEntry[] });
	const body = files.find(([name]) => name === "session.jsonl")?.[1] ?? "";
	return Bun.JSONL.parse(body) as unknown[];
}

// A tool returns any JSON and a transcript line holds it as deep as `JSON.parse` reads.
describe("anonymizing records nested deeper than a recursive walk reaches", () => {
	test("redacts an extension tool's details nested 50,000 levels into one marker", async () => {
		const [record] = await anonymizedRecords([
			{
				type: "message",
				id: "r1",
				parentId: null,
				timestamp: "2026-09-22T15:12:04.000Z",
				message: {
					role: "toolResult",
					toolCallId: "call-1",
					toolName: "mcp__crm_lookup",
					content: [{ type: "text", text: "found" }],
					details: nestedChain({ customer: "acme" }),
					isError: false,
					timestamp: 1,
				},
			},
		]);
		const details = at(record, "message", "details");
		expect(details).toMatch(/^\[redacted #\d+: \d+ chars, 1 line\]$/);
	}, 20_000);

	test("maps the path at the bottom of a built-in tool's details whose path fields nest 50,000 levels", async () => {
		const [record] = await anonymizedRecords([
			{
				type: "message",
				id: "r1",
				parentId: null,
				timestamp: "2026-09-22T15:12:04.000Z",
				message: {
					role: "toolResult",
					toolCallId: "call-1",
					toolName: "read",
					content: [{ type: "text", text: "found" }],
					details: nest("/home/alice/acme/x.ts", inner => ({ path: inner })),
					isError: false,
					timestamp: 1,
				},
			},
		]);
		const { levels, bottom } = depthOf(at(record, "message", "details"), node => at(node, "path"));
		expect(levels).toBe(DEEP_LEVELS);
		expect(bottom).toMatch(/^\/home\/seg\d+\/seg\d+\/seg\d+\.ts$/);
	}, 20_000);

	test("maps the path at the bottom of a built-in tool call's arguments nested 50,000 levels, as objects and as JSON text", async () => {
		const args = { path: nest("/home/alice/acme", inner => [inner]) };
		const grepCall = (id: string, value: unknown) => ({ type: "toolCall", id, name: "grep", arguments: value });
		const [record] = await anonymizedRecords([
			{
				type: "message",
				id: "a1",
				parentId: null,
				timestamp: "2026-09-22T15:12:04.000Z",
				message: {
					role: "assistant",
					content: [grepCall("toolu_01abcdef", args), grepCall("toolu_02abcdef", stringifyJsonIteratively(args))],
					timestamp: 1,
				},
			},
		]);
		const fromObject = at(record, "message", "content", 0, "arguments", "path");
		const text = at(record, "message", "content", 1, "arguments");
		expect(typeof text).toBe("string");
		const fromText = at(JSON.parse(text as string), "path");
		for (const path of [fromObject, fromText]) {
			const { levels, bottom } = depthOf(path, node => (Array.isArray(node) ? node[0] : undefined));
			expect(levels).toBe(DEEP_LEVELS);
			expect(bottom).toMatch(/^\/home\/seg\d+\/seg\d+$/);
		}
	}, 20_000);
});
