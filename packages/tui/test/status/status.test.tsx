/** @jsxImportSource @oh-my-pi/pi-tui */
import { expect, test } from "bun:test";
import type { UiNode } from "@oh-my-pi/pi-tui";
import { defineRolePainter, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { renderBlock } from "@oh-my-pi/pi-tui/term/render";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import { createTestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { PLAIN_THEME } from "@oh-my-pi/pi-tui/theme/plain";

const env = staticEnvironment(PLAIN_THEME);
const rows = (tree: unknown, width: number) =>
	renderBlock(tree as UiNode, width, { env }).rows.map(row => stripEscapes(row).trimEnd());

const bar = (
	<status>
		<seg key="a" side="left" priority={5} spans={[{ t: "alpha" }]} />
		<seg
			key="p"
			side="left"
			priority={9}
			min={{ w: "6ch" }}
			spans={[{ t: "/very/long/path" }]}
			term={{ truncate: "start" }}
		/>
		<seg key="b" side="left" priority={4} spans={[{ t: "beta" }]} />
		<seg key="t" side="right" priority={3} min={{ w: "6ch" }} spans={[{ t: "session title" }]} />
		<seg key="c" side="right" priority={1} spans={[{ t: "cost" }]} />
	</status>
);

test.each([
	// Groups sit at the edges, joined by a dot: 32 cells left, 22 right.
	[70, ` alpha · /very/long/path · beta${" ".repeat(18)}session title · cost`],
	// An elastic segment shrinks before anything on its side drops.
	[50, " alpha · /very/long/path · beta   session… · cost"],
	// The lowest priority drops once the elastic segments are at their minimum.
	[42, " alpha · /very/long/path · beta    sessi…"],
	// The left side truncates its path before dropping, then drops by priority.
	[30, " alpha · …ry/long/path · beta"],
	[18, " alpha · …/path"],
	[9, " …/path"],
])("status at width %i reads %j", (width, row) => {
	expect(rows(bar, width)).toEqual([row]);
});

test("seg paints its icon and spans, cut at the end by default", () => {
	expect(rows(<seg icon="folder" spans={[{ t: "documents" }]} />, 40)[0]?.endsWith(" documents")).toBe(true);
	expect(rows(<seg spans={[{ t: "documents" }]} />, 5)).toEqual(["docu…"]);
});

test("status routes segment clicks with their action and tracks hover", () => {
	const acts: string[] = [];
	const term = createTestTerminal(
		() => ({
			dock: (
				<status onAction={act => acts.push(act)}>
					<seg key="model" side="left" priority={5} spans={[{ t: "Opus" }]} actions={{ click: "status.model" }} />
					<seg key="cwd" side="left" priority={4} spans={[{ t: "/repo" }]} actions={{ click: "status.path" }} />
					<seg key="ctx" side="right" priority={3} spans={[{ t: "42%" }]} actions={{ click: "status.context" }} />
				</status>
			),
		}),
		{ columns: 40, rows: 4 },
	);
	try {
		const screen = term.screen();
		const row = screen.findIndex(line => line.includes("Opus"));
		expect(row).toBeGreaterThanOrEqual(0);
		const modelCol = screen[row]!.indexOf("Opus");
		const cwdCol = screen[row]!.indexOf("/repo");
		const ctxCol = screen[row]!.indexOf("42%");
		term.mouse({ action: "move", button: "none", row, col: modelCol, mods: [] });
		expect(term.backend.environment.hover?.()?.act).toBe("status.model");
		term.mouse({ action: "press", button: "left", row, col: modelCol, mods: [] });
		term.mouse({ action: "release", button: "left", row, col: modelCol, mods: [] });
		term.mouse({ action: "press", button: "left", row, col: cwdCol, mods: [] });
		term.mouse({ action: "release", button: "left", row, col: cwdCol, mods: [] });
		term.mouse({ action: "press", button: "left", row, col: ctxCol, mods: [] });
		term.mouse({ action: "release", button: "left", row, col: ctxCol, mods: [] });
		expect(acts).toEqual(["status.model", "status.path", "status.context"]);
	} finally {
		term.dispose();
	}
});

test("status clips child segment hits to row 0 and fitted width, dropping invisible extra rows", () => {
	defineRolePainter("seg", "test.multirow-seg", node => ({
		rows: ["top", "hidden-second-row"],
		hits: [
			{ row: 0, col: 0, width: 20, height: 2, node, act: "seg.visible" },
			{ row: 1, col: 0, width: 10, height: 1, node, act: "seg.hidden" },
		],
	}));
	const block = renderBlock(
		(
			<status>
				<seg key="multi" role="test.multirow-seg" side="left" priority={5} spans={[]} />
			</status>
		) as UiNode,
		30,
		{ env },
	);
	expect(block.rows).toHaveLength(1);
	expect(block.hits).toBeDefined();
	expect(block.hits!.map(hit => ({ act: hit.act, row: hit.row, height: hit.height, width: hit.width }))).toEqual([
		{ act: "seg.visible", row: 0, height: 1, width: 3 },
	]);
});
