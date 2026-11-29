/** @jsxImportSource @oh-my-pi/pi-tui */
import { expect, test } from "bun:test";
import type { UiNode } from "@oh-my-pi/pi-tui";
import { staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { renderBlock } from "@oh-my-pi/pi-tui/term/render";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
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
