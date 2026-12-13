import { describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { AppendOnlyContextManager, AppendOnlyLog, StablePrefix } from "@oh-my-pi/pi-agent-core/append-only-context";
import { invalidateMessageCache } from "@oh-my-pi/pi-agent-core/compaction/message-cache";
import type { AgentContext, AgentTool } from "@oh-my-pi/pi-agent-core/types";
import type { Message, Tool, ToolExample } from "@oh-my-pi/pi-ai";
import { replayPrompt } from "@oh-my-pi/pi-ai/providers/antigravity-cli/reconcile";
import { INTENT_FIELD } from "@oh-my-pi/pi-wire";

const makeContext = (overrides?: Partial<AgentContext>): AgentContext => ({
	systemPrompt: ["You are a helpful assistant.", "Be concise."],
	messages: [],
	tools: [],
	...overrides,
});

function makeTool(
	name: string,
	description = `Tool ${name}`,
	parameters: Tool["parameters"] = { type: "object", properties: {} },
	examples?: readonly ToolExample[],
): AgentTool {
	return {
		name,
		description,
		parameters,
		label: name,
		examples,
		execute: async () => ({ content: [{ type: "text", text: "done" }] }),
	} as AgentTool;
}

const OPTS = { intentTracing: false } as const;

/** Partial message literal: syncMessages digests structural fields only. */
const msg = (role: string, content: unknown, extra: Record<string, unknown> = {}) =>
	({ role, content, ...extra }) as unknown as Message;

/** A manager whose prefix is already built from the default context. */
function syncedManager(): AppendOnlyContextManager {
	const mgr = new AppendOnlyContextManager();
	mgr.build(makeContext(), OPTS);
	return mgr;
}

const contents = (messages: readonly Message[]) => messages.map(m => m.content);

describe("StablePrefix", () => {
	it("builds and returns cached system prompt + tools", () => {
		const p = new StablePrefix();
		expect(
			p.build(makeContext({ systemPrompt: ["You are a helpful assistant."], tools: [makeTool("read")] }), OPTS),
		).toBe(true);
		expect(p.built).toBe(true);
		const { systemPrompt, tools } = p.toContext();
		expect(systemPrompt).toEqual(["You are a helpful assistant."]);
		expect(tools.map(t => t.name)).toEqual(["read"]);
	});

	it.each<[string, Partial<AgentContext>, Partial<AgentContext>]>([
		["system prompt", { systemPrompt: ["Old prompt"] }, { systemPrompt: ["New prompt"] }],
		["tool set", { tools: [makeTool("read")] }, { tools: [makeTool("read"), makeTool("write")] }],
		[
			"tool description",
			{ tools: [makeTool("read", "Original desc")] },
			{ tools: [makeTool("read", "Updated desc")] },
		],
	])("rebuilds, bumps version and changes fingerprint when the %s changes", (_name, before, after) => {
		const p = new StablePrefix();
		expect(p.version).toBe(0);
		p.build(makeContext(before), OPTS);
		const fingerprint = p.fingerprint;
		expect(p.build(makeContext(after), OPTS)).toBe(true);
		expect(p.version).toBe(2);
		expect(p.fingerprint).not.toBe(fingerprint);
		// An unchanged context does not increment the version.
		expect(p.build(makeContext(after), OPTS)).toBe(false);
		expect(p.version).toBe(2);
	});

	it("invalidate forces rebuild; toContext() throws when not built", () => {
		const p = new StablePrefix();
		expect(() => p.toContext()).toThrow("build()");
		const ctx = makeContext({ systemPrompt: ["Stable"] });
		p.build(ctx, OPTS);
		p.invalidate();
		expect(p.built).toBe(false);
		expect(p.build(ctx, OPTS)).toBe(true);
	});

	it("skips normalize+stringify when live references are unchanged", () => {
		const p = new StablePrefix();
		const ctx = makeContext({ systemPrompt: ["Stable"], tools: [makeTool("read")] });
		expect(p.build(ctx, OPTS)).toBe(true);
		const first = p.toContext();
		expect(p.build(ctx, OPTS)).toBe(false);
		// Same cached snapshot object: no rebuild happened at all.
		expect(p.toContext().tools).toBe(first.tools);
		expect(p.toContext().systemPrompt).toBe(first.systemPrompt);
	});

	it("detects swapped tool objects in the same array without invalidate", () => {
		const p = new StablePrefix();
		const tools = [makeTool("read", "Original desc")];
		const ctx = makeContext({ tools });
		p.build(ctx, OPTS);
		tools[0] = makeTool("read", "Mutated desc");
		expect(p.build(ctx, OPTS)).toBe(true);
		expect(p.toContext().tools[0]!.description).toBe("Mutated desc");
	});

	it("detects dynamic schema swaps under stable tool references", () => {
		// ReadTool-style getter: same tool object, different resolved schema
		// (e.g. after a /skillful toggle). The wire-identity check catches it.
		const p = new StablePrefix();
		let variant = false;
		const tool = makeTool("read");
		Object.defineProperty(tool, "parameters", {
			configurable: true,
			get: () => ({ type: "object", properties: variant ? { extra: { type: "string" } } : {} }),
		});
		const ctx = makeContext({ tools: [tool] });
		expect(p.build(ctx, OPTS)).toBe(true);
		expect(p.build(ctx, OPTS)).toBe(false);
		variant = true;
		expect(p.build(ctx, OPTS)).toBe(true);
	});

	it("detects wire-field swaps that keep name, description, and schema", () => {
		// Registry replaces the tool object with the SAME parameters object but a different strict/customWireName.
		const p = new StablePrefix();
		const parameters = { type: "object", properties: {} };
		const first = { ...makeTool("read"), parameters } as never;
		expect(p.build(makeContext({ tools: [first] }), OPTS)).toBe(true);
		expect(p.build(makeContext({ tools: [first] }), OPTS)).toBe(false);
		const second = { ...makeTool("read"), parameters, strict: true, customWireName: "read_custom" } as never;
		expect(p.build(makeContext({ tools: [second] }), OPTS)).toBe(true);
		expect(p.toContext().tools[0]!.customWireName).toBe("read_custom");
	});

	it("detects in-place system-prompt mutation, including NUL-joined collisions", () => {
		// Agent.setSystemPrompt stores the caller's array: reference equality holds, the segments don't.
		const p = new StablePrefix();
		const prompt = ["Stable"];
		const ctx = makeContext({ systemPrompt: prompt });
		expect(p.build(ctx, OPTS)).toBe(true);
		expect(p.build(ctx, OPTS)).toBe(false);
		prompt.push(" appended in place");
		expect(p.build(ctx, OPTS)).toBe(true);
		expect(p.toContext().systemPrompt).toEqual(["Stable", " appended in place"]);

		prompt.splice(0, 2, "Stable\u0000 appended in place");
		expect(p.build(ctx, OPTS)).toBe(true);
		expect(p.toContext().systemPrompt).toEqual(["Stable\u0000 appended in place"]);
	});
});

describe("fingerprint determinism", () => {
	const fingerprint = (ctx: Partial<AgentContext>) => {
		const p = new StablePrefix();
		p.build(makeContext(ctx), OPTS);
		return p.fingerprint;
	};

	it("identical context produces identical fingerprint", () => {
		const ctx = { systemPrompt: ["Rule 1", "Rule 2"], tools: [makeTool("read"), makeTool("edit")] };
		expect(fingerprint(ctx)).toBe(fingerprint(ctx));
	});

	it.each<[string, Partial<AgentContext>, Partial<AgentContext>]>([
		["tool order", { tools: [makeTool("a"), makeTool("b")] }, { tools: [makeTool("b"), makeTool("a")] }],
		// Same joined text, different array structure.
		["system prompt array structure", { systemPrompt: ["A", "B"] }, { systemPrompt: ["A\nB"] }],
	])("%s changes fingerprint", (_name, a, b) => {
		expect(fingerprint(a)).not.toBe(fingerprint(b));
	});
});

describe("AppendOnlyLog", () => {
	it("appends, extends, replaces the tail, copies on read and clears", () => {
		const log = new AppendOnlyLog();
		log.replaceTail(msg("user", "nope"));
		expect(log.length).toBe(0);

		log.append(msg("user", "old"));
		log.replaceTail(msg("user", "new"));
		log.extend([msg("assistant", "a"), msg("user", "b")]);
		const messages = log.toMessages();
		expect(contents(messages)).toEqual(["new", "a", "b"]);
		messages.pop();
		expect(log.length).toBe(3);

		log.clear();
		expect(log.length).toBe(0);
	});
});

describe("AppendOnlyContextManager", () => {
	it("build() rebuilds a changed system prompt and carries appended and replaced messages", () => {
		const mgr = new AppendOnlyContextManager();
		mgr.build(makeContext({ systemPrompt: ["Old"] }), OPTS);
		expect(mgr.build(makeContext({ systemPrompt: ["New"] }), OPTS).systemPrompt).toEqual(["New"]);

		mgr.appendMessage(msg("user", "q1"));
		expect(contents(mgr.build(makeContext(), OPTS).messages)).toEqual(["q1"]);
		mgr.appendMessage(msg("assistant", "a1"));
		mgr.replaceTailMessage(msg("assistant", "a1-new"));
		expect(contents(mgr.build(makeContext(), OPTS).messages)).toEqual(["q1", "a1-new"]);
	});

	it.each([
		["reset", (mgr: AppendOnlyContextManager, ctx: AgentContext) => mgr.reset(ctx, OPTS)],
		["invalidateForModelChange", (mgr: AppendOnlyContextManager) => mgr.invalidateForModelChange()],
	])("%s clears log and prefix, then re-syncs cleanly", (_name, clear) => {
		const mgr = new AppendOnlyContextManager();
		mgr.build(makeContext({ systemPrompt: ["Before"] }), OPTS);
		mgr.syncMessages([msg("user", "hello")]);

		const ctx = makeContext({ systemPrompt: ["After"] });
		clear(mgr, ctx);
		const result = mgr.build(ctx, OPTS);
		expect(result.systemPrompt).toEqual(["After"]);
		expect(result.messages).toHaveLength(0);

		mgr.syncMessages([msg("user", "new turn")]);
		expect(contents(mgr.build(ctx, OPTS).messages)).toEqual(["new turn"]);
	});

	it("defaults a missing tool description and tolerates a context without tools", () => {
		const bare = makeTool("bare");
		delete (bare as { description?: string }).description;
		expect(new AppendOnlyContextManager().build(makeContext({ tools: [bare] }), OPTS).tools?.[0]?.description).toBe(
			"",
		);
		const noTools = makeContext({ tools: undefined as unknown as AgentTool[] });
		expect(new AppendOnlyContextManager().build(noTools, OPTS).tools).toEqual([]);
	});
});

describe("message sync", () => {
	it("appends only the delta on growth and resets when the array shrinks (compaction)", () => {
		const mgr = syncedManager();
		const q1 = msg("user", "q1");
		mgr.syncMessages([q1]);
		mgr.syncMessages([q1, msg("assistant", "a1"), msg("user", "q2")]);
		expect(contents(mgr.build(makeContext(), OPTS).messages)).toEqual(["q1", "a1", "q2"]);
		expect(mgr.log.entries()[0]).toBe(q1);

		mgr.syncMessages([msg("user", "q2")]);
		expect(contents(mgr.log.toMessages())).toEqual(["q2"]);
	});

	it("resetSyncCursor drops the stale turn before the next sync", () => {
		const mgr = syncedManager();
		mgr.syncMessages([msg("user", "old")]);
		mgr.resetSyncCursor();
		expect(mgr.build(makeContext(), OPTS).messages).toHaveLength(0);
		mgr.syncMessages([msg("user", "fresh")]);
		expect(contents(mgr.build(makeContext(), OPTS).messages)).toEqual(["fresh"]);
	});

	// #3406: a rewrite keeps the messages before it on-the-wire identical (that is what stops
	// llama.cpp from re-prefilling the entire prior context) and re-syncs everything after.
	const openAiPayload = (text: string) => ({
		type: "openaiResponsesHistory",
		provider: "openai",
		items: [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }],
	});
	const toolResult = (toolCallId: string, toolName: string, isError: boolean) =>
		msg("toolResult", [{ type: "text", text: "same output" }], { toolCallId, toolName, isError });
	it.each<[string, Message[], Message[], number]>([
		[
			"a deep message rewrite (per-turn pruning)",
			[msg("user", "q1"), msg("assistant", "original long result")],
			[msg("user", "q1"), msg("assistant", "[pruned]")],
			1,
		],
		[
			"a tool-result metadata-only rewrite",
			[msg("user", "q1"), toolResult("old-call", "read", false), msg("assistant", "a1")],
			[msg("user", "q1"), toolResult("new-call", "write", true), msg("assistant", "a1-pruned")],
			1,
		],
		[
			"a providerPayload-only rewrite",
			[
				msg("user", "q1"),
				msg("assistant", [{ type: "text", text: "same" }], { providerPayload: openAiPayload("old native") }),
				msg("user", "q2"),
			],
			[
				msg("user", "q1"),
				msg("assistant", [{ type: "text", text: "same" }], { providerPayload: openAiPayload("new native") }),
				msg("user", "q2-rewritten"),
			],
			1,
		],
		[
			"a tail-only rewrite",
			[msg("user", "q1"), msg("assistant", "a1"), msg("user", "q2")],
			[msg("user", "q1"), msg("assistant", "a1"), msg("user", "q2-rewritten")],
			2,
		],
		[
			"a rewrite plus an appended tail",
			[msg("user", "q1"), msg("assistant", "a1")],
			[msg("user", "q1"), msg("assistant", "a1-pruned"), msg("user", "q2")],
			1,
		],
		["a rewritten first message", [msg("user", "hello")], [msg("user", "world")], 0],
	])("keeps the byte-stable prefix across %s", (_name, original, rewritten, stable) => {
		const mgr = syncedManager();
		mgr.syncMessages(original);
		mgr.syncMessages(rewritten);
		const entries = mgr.log.entries();
		expect(entries).toHaveLength(rewritten.length);
		for (let i = 0; i < stable; i++) expect(entries[i]).toBe(original[i]);
		expect(entries.slice(stable)).toEqual(rewritten.slice(stable));
	});

	it("does not reuse a stable prefix longer than the current log after direct log clear (#3406)", () => {
		const mgr = syncedManager();
		mgr.syncMessages([msg("user", "q1"), msg("assistant", "a1")]);
		// Public log clear used by advisor reset: empties the log but not the private sync cursor.
		mgr.log.clear();
		mgr.syncMessages([msg("user", "q1"), msg("assistant", "a1-rewritten")]);
		expect(contents(mgr.log.entries())).toEqual(["q1", "a1-rewritten"]);
	});

	it("keeps sync decisions byte-faithful across steady-state, growth, rewrite, and revert", () => {
		const mgr = syncedManager();
		const msgs: Message[] = [];
		for (let i = 0; i < 4; i++) msgs.push(msg("user", `q${i}`), msg("assistant", `a${i}`));
		mgr.syncMessages(msgs);
		// Steady state: the same converted objects every call must not move the wire history.
		mgr.syncMessages(msgs);
		expect([...mgr.log.entries()]).toEqual(msgs);

		// Growth: prefix entries keep their identity, only the tail is added.
		const before = [...mgr.log.entries()];
		const tail = msg("assistant", "new turn");
		msgs.push(tail);
		mgr.syncMessages(msgs);
		let entries = mgr.log.entries();
		expect(entries.at(-1)).toBe(tail);
		for (let i = 0; i < before.length; i++) expect(entries[i]).toBe(before[i]);

		// Rewrite with fresh fragment objects: keep the prefix, replace everything from the change.
		const split = 5;
		const rewritten = msgs.map((m, i) => (i === split ? msg(m.role, "[pruned]") : m));
		mgr.syncMessages(rewritten);
		entries = mgr.log.entries();
		for (let i = 0; i < split; i++) expect(entries[i]).toBe(before[i]);
		for (let i = split; i < rewritten.length; i++) expect(entries[i]).toBe(rewritten[i]);

		// Revert: the original bytes return as fresh objects and must reach the wire, in order.
		const reverted = structuredClone(rewritten);
		reverted[split] = msg("assistant", "a2");
		mgr.syncMessages(reverted);
		expect(mgr.build(makeContext(), OPTS).messages).toEqual(reverted);
	});

	it("re-syncs an in-place rewritten message once invalidation bumps its version", () => {
		const mgr = syncedManager();
		const raw = { role: "assistant", content: [{ type: "text", text: "original" }] };
		const message = raw as unknown as Message;
		mgr.syncMessages([message]);

		// Owner-side in-place rewrite under stable identity (prune/shake/strip-images seam):
		// the log aliases the mutated object, so the memo must not keep serving pre-mutation bytes.
		raw.content = [{ type: "text", text: "[redacted]" }];
		invalidateMessageCache(message);
		mgr.syncMessages([message]);
		expect(mgr.log.entries()[0]).toBe(message);

		// A later replay restores the ORIGINAL bytes as a fresh object; it must reach the wire,
		// not the stale aliased object whose digest matched the old bytes.
		const reverted = msg("assistant", [{ type: "text", text: "original" }]);
		mgr.syncMessages([reverted]);
		expect(mgr.build(makeContext(), OPTS).messages[0]).toBe(reverted);
	});

	it("replaces a background job notice with a same-text required note", () => {
		const mgr = syncedManager();
		mgr.syncMessages([msg("developer", "note", { jobResult: true })]);
		const required = msg("developer", "note");
		mgr.syncMessages([required]);
		expect(mgr.build(makeContext(), OPTS).messages).toEqual([required]);
	});

	it.each([
		["user attribution", "read", {}, { attribution: "user" }],
		["settings approval", "config", {}, { details: { cfg: { outcome: "applied" } } }],
		[
			"a note-only form submission",
			"ask",
			{ details: { answers: [] } },
			{ details: { answers: [], notes: ["Local storage only"] } },
		],
	] as const)("replays human decisions identified by %s without a text change", (_label, name, before, after) => {
		const mgr = syncedManager();
		const context = makeContext();
		const answer = "Local storage only".padEnd(6000, ".");
		const answerResult = { toolCallId: "old", toolName: name, isError: false };
		const answerContent = [{ type: "text", text: answer }];
		const history = [
			msg("user", "Review storage options."),
			msg("assistant", [{ type: "toolCall", id: "old", name, arguments: {} }], { stopReason: "toolUse" }),
			msg("toolResult", answerContent, { ...answerResult, ...before }),
			msg("assistant", [{ type: "toolCall", id: "new", name: "read", arguments: {} }], { stopReason: "toolUse" }),
			msg("toolResult", [{ type: "text", text: "latest read".padEnd(146_000, ".") }], {
				toolCallId: "new",
				toolName: "read",
				isError: false,
			}),
			msg("assistant", [{ type: "text", text: "Reviewed." }], { stopReason: "stop" }),
			msg("user", "Proceed."),
		];
		const sendsAnswer = () =>
			replayPrompt(mgr.build(context, OPTS).messages).some(block => block.type === "text" && block.text === answer);

		mgr.syncMessages(history);
		expect(sendsAnswer()).toBe(false);
		mgr.syncMessages(history.with(2, msg("toolResult", answerContent, { ...answerResult, ...after })));
		expect(sendsAnswer()).toBe(true);
	});

	it("treats fresh-object clones with identical bytes as stable and still detects real rewrites", () => {
		const mgr = syncedManager();
		const originals = [msg("user", "q1"), msg("assistant", "a1")];
		mgr.syncMessages(originals);

		// History can be re-normalized into fresh objects every call (cerebras thinking-strip,
		// transformContext re-render); identical bytes keep the wire prefix objects stable.
		mgr.syncMessages(structuredClone(originals));
		expect(mgr.log.entries()).toEqual(originals);
		expect(mgr.log.entries()[1]).toBe(originals[1]);

		const rewritten = structuredClone(originals);
		rewritten[1]!.content = "[pruned]";
		mgr.syncMessages(rewritten);
		expect(mgr.log.entries()[0]).toBe(originals[0]);
		expect(mgr.log.entries()[1]).toBe(rewritten[1]);
	});

	it("rebuilds the log when tool_calls is mutated in place", () => {
		const mgr = syncedManager();
		const call = { id: "c1", type: "function", function: { name: "read", arguments: '{"path":"/a"}' } };
		const msgs = [msg("user", "q"), msg("assistant", null, { tool_calls: [call] })];
		mgr.syncMessages(msgs);

		// role+content unchanged: only a full digest catches this.
		call.function.arguments = '{"path":"/b"}';
		mgr.syncMessages(msgs);
		expect(mgr.log.length).toBe(2);
		const rebuilt = mgr.log.toMessages()[1] as unknown as { tool_calls: (typeof call)[] };
		expect(rebuilt.tool_calls[0]!.function.arguments).toBe('{"path":"/b"}');
	});
});

