/** @jsxImportSource @oh-my-pi/pi-tui */
import { expect, test } from "bun:test";
import { signal } from "@oh-my-pi/pi-tui";
import type { LateDiagnosticsFile } from "../../../../src/session/transcript/late-diagnostics-message";
import { lateDiagnostics, LateDiagnostics } from "../../../../src/ui/transcript/messages/late-diagnostics";
import { screenSuite, single } from "./harness";

screenSuite("late-diagnostics", corpusCase => {
	const inputs = corpusCase.inputs as { files: LateDiagnosticsFile[] };
	const expanded = signal(false);
	const visible = signal(true);
	return {
		node: single(<LateDiagnostics files={inputs.files} expanded={expanded} visible={visible} />),
		apply(label) {
			if (label === "expanded") expanded.set(true);
			else if (label === "collapsed") expanded.set(false);
			else if (label === "tool activity hidden") visible.set(false);
			else if (label === "tool activity shown") visible.set(true);
			else throw new Error(`unknown stage ${label}`);
		},
	};
});

test("late report aggregation retains incomplete-only files beside successful findings", () => {
	const incomplete = {
		path: "a.ts",
		messages: [],
		summary: "diagnostics incomplete: biome: native scan killed",
		errored: false,
		incomplete: [{ server: "biome", reason: "native scan killed" }],
	};
	expect(lateDiagnostics([{ path: "clean.ts", messages: [], summary: "OK", errored: false }])).toBeUndefined();
	const report = lateDiagnostics([
		incomplete,
		{ path: "b.ts", messages: ["b.ts:2:1 [error] successful finding"], summary: "1 error(s)", errored: true },
	]);
	expect(report?.messages).toEqual(["b.ts:2:1 [error] successful finding"]);
	expect(report?.summary).toContain("biome: native scan killed");
	expect(lateDiagnostics([incomplete])?.incomplete).toEqual(incomplete.incomplete);
});
