import { describe, expect, it, vi } from "bun:test";
import type { ToolCall } from "@oh-my-pi/pi-ai";
import type { Rule } from "@oh-my-pi/pi-coding-agent/capability/rule";
import { TtsrManager, type TtsrMatchContext } from "@oh-my-pi/pi-coding-agent/export/ttsr";
import { type TtsrTool, TtsrToolInspector } from "@oh-my-pi/pi-coding-agent/session/ttsr-outputs";

function rule(name: string, condition: string): Rule {
	return {
		name,
		path: `${name}.md`,
		content: "reminder",
		condition: [condition],
		scope: ["text"],
		_source: { provider: "test", providerName: "test", path: `${name}.md`, level: "project" },
	};
}

const TEXT: TtsrMatchContext = { source: "text" };
/** Many complete lines: past the size where every check rescans the whole buffer. */
const FILLER = "const value = compute(input);\n".repeat(2_000);
/**
 * Appended to a condition, a quantifier bound past `LinearRegExp`'s node limit keeps it
 * on the native engine, so `RegExp.prototype` spies can count the paced scans.
 */
const NATIVE_ONLY = "x{0,20000}";

function names(rules: Rule[]): string[] {
	return rules.map(match => match.name);
}

function matching(...rules: Rule[]): TtsrManager {
	const manager = new TtsrManager({ enabled: true });
	for (const candidate of rules) manager.addRule(candidate);
	return manager;
}

function measured(needle: string, fn: () => void): number {
	// Work, rather than wall time, distinguishes a rescan from an incremental scan.
	let scanned = 0;
	const test = RegExp.prototype.test;
	const spy = vi.spyOn(RegExp.prototype, "test").mockImplementation(function (this: RegExp, input: string) {
		if (this.source.includes(needle)) scanned += input.length;
		return test.call(this, input);
	});
	try {
		fn();
	} finally {
		spy.mockRestore();
	}
	return scanned;
}

