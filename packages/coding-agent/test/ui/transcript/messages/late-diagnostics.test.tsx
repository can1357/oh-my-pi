/** @jsxImportSource @oh-my-pi/pi-tui */
import { expect, test, vi } from "bun:test";
import * as os from "node:os";
import { createRoot, signal } from "@oh-my-pi/pi-tui";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { describeTree } from "@oh-my-pi/pi-tui/testing/corpus";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import type { LateDiagnosticsFile } from "../../../../src/session/transcript/late-diagnostics-message";
import { DiagnosticsSection } from "../../../../src/ui/tools/file-common";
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

test("diagnostics displays show a home path in an incomplete reason as ~", () => {
	const home = vi.spyOn(os, "homedir").mockReturnValue("/home/alice");
	const env = staticEnvironment(loadThemeSync("dark"));
	try {
		const reason = "Biome executable not found for /home/alice/project: biome";
		const file = {
			path: "a.ts",
			messages: [],
			summary: `diagnostics incomplete: biome: ${reason}`,
			errored: false,
			incomplete: [{ server: "biome", reason }],
		};
		createRoot(dispose => {
			try {
				const late = single(<LateDiagnostics files={[file]} expanded={signal(false)} />);
				const section = single(<DiagnosticsSection diagnostics={file} />);
				const surfaces = {
					// The terminal's diagnostics tree, which the write, edit and late cards draw.
					tree: stripEscapes(paintNode(env, late, 160).rows.join("\n")),
					lateHead: JSON.stringify(describeTree(late, env)),
					writeSection: JSON.stringify(describeTree(section, env)),
				};
				for (const [surface, text] of Object.entries(surfaces)) {
					expect({
						surface,
						shortened: text.includes("for ~/project: biome"),
						leaked: text.includes("/home/alice"),
					}).toEqual({ surface, shortened: true, leaked: false });
				}
			} finally {
				dispose();
			}
		});
	} finally {
		home.mockRestore();
	}
});
