import { describe, expect, it } from "bun:test";
import { createRoot, resolveChildren } from "@oh-my-pi/pi-tui";
import { describeTree } from "@oh-my-pi/pi-tui/testing/corpus";
import { staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import "../../src/ui/tools/codemode";
import { toolPresenter } from "../../src/ui/tools/registry";

const env = staticEnvironment(loadThemeSync("dark"));

/** Render a view's body node tree into inspectable descriptions. */
function describeBody(body: unknown): string {
	return JSON.stringify(
		createRoot(dispose => {
			try {
				return resolveChildren(body as never)().map(node => describeTree(node, env));
			} finally {
				dispose();
			}
		}),
	);
}

const state = {
	expanded: false,
	isPartial: false,
	argsComplete: true,
	executionStarted: true,
	elapsedMs: 420,
};

describe("codemode presenter", () => {
	it("registers a merged presenter that shows the script, nested calls, and output", () => {
		const presenter = toolPresenter("codemode");
		expect(presenter).toBeDefined();
		expect(presenter?.merge).toBe(true);

		const args = { code: "return await tools.bash({ command: 'printf hi' });" };
		const call = presenter?.call?.(args, { ...state, executionStarted: false });
		expect(call?.head?.title).toBe("Codemode");

		const result = {
			content: [
				{
					type: "text",
					text: "Script completed\nWall time 0.4 seconds\nOutput:\nhi",
				},
			],
			details: {
				calls: [
					{ id: "cm-1/1", name: "bash", args: '{"command":"printf hi"}', status: "ok", durationMs: 12 },
					{ id: "cm-1/2", name: "read", args: '{"path":"x"}', status: "error", error: "boom", durationMs: 3 },
				],
				maxToolCalls: 0,
			},
		};
		const view = presenter?.result?.(result, state, args);
		expect(view?.head?.title).toBe("Codemode");
		expect(view?.head?.meta).toEqual(["2 calls · 1 failed"]);
		const described = describeBody(view?.body);
		expect(described).toContain("#1");
		expect(described).toContain("#2");
		expect(described).toContain("command");
		expect(described).toContain("printf hi");
		expect(described).toContain("boom");
		expect(described).toContain("hi");
		expect(described).toContain("omp.tool.codemode.input");
		expect(view?.term).toMatchObject({ look: "codemode", phase: "result" });
		expect(presenter?.streamsBody).toBe(true);
	});

	it("shows the full nested call id only when expanded", () => {
		const presenter = toolPresenter("codemode");
		const args = { code: "await tools.bash({ command: 'printf hi' });" };
		const result = {
			content: [{ type: "text", text: "Script completed\nWall time 0.1 seconds\nOutput:\nhi" }],
			details: {
				calls: [{ id: "cm-1/1", name: "bash", args: '{"command":"printf hi"}', status: "ok", durationMs: 12 }],
			},
		};
		const collapsed = describeBody(presenter?.result?.(result, state, args)?.body);
		expect(collapsed).not.toContain('"t":" cm-1/1"');
		const expanded = describeBody(
			presenter?.result?.(result, { ...state, expanded: true, renderContext: { expanded: true } }, args)?.body,
		);
		expect(expanded).toContain('"t":" cm-1/1"');
	});

	it("marks a failed script as failed and a timeout as timed out", () => {
		const presenter = toolPresenter("codemode");
		const failed = presenter?.result?.(
			{ content: [{ type: "text", text: "Script failed\nWall time 0.1 seconds\nOutput:\nboom" }], isError: true },
			state,
		);
		expect(describeBody(failed?.body)).toContain('"tone":"error"');
		const timedOut = presenter?.result?.(
			{
				content: [{ type: "text", text: "Script failed\nWall time 1.0 seconds\nOutput:\nScript timed out: 60s" }],
				isError: true,
			},
			state,
		);
		expect(describeBody(timedOut?.body)).toContain('"tone":"warning"');
	});

	it("renders image output from the script", () => {
		const presenter = toolPresenter("codemode");
		const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
		const result = {
			content: [
				{ type: "text", text: "Script completed\nWall time 0.1 seconds\nOutput:\n" },
				{ type: "image", data: png, mimeType: "image/png" },
			],
			details: { calls: [] },
		};
		const view = presenter?.result?.(result, state, { code: "await image(png);" });
		expect(view?.term).toMatchObject({ look: "codemode", images: [{ mimeType: "image/png", width: 1, height: 1 }] });
	});
});