describe("TTSR incremental stream matching", () => {
	it("matches a single-line condition split across deltas deep into a long stream", () => {
		const manager = matching(rule("forbidden", "FORBIDDEN_\\w+\\("));
		expect(manager.checkDelta(FILLER, TEXT)).toEqual([]);
		expect(manager.checkDelta("call FORBID", TEXT)).toEqual([]);
		expect(manager.checkDelta("DEN_api", TEXT)).toEqual([]);
		expect(names(manager.checkDelta("(1);\nnext", TEXT))).toEqual(["forbidden"]);
		// A match on a completed line stays reported as the stream grows.
		expect(names(manager.checkDelta(" line\n", TEXT))).toEqual(["forbidden"]);
		expect(manager.matchExcerpt("forbidden", TEXT)).toContain("call FORBIDDEN_api(1); next");
	});

	it("streams a catastrophically backtracking condition without freezing and fires on the delta that completes it", () => {
		// JSC needs seconds for one `test` of this shape on ~20 body lines (#19147); here there are 400.
		const manager = new TtsrManager({ enabled: true });
		manager.addRule(
			rule("local-import", "(?m)^[ \\t]*def[ \\t]+[^\\n]+\\n(?:[ \\t]+[^\\n]*\\n|[ \\t]*\\n)*?[ \\t]+import "),
		);
		const body = Array.from({ length: 400 }, (_, line) => (line % 2 ? "    \n" : "    value = compute()\n")).join("");
		const source = `def handler():\n${body}    import os\n`;
		const matchEnd = source.indexOf("    import ") + "    import ".length;
		const DELTA = 16;
		let firstHit = -1;
		for (let offset = 0; offset < source.length && firstHit < 0; offset += DELTA) {
			if (manager.checkDelta(source.slice(offset, offset + DELTA), TEXT).length > 0) firstHit = offset / DELTA;
		}
		expect(firstHit).toBe(Math.floor((matchEnd - 1) / DELTA));
		expect(manager.matchExcerpt("local-import", TEXT)).toStartWith("def handler(): value = compute()");
	});

	it("confirms a backreference condition without freezing once its automaton can match", () => {
		// #19360: the indentation backreference keeps JSC backtracking exponentially per body line.
		const manager = new TtsrManager({ enabled: true });
		manager.addRule(
			rule(
				"n-plus-one",
				"(?:^|\\n)([ \\t]*)for\\b[^\\n]*:[ \\t]*\\n(?:\\1[ \\t]+[^\\n]*\\n|[ \\t]*\\n)*?\\1[ \\t]+[^\\n]*(?:\\.objects\\.get\\s*\\()",
			),
		);
		const body = Array.from({ length: 200 }, (_, line) =>
			line % 2 ? "    \n" : "        total = total + item\n",
		).join("");
		// Shallower than the loop body: the automaton cannot rule it out, the backreference can.
		const outside = `def total(items):\n    for item in items:\n${body}    user = User.objects.get(pk=1)\n`;
		for (let offset = 0; offset < outside.length; offset += 64) {
			expect(manager.checkDelta(outside.slice(offset, offset + 64), TEXT)).toEqual([]);
		}
		expect(manager.checkDelta("", TEXT, { final: true })).toEqual([]);
		manager.resetBuffer();
		const inside = `def total(items):\n    for item in items:\n${body}        User.objects.get(pk=1)\n`;
		expect(names(manager.checkSnapshot(inside, TEXT))).toEqual(["n-plus-one"]);
	});

	it("finds a condition spanning lines on the final check of a long stream", () => {
		const manager = matching(rule("begin-end", "BEGIN\\s+END"));
		manager.checkDelta(FILLER, TEXT);
		manager.checkDelta("BEGIN\n", TEXT);
		manager.checkDelta("END\n", TEXT);
		expect(names(manager.checkDelta("", TEXT, { final: true }))).toEqual(["begin-end"]);
	});

	it("scans growing snapshots incrementally and fully once final", () => {
		const manager = matching(rule("forbidden", "FORBIDDEN"));
		manager.addRule(rule("begin-end", "BEGIN\\s+END"));
		let snapshot = FILLER;
		expect(manager.checkSnapshot(snapshot, TEXT, { final: false })).toEqual([]);
		snapshot += "BEGIN\nEND\nFORB";
		manager.checkSnapshot(snapshot, TEXT, { final: false });
		snapshot += "IDDEN";
		expect(names(manager.checkSnapshot(snapshot, TEXT, { final: false }))).toContain("forbidden");
		expect(names(manager.checkSnapshot(snapshot, TEXT)).sort()).toEqual(["begin-end", "forbidden"]);
		// A rewritten (non-extending) snapshot drops what the old one matched.
		expect(manager.checkSnapshot("clean", TEXT)).toEqual([]);
	});

	it("bounds match excerpts and collapses multiline whitespace without including the whole stream", () => {
		const manager = matching(rule("begin-end", "BEGIN\\s+END"));
		const snapshot = `${"before ".repeat(100)}BEGIN\n\tEND${" after".repeat(100)}`;
		expect(names(manager.checkSnapshot(snapshot, TEXT))).toEqual(["begin-end"]);
		const excerpt = manager.matchExcerpt("begin-end", TEXT);
		expect(excerpt).toContain("BEGIN END");
		expect(excerpt).toMatch(/^….*…$/);
		expect(excerpt).not.toMatch(/[\n\t]/);
		expect(excerpt!.length).toBeLessThanOrEqual(242);
	});

	it("limits long regex matches and replaces the excerpt when a snapshot is rewritten", () => {
		const manager = matching(rule("long", "TOKEN_\\w+"));
		expect(names(manager.checkSnapshot(`TOKEN_${"x".repeat(1_000)}`, TEXT))).toEqual(["long"]);
		expect(manager.matchExcerpt("long", TEXT)!.length).toBeLessThanOrEqual(241);
		expect(manager.matchExcerpt("long", TEXT)).toEndWith("…");
		expect(names(manager.checkSnapshot("new TOKEN_short context", TEXT))).toEqual(["long"]);
		expect(manager.matchExcerpt("long", TEXT)).toBe("new TOKEN_short context");
	});

	it("leaves a non-interrupting rule to the final check", () => {
		const manager = matching({ ...rule("warn", "WARN_ME"), interruptMode: "never" });
		expect(manager.checkDelta("WARN_ME\n", TEXT)).toEqual([]);
		expect(manager.checkDelta(FILLER, TEXT)).toEqual([]);
		expect(names(manager.checkDelta("", TEXT, { final: true }))).toEqual(["warn"]);
		expect(manager.matchExcerpt("warn", TEXT)).toStartWith("WARN_ME");
	});

	it("names a non-interrupting rule the stream already broke when another rule interrupts it", () => {
		const manager = matching({ ...rule("warn", "WARN_ME"), interruptMode: "never" });
		manager.addRule({ ...rule("stop", "STOP_NOW"), interruptMode: "always" });
		expect(manager.checkDelta("WARN_ME\n", TEXT)).toEqual([]);
		expect(names(manager.checkDelta("STOP_NOW", TEXT)).sort()).toEqual(["stop", "warn"]);
	});

	it("omits zero-width excerpts without losing the rule match", () => {
		const manager = matching(rule("assertion", "(?=[\\s\\S]*FORBIDDEN)"));
		expect(names(manager.checkSnapshot(`${FILLER}FORBIDDEN`, TEXT))).toEqual(["assertion"]);
		expect(manager.matchExcerpt("assertion", TEXT)).toBeUndefined();
	});

	it("isolates excerpts between streams and discards them at stream boundaries", () => {
		const manager = matching({ ...rule("token", "TOKEN_\\w+"), scope: ["tool"] });
		const first: TtsrMatchContext = { source: "tool", streamKey: "toolcall:first" };
		const second: TtsrMatchContext = { source: "tool", streamKey: "toolcall:second" };
		manager.checkSnapshot("TOKEN_first", first);
		manager.checkSnapshot("TOKEN_second", second);
		expect(manager.matchExcerpt("token", first)).toBe("TOKEN_first");
		expect(manager.matchExcerpt("token", second)).toBe("TOKEN_second");
		manager.clearStream(first.streamKey!);
		expect(manager.matchExcerpt("token", first)).toBeUndefined();
		expect(manager.matchExcerpt("token", second)).toBe("TOKEN_second");
		manager.resetBuffer();
		expect(manager.matchExcerpt("token", second)).toBeUndefined();
	});

	it("matches a condition that arrives late in a snapshot growing in small chunks, scanning each chunk once", () => {
		const manager = matching(rule("forbidden", `FORBIDDEN_\\w+\\(${NATIVE_ONLY}`));
		let snapshot = "";
		const scanned = measured("FORBIDDEN_", () => {
			for (let index = 0; index < 2_000; index++) {
				snapshot += "const value = compute(input);\n";
				expect(manager.checkSnapshot(snapshot, TEXT, { final: false })).toEqual([]);
			}
			snapshot += "FORBIDDEN_api(1);\n";
			expect(names(manager.checkSnapshot(snapshot, TEXT))).toEqual(["forbidden"]);
		});
		expect(scanned).toBeGreaterThanOrEqual(snapshot.length);
		expect(scanned).toBeLessThan(2 * snapshot.length);
	});

	describe("one long unterminated line (raw tool-argument JSON escapes its newlines)", () => {
		const TOOL: TtsrMatchContext = { source: "tool", toolName: "bash", streamKey: "toolcall:long-line" };
		const DELTA = 16;

		function toolRule(name: string, condition: string): Rule {
			return { ...rule(name, condition), scope: ["tool"] };
		}

		function stream(manager: TtsrManager, wire: string): Rule[][] {
			const results: Rule[][] = [];
			for (let offset = 0; offset < wire.length; offset += DELTA) {
				results.push(manager.checkDelta(wire.slice(offset, offset + DELTA), TOOL));
			}
			return results;
		}

		it("reads the line a bounded number of times instead of once per delta", () => {
			const manager = matching(toolRule("force-push", `git\\s+push\\s+--force${NATIVE_ONLY}`));
			const wire = JSON.stringify({ command: "echo ok\n".repeat(8_192) });
			const scanned = measured("push", () => {
				for (const matches of stream(manager, wire)) expect(matches).toEqual([]);
				expect(manager.checkDelta("", TOOL, { final: true })).toEqual([]);
			});
			expect(scanned).toBeGreaterThanOrEqual(wire.length);
			expect(scanned).toBeLessThan(16 * wire.length);
		});

		it("still reports a match deep in the line mid-stream, and exactly on the final check", () => {
			const filler = "echo ok\n".repeat(4_096);
			const wire = JSON.stringify({ command: `${filler}git push --force origin main\n${filler}` });
			const matchEnd = wire.indexOf("--force") + "--force".length;

			const manager = matching(toolRule("force-push", "git\\s+push\\s+--force"));
			const results = stream(manager, wire);
			const firstHit = results.findIndex(matches => names(matches).includes("force-push"));
			expect(firstHit).toBeGreaterThanOrEqual(0);
			// Deferred scans may report late, but within a quarter of the line's growth, never before the text exists.
			expect(firstHit * DELTA + DELTA).toBeGreaterThanOrEqual(matchEnd);
			expect(firstHit * DELTA).toBeLessThanOrEqual(matchEnd * 1.25 + DELTA);

			const finalOnly = matching(toolRule("force-push", "git\\s+push\\s+--force"));
			const cut = matchEnd + 64;
			stream(finalOnly, wire.slice(0, cut));
			expect(names(finalOnly.checkDelta("", TOOL, { final: true }))).toEqual(["force-push"]);
		});
	});
});

