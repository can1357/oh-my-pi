import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { fileChangeCalls } from "../../../src/session/transcript/file-change-calls";
import { FileChanges } from "../../../src/tools/file-changes";
import "../../../src/ui/styles/tools/index";
import "../../../src/ui/tools/index";
import { printRows } from "../../../src/ui/print-rows";
import { fileChangeToolCall, ToolBlock } from "../../../src/ui/transcript/tool-block";

const write = (file: string, lines: number) => ({
	tool: "write",
	mode: "execute",
	exitCode: 0,
	args: { path: file, content: "x\n".repeat(lines) },
	inner: { resolvedPath: file },
});

const outside = (name: string) => path.join(path.parse(process.cwd()).root, "tmp", "vendor", "sysinfo", name);

describe("file change cards", () => {
	it("keeps one changed file as its own write card", () => {
		const cards = fileChangeCalls("call", "eval", { changes: [{ op: "noise" }, write(outside("a.rs"), 3)] });
		expect(cards.map(card => [card.id, card.name])).toEqual([["call:change:1", "write"]]);
	});

	it("keeps a small mixed edit and write in order, with their own previews and stable result IDs", () => {
		const edit = { tool: "edit", args: { path: outside("a.rs") }, inner: { diff: "-1 old\n+1 new" } };
		const created = write(outside("b.rs"), 3);
		const cards = fileChangeCalls("call", "bash", { changes: [edit, { op: "noise" }, created] });
		expect(cards).toMatchObject([
			{ id: "call:change:0", name: "edit", args: edit.args, result: { details: edit.inner } },
			{ id: "call:change:2", name: "write", args: created.args, result: { details: created.inner } },
		]);
	});

	it("groups ten file previews under their common directory, not nine and an unrelated entry", () => {
		const changes = Array.from({ length: 9 }, (_, i) => write(outside(`tests/${i}.rs`), 1));
		const small = fileChangeCalls("call", "eval", { changes: [...changes, { op: "noise" }] });
		expect(small.map(card => card.args.path)).toEqual(changes.map(change => change.args.path));
		changes.push(write(outside("lib.rs"), 3));
		const cards = fileChangeCalls("call", "eval", { changes });
		expect(cards).toMatchObject([{ id: "call:changes", name: "changes", args: { path: outside("") } }]);
		expect(cards[0]!.args.changes).toEqual(changes.map(({ tool, args, inner }) => ({ tool, args, inner })));
	});

	it("names no directory when the files share only the working directory", () => {
		const cards = fileChangeCalls("call", "bash", {
			changes: [
				write(path.resolve("a.ts"), 1),
				...Array.from({ length: 9 }, (_, i) => write(path.resolve(`src/${i}.ts`), 1)),
			],
		});
		expect(cards[0]?.args.path).toBeUndefined();
	});
});

it("folds a bash-created single-line JSON file by wrapped rows and reveals the rest on expand", async () => {
	const files = new FileChanges();
	files.add({
		path: outside("big.trace.json"),
		before: null,
		after: JSON.stringify({ start: "a".repeat(4096), retained: "after-the-fold", pad: "b".repeat(64 * 1024) }),
	});
	const [change] = fileChangeCalls("call", "bash", await files.details());
	if (!change) throw new Error("Missing file change card");
	const render = (width: number, expanded: boolean): string[] =>
		printRows(
			() => {
				const call = fileChangeToolCall(change);
				call.setExpanded(expanded);
				return ToolBlock({ call });
			},
			width,
			{ hyperlinks: false },
		).map(row => Bun.stripANSI(row));

	for (const width of [120, 160, 200]) {
		const collapsed = render(width, false);
		expect(collapsed.filter(row => /a{24}/.test(row))).toHaveLength(6);
		const text = collapsed.join("\n");
		expect(text).toContain("Ctrl+O: Expand");
		expect(text).not.toContain("after-the-fold");
	}
	const expanded = render(120, true).join("\n");
	expect(expanded).toContain("after-the-fold");
	expect(expanded).toContain("… (truncated)");
	expect(expanded).not.toContain("Ctrl+O: Expand");
});

describe("changes look", () => {
	const files = Array.from({ length: 32 }, (_, i) => write(outside(`tests/file_${i}.rs`), i + 1));
	const render = (width: number, expanded: boolean): string[] => {
		const [change] = fileChangeCalls("call", "eval", { changes: files });
		const call = fileChangeToolCall(change!);
		call.setExpanded(expanded);
		return printRows(() => ToolBlock({ call }), width, { hyperlinks: false }).map(row => Bun.stripANSI(row));
	};

	it("lists every file in columns when they fit the folded rows", () => {
		const rows = render(80, false).filter(row => row.trim() !== "");
		expect(rows[0]).toContain("Write 32 files in");
		expect(rows[0]).toContain(`+${(32 * 33) / 2}`);
		expect(
			rows
				.slice(1)
				.join(" ")
				.match(/file_\d+\.rs/g),
		).toHaveLength(32);
		for (const row of rows) expect(visibleWidth(row)).toBeLessThanOrEqual(80);
	});

	it("lists the files down then across, capped with a count of the rest", () => {
		const rows = render(50, false).filter(row => row.trim() !== "");
		for (const row of rows) expect(visibleWidth(row)).toBeLessThanOrEqual(50);
		const grid = rows.filter(row => /file_\d/.test(row));
		expect(grid).toHaveLength(8);
		expect(grid[0]).toContain("file_0.rs +1");
		expect(grid[1]).toContain("file_1.rs +2");
		const listed = grid.join(" ").match(/file_\d+\.rs/g)?.length ?? 0;
		expect(rows.at(-1)).toContain(`${32 - listed} more files`);
	});

	it("lists every file one per row when two columns do not fit", () => {
		const rows = render(24, false).filter(row => row.includes("file_"));
		expect(rows).toHaveLength(8);
		for (const row of rows) expect(visibleWidth(row)).toBeLessThanOrEqual(24);
	});

	it("unfolds into each file's own write card", () => {
		const heads = render(100, true).filter(row => row.includes("Write:"));
		expect(heads).toHaveLength(32);
	});
});
