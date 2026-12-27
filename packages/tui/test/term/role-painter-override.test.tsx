/** @jsxImportSource @oh-my-pi/pi-tui */
import { describe, expect, test } from "bun:test";
import { UiNode } from "@oh-my-pi/pi-tui";
import { defineRolePainter, setRolePainterOverride } from "@oh-my-pi/pi-tui/term/paint";
import { renderBlock } from "@oh-my-pi/pi-tui/term/render";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";

const theme = loadThemeSync("dark");
const card = (role: string) => new UiNode("card", { role });
const rows = (node: UiNode) => renderBlock(node, 20, { theme }).rows.map(stripEscapes);

describe("setRolePainterOverride", () => {
	test("beats a built-in registration made after it, and disposes back to it", () => {
		const node = card("test.override.late");
		const builtIn = () => ({ rows: ["built-in"] });
		const override = () => ({ rows: ["override"] });
		defineRolePainter("card", "test.override.late", builtIn);
		const dispose = setRolePainterOverride("card", "test.override.late", override);
		// The built-in style module registers again afterwards (as omp's welcome style does).
		defineRolePainter("card", "test.override.late", builtIn);
		expect(rows(node)).toEqual(["override"]);
		dispose();
		expect(rows(node)).toEqual(["built-in"]);
	});

	test("prefix overrides cover dotted roles, exact overrides win over prefixes", () => {
		const disposePrefix = setRolePainterOverride("card", "test.group", () => ({ rows: ["prefix"] }), {
			prefix: true,
		});
		const child = card("test.group.child");
		expect(rows(child)).toEqual(["prefix"]);
		const disposeExact = setRolePainterOverride("card", "test.group.child", () => ({ rows: ["exact"] }));
		expect(rows(child)).toEqual(["exact"]);
		disposeExact();
		expect(rows(child)).toEqual(["prefix"]);
		disposePrefix();
	});

	test("the newest override for a key wins and stacks restore cleanly", () => {
		const node = card("test.stack");
		const first = setRolePainterOverride("card", "test.stack", () => ({ rows: ["first"] }));
		const second = setRolePainterOverride("card", "test.stack", () => ({ rows: ["second"] }));
		expect(rows(node)).toEqual(["second"]);
		first();
		expect(rows(node)).toEqual(["second"]);
		second();
	});

	test("removing a shadowed override leaves the cached block alone; unshadowing repaints it", () => {
		const node = card("test.cache");
		defineRolePainter("card", "test.cache", () => ({ rows: ["built-in"] }));
		const disposeVisible = setRolePainterOverride("card", "test.cache", () => ({ rows: ["visible"] }));
		expect(rows(node)).toEqual(["visible"]);
		// A shadowed override installs and disposes without changing the effective painter,
		// so the cached block is not recomputed and still paints the visible override.
		let shadowRuns = 0;
		const disposeShadow = setRolePainterOverride("card", "test.cache", () => {
			shadowRuns += 1;
			return { rows: ["shadow"] };
		});
		disposeShadow();
		expect(rows(node)).toEqual(["visible"]);
		expect(shadowRuns).toBe(0);
		// Disposing the effective override surfaces the one below and repaints.
		disposeVisible();
		expect(rows(node)).toEqual(["built-in"]);
	});
});