function inspectWrite(matcherDigest: TtsrTool["matcherDigest"], args: Record<string, unknown>) {
	const tools = [{ name: "write", matcherDigest }];
	const inspector = new TtsrToolInspector(
		() => tools,
		() => "/repo",
	);
	const call: ToolCall = { type: "toolCall", id: "call-1", name: "write", arguments: args };
	return { digest: () => inspector.digest(call), paths: () => inspector.matchContext(call, 0).filePaths };
}

describe("TTSR tool inspection cache", () => {
	it("re-inspects reused arguments rewritten to same-length values, including nested ones", () => {
		const meta = { mode: "a" };
		const args = { path: "a.ts", content: "safe", meta };
		const { digest, paths } = inspectWrite(input => {
			const data = input as typeof args;
			return `${data.content}:${data.meta.mode}`;
		}, args);
		expect(digest()).toBe("safe:a");
		expect(paths()).toContain("a.ts");

		args.path = "b.ts";
		args.content = "evil";
		expect(digest()).toBe("evil:a");
		expect(paths()).toContain("b.ts");

		meta.mode = "b";
		expect(digest()).toBe("evil:b");
		args.path = "renamed.ts";
		args.content = "different length";
		expect(digest()).toBe("different length:b");
		expect(paths()).toContain("renamed.ts");
	});

	it("reuses an unchanged inspection and re-inspects when a key or a value's type changes", () => {
		let digests = 0;
		const args: Record<string, unknown> = { path: "a.ts", count: 1 };
		const { digest } = inspectWrite(input => {
			digests++;
			return JSON.stringify(input);
		}, args);
		digest();
		digest();
		expect(digests).toBe(1);

		args.count = "1";
		expect(digest()).toBe('{"path":"a.ts","count":"1"}');
		args.extra = null;
		expect(digest()).toBe('{"path":"a.ts","count":"1","extra":null}');
		// A renamed key keeps the value and the snapshot's length.
		delete args.extra;
		args.other = null;
		expect(digest()).toBe('{"path":"a.ts","count":"1","other":null}');
		expect(digests).toBe(4);
	});
});
