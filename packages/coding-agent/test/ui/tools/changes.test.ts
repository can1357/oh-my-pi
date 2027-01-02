import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { CodexSessionStore } from "../../../src/session/codex-session-store";
import { fileChangeCalls } from "../../../src/session/transcript/file-change-calls";
import "../../../src/ui/styles/tools/index";
import "../../../src/ui/tools/index";
import { printRows } from "../../../src/ui/print-rows";
import { fileChangeToolCall, ToolBlock } from "../../../src/ui/transcript/tool-block";
import { toolText } from "../../helpers/tool-text";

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

	it("bounds a legacy oversized saved changes list to 32 cards", () => {
		const details = {
			changes: Array.from({ length: 100 }, (_, i) => ({
				tool: "edit",
				args: { path: outside(`legacy/${i}.rs`) },
				inner: { diff: "+x\n" },
			})),
		};
		const cards = fileChangeCalls("call", "bash", details);
		const paths = cards.flatMap(card =>
			Array.isArray(card.args.changes) ? card.args.changes.map(change => change.args.path) : [card.args.path],
		);
		expect(paths).toEqual(Array.from({ length: 32 }, (_, i) => outside(`legacy/${i}.rs`)));
		expect(details.changes).toHaveLength(32);
		expect(details).toMatchObject({ changesOmitted: 68 });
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

describe("cut-short patch cards", () => {
	/** The card of a Codex `apply_patch` imported from its transcript. */
	const importedPatchCard = async (changes: Record<string, unknown>): Promise<string> => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-codex-patch-"));
		try {
			const input = "*** Begin Patch\n*** Update File: a.ts\n@@\n-old\n+new\n*** End Patch";
			const records = [
				["session_meta", { id: "patch", cwd: root }],
				["turn_context", { model: "gpt-5.3-codex" }],
				["response_item", { type: "message", role: "user", content: [{ type: "input_text", text: "Fix" }] }],
				["response_item", { type: "custom_tool_call", call_id: "patch", name: "apply_patch", input }],
				["event_msg", { type: "patch_apply_end", call_id: "patch", success: true, changes }],
				["response_item", { type: "custom_tool_call_output", call_id: "patch", output: "Success." }],
			];
			const file = path.join(root, "rollout-patch.jsonl");
			await Bun.write(
				file,
				records
					.map(([type, payload]) => JSON.stringify({ timestamp: new Date(0).toISOString(), type, payload }))
					.join("\n"),
			);
			const manager = await new CodexSessionStore(root).load({
				source: "codex",
				id: "patch",
				path: file,
				cwd: root,
				created: new Date(),
				modified: new Date(),
			});
			const result = manager.buildSessionContext().messages.find(message => message.role === "toolResult");
			if (result?.role !== "toolResult") throw new Error("no imported patch result");
			return toolText({ name: "edit", args: { input }, result });
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	};
	const update = { type: "update", unified_diff: "@@ -1 +1 @@\n-old\n+new\n", move_path: null };

	it("counts the files of a many-file patch that got no card", async () => {
		const changes = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`/w/file_${i}.ts`, update]));
		const text = await importedPatchCard(changes);
		expect(text).toContain("+8 more files changed");
		expect(text).not.toContain("Diff preview omitted");
	});

	it("shows the kept file's diff beside the count of the file over the size limit", async () => {
		const text = await importedPatchCard({
			"/w/a.ts": update,
			"/w/big.ts": { type: "add", content: "x\n".repeat(200_000) },
		});
		expect(text).toContain("new");
		expect(text).toContain("+1 more file changed");
	});

	it("does not call a patch cut short when its only extra change has no card", async () => {
		const changes = {
			...Object.fromEntries(Array.from({ length: 32 }, (_, i) => [`/w/f${i}.ts`, update])),
			"/w/future.ts": { type: "future" },
		};
		const text = await importedPatchCard(changes);
		expect(text).not.toContain("Diff preview omitted");
		expect(text).not.toContain("more file");
	});

	it("names an addition too large to preview when it is the first change of an imported patch", async () => {
		const text = await importedPatchCard({
			"/w/big.ts": { type: "add", content: "x\n".repeat(200_000) },
			"/w/a.ts": update,
		});
		expect(text).toContain("big.ts");
		expect(text).toContain("+1 more file changed");
		expect(text).toContain("Diff preview omitted: change exceeds the preview limit.");
	});

	it("says a preview was omitted on a saved result that has a diff but no count", () => {
		const text = toolText({
			name: "edit",
			args: {},
			result: {
				content: [],
				details: { path: "/w/a.ts", diff: "-1|old\n+1|new", op: "update", diffOmitted: true },
			},
		});
		expect(text).toContain("new");
		expect(text).toContain("Diff preview omitted: change exceeds the preview limit.");
	});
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
