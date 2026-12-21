/** @jsxImportSource @oh-my-pi/pi-tui */
import { expect, test } from "bun:test";
import { bubbleKey } from "@oh-my-pi/pi-tui/dispatch";
import type { TranscriptEntryLike } from "../../../../src/session/transcript/transcript-entry";
import { RewindSelector } from "../../../../src/ui/overlays/pickers/rewind-selector";
import { withPainted } from "../../../helpers/codingagen-11";
import { keyFromRaw } from "../harness";

const e = (id: string, parentId: string | null, message: unknown): TranscriptEntryLike =>
	({ type: "message", id, parentId, timestamp: "2024-01-01T00:00:00Z", message }) as unknown as TranscriptEntryLike;
const user = (t: string) => ({ role: "user", content: t, timestamp: 1 });
const asst = (t: string, call?: string) => ({
	role: "assistant",
	content: [
		{ type: "text", text: t },
		...(call ? [{ type: "toolCall", id: call, name: "bash", arguments: { command: "ls" } }] : []),
	],
	stopReason: "stop",
	usage: {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
	timestamp: 2,
});
const result = (call: string) => ({
	role: "toolResult",
	toolCallId: call,
	toolName: "bash",
	content: [{ type: "text", text: "file.txt" }],
	timestamp: 3,
});
const ENTRIES = [
	e("u1", null, user("first prompt")),
	e("a1", "u1", asst("Running a command.", "c1")),
	e("t1", "a1", result("c1")),
	e("u2", "t1", user("打开文件后输出你好世界")),
	e("a2", "u2", asst("done with a long answer ".repeat(8))),
	e("u3", "a2", user("third prompt")),
];
const noop = (): void => {};

const rewind =
	(entries: TranscriptEntryLike[], rows = 30) =>
	() => <RewindSelector entries={entries} terminalRows={() => rows} onSelect={noop} onCancel={noop} />;

test("the rewind screen's title uses the ASCII rewind icon", () => {
	const rows = withPainted(rewind(ENTRIES), paint => paint(100), { ascii: true });
	expect(rows.find(row => row.includes("pick the point"))).toContain("<- Rewind");
});

test("the terminal look opens a long branch on its recent turns", () => {
	// One prompt, then 700 replies: the look once drew all 701 turns at open, freezing on long sessions.
	const entries = [e("u", null, user("run the sweep"))];
	for (let i = 0; i < 700; i++) entries.push(e(`a${i}`, entries.at(-1)!.id, asst(`step ${i}`)));
	const screen = withPainted(rewind(entries), paint => paint(160).join("\n"));
	expect(screen).toContain("600/600");
	expect(screen).toContain("a earlier turns");
});

test("the filter rests on the match nearest where typing began, not where a half-typed word led", () => {
	const picked = (contents: string[], ...keys: string[]): string[] => {
		const entries = contents.map((t, i) => e(`u${i}`, i === 0 ? null : `u${i - 1}`, user(t)));
		const ids: string[] = [];
		const view = () => (
			<RewindSelector entries={entries} terminalRows={() => 30} onSelect={id => ids.push(id)} onCancel={noop} />
		);
		withPainted(view, (_paint, node) => {
			for (const raw of keys) bubbleKey([node], keyFromRaw(raw));
		});
		return ids;
	};
	const turns = ["target old", "targ", "target new", "latest"];
	expect(picked(turns, "f", ..."target", "\r")).toEqual(["u2"]);
	expect(picked(turns, "f", ..."target", "\x1b[A", " ", "\r")).toEqual(["u0"]);
	// Above the recent tail: a leading space edits the query before the whole branch is loaded.
	const long = [...turns.slice(0, 3), ...Array.from({ length: 800 }, (_, i) => `filler ${i}`)];
	expect(picked(long, "f", " ", ..."target", "\r")).toEqual(["u2"]);
});

test("a long selected turn stays in place when the rewind filter opens and closes", () => {
	const longPrompt = (prefix: string) => Array.from({ length: 40 }, (_, i) => `${prefix} line ${i}`).join("\n");
	const entries = [
		e("earlier", null, user(longPrompt("earlier"))),
		e("latest", "earlier", user(longPrompt("latest"))),
	];
	withPainted(rewind(entries, 15), (paint, node) => {
		const body = () => paint(100).slice(3, -2).join("\n");
		const press = (raw: string) => expect(bubbleKey([node], keyFromRaw(raw))).toBe(true);

		// The latest turn opens on its end, and redraws without a selection change keep it there.
		const latest = body();
		expect(latest).toContain("latest line 39");
		expect(latest).not.toMatch(/latest line 0\b/);
		press("f");
		expect(body()).toBe(latest);
		press("\x1b");
		expect(body()).toBe(latest);

		// Moving up opens the earlier turn on its top; moving back down restores the latest turn's end.
		press("\x1b[A");
		expect(body()).toContain("earlier line 0");
		press("\x1b[B");
		expect(body()).toBe(latest);
	});
});