describe("tool schema and example injection through build()", () => {
	type Params = { properties?: Record<string, unknown>; required?: string[] };
	const pathParams = { type: "object", properties: { path: { type: "string" } }, required: ["path"] };
	const buildTool = (tool: AgentTool, intentTracing: boolean) =>
		new AppendOnlyContextManager().build(makeContext({ tools: [tool] }), { intentTracing }).tools![0]!;

	it("injects a required `i` only when intentTracing is true", () => {
		const traced = buildTool(makeTool("read", "Read", pathParams), true).parameters as Params;
		expect(traced.properties?.[INTENT_FIELD]).toBeDefined();
		expect(traced.required).toContain(INTENT_FIELD);

		const plain = buildTool(makeTool("read", "Read", pathParams), false).parameters as Params;
		expect(plain.properties?.[INTENT_FIELD]).toBeUndefined();
		expect(plain.required ?? []).not.toContain(INTENT_FIELD);
	});

	it("materializes ArkType params and keeps `i` first in authored order", () => {
		const params = buildTool(makeTool("write", "Write", type({ path: "string", content: "string" })), true)
			.parameters as Params;
		// Authored order (path before content), not ArkType's alphabetized order.
		expect(Object.keys(params.properties ?? {})).toEqual([INTENT_FIELD, "path", "content"]);
		expect(params.required).toContain(INTENT_FIELD);
	});

	const findExamples: readonly ToolExample[] = [{ caption: "Find files", call: { paths: ["src/**/*.ts"] } }];
	const findTool = () =>
		makeTool(
			"find",
			"Find files.",
			{ type: "object", properties: { paths: { type: "array", items: { type: "string" } } } },
			findExamples,
		);

	it("injects Python-syntax examples, with the `i` placeholder under intentTracing", () => {
		const desc = buildTool(findTool(), false).description;
		expect(desc).toContain("<examples>");
		expect(desc).toContain("# Find files");
		expect(desc).toContain('find(paths=["src/**/*.ts"])');
		expect(buildTool(findTool(), true).description).toContain(`${INTENT_FIELD}="…"`);
	});

	it("intentTracing and examples presence flips change the fingerprint", () => {
		const mgr = new AppendOnlyContextManager();
		const fingerprints = new Set<string>();
		for (const [tool, intentTracing] of [
			[makeTool("find", "Find files."), false],
			[makeTool("find", "Find files."), true],
			[makeTool("find", "Find files.", undefined, findExamples), true],
		] as const) {
			mgr.invalidate();
			mgr.build(makeContext({ tools: [tool] }), { intentTracing });
			fingerprints.add(mgr.prefix.fingerprint);
		}
		expect(fingerprints.size).toBe(3);
	});
});
