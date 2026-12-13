import { describe, expect, it } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { createComputerPrelude } from "@oh-my-pi/pi-coding-agent/tools/computer";
import type { ComputerController } from "@oh-my-pi/pi-coding-agent/tools/computer/supervisor";
import { EvalTool } from "@oh-my-pi/pi-coding-agent/tools/eval";

const IDLE_CONTROLLER: ComputerController = {
	async capabilities() {
		throw new Error("unused");
	},
	async reset() {},
	async run() {
		throw new Error("unused");
	},
	async close() {},
};

function makeSession(
	settingsOverrides: Record<string, unknown> = {},
	opts: { withGuideChannel?: boolean; readActive?: boolean } = {},
): ToolSession {
	const settings = Settings.isolated({ "computer.enabled": true, ...settingsOverrides });
	const session = {
		cwd: "/tmp/computer-lazy-docs-test",
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		isToolActive: (name: string) => name !== "read" || opts.readActive !== false,
		settings,
		...(opts.withGuideChannel ? { noteEvalPreludeCall: () => {} } : {}),
	} as unknown as ToolSession;
	const prelude = createComputerPrelude(session, () => IDLE_CONTROLLER);
	session.getEvalPreludes = () => [prelude];
	return session;
}

/** Identifiers inside the code spans of a Markdown document (`win.click(x, y)` → win, click, x, y). */
function codeIdentifiers(markdown: string): Set<string> {
	const names = new Set<string>();
	for (const [, block, inline] of markdown.matchAll(/```[a-z]*\n([\s\S]*?)```|`([^`\n]+)`/g)) {
		const span = block ?? inline;
		if (span.startsWith("help://")) continue;
		for (const [name] of span.matchAll(/[A-Za-z_$][\w$]*/g)) names.add(name);
	}
	return names;
}

describe("computer prelude lazy documentation", () => {
	it("exposes summary, firstCallDocumentation, and help://eval/computer without inlining computer.md", () => {
		const session = makeSession({}, { withGuideChannel: true });
		const prelude = session.getEvalPreludes!()[0]!;
		expect(prelude.summary).toBe(
			"Drive native desktop windows, screenshots, input, accessibility trees, and clipboard",
		);
		expect(prelude.firstCallDocumentation).toBeTruthy();
		expect(prelude.firstCallDocumentation).toContain("help://eval/computer");
		expect(prelude.documentation.length).toBeGreaterThan(20_000);
		expect(prelude.firstCallDocumentation!.length).toBeLessThan(6_000);

		const evalTool = new EvalTool(session);
		expect(evalTool.description).not.toContain("<computer>");
		expect(evalTool.description).not.toContain("screenLocked");
		expect(evalTool.description).toContain("No `read` needed before first use");
		expect(evalTool.description).toContain(
			"- `computer`: Drive native desktop windows, screenshots, input, accessibility trees, and clipboard → `help://eval/computer`",
		);
		expect(evalTool.docTopics().computer).toBe(prelude.documentation);
	});

	it("lists computer as read-first when the session has no first-call guide channel", () => {
		const evalTool = new EvalTool(makeSession({}, { withGuideChannel: false }));
		expect(evalTool.description).not.toContain("<computer>");
		expect(evalTool.description).not.toContain("No `read` needed");
		expect(evalTool.description).toContain(
			"- `computer`: Drive native desktop windows, screenshots, input, accessibility trees, and clipboard → help://eval/computer",
		);
	});

	it("tracks computer.takeover and act.enabled flags in both core and full docs without template drift", () => {
		for (const takeover of ["fallback", "foreground", "always", "refuse"] as const) {
			for (const act of ["on", "off"] as const) {
				const session = makeSession({ "computer.takeover": takeover, "act.enabled": act });
				const prelude = session.getEvalPreludes!()[0]!;
				const core = prelude.firstCallDocumentation ?? "";
				const full = prelude.documentation;

				expect(core).not.toContain("{{");
				expect(core).not.toContain("{%");
				expect(full).not.toContain("{{");
				expect(full).not.toContain("{%");

				expect(core.includes("win.act")).toBe(act === "on");
				expect(core.includes("win.expect")).toBe(act === "on");
				// `refuse` forbids takeover; `fallback` automatically reruns on `BackgroundUnavailable`.
				expect(core.includes("Pass `{ takeover: true }`")).toBe(takeover === "fallback");
				expect(core.includes("automatically reruns in takeover")).toBe(takeover === "fallback");
				expect(core.includes("Input helpers take no `takeover` option")).toBe(
					takeover === "foreground" || takeover === "always",
				);
				expect(core.includes("BackgroundUnavailable")).toBe(takeover === "fallback" || takeover === "refuse");
				expect(core.includes("throws `BackgroundUnavailable` with nothing sent")).toBe(takeover === "refuse");
				expect(core.includes("tell the user the step needs their screen")).toBe(takeover === "refuse");
				// Every identifier mentioned in computer-core.md code spans must exist in computer.md.
				const fullIds = codeIdentifiers(full);
				const coreIds = codeIdentifiers(core);
				expect(coreIds.size).toBeGreaterThan(0);
				expect([...coreIds].filter(id => !fullIds.has(id))).toEqual([]);
			}
		}
	});
});
