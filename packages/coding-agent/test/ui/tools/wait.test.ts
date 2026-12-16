import { describe, expect, it } from "bun:test";
import "../../../src/ui/styles/tools/wait";
import { waitPresenter } from "../../../src/ui/tools/wait";
import { toolNodeProps } from "../../../src/ui/transcript/tool-block";
import { toolScreenSuite } from "./screens";

toolScreenSuite({ dir: "tools/wait", name: "wait", presenter: waitPresenter });

describe("wait that ran out", () => {
	const settled = { expanded: false, isPartial: false, argsComplete: true, executionStarted: true, elapsedMs: 5_000 };
	const args = { i: "Await reply" };

	it("strikes its head with no body to unfold, keeping its title, time and intent", () => {
		const view = waitPresenter.result?.(
			{
				content: [{ type: "text", text: "No reply within 5.0s." }],
				details: { op: "wait", jobs: [], expired: true },
			},
			settled,
			args,
		);
		expect(view?.body).toBeUndefined();
		expect(view?.tone).toBeUndefined();
		const props = toolNodeProps({
			name: "wait",
			label: "Wait",
			view,
			status: "done",
			expanded: false,
			elapsedMs: 5_000,
			hasBody: false,
			args,
		});
		expect(props).toMatchObject({ expired: true, collapsible: false, took: 5_000, intent: "Await reply" });
		expect(props.title).toEqual([{ s: "toolTitle strong", t: "Wait" }]);
	});

	it("counts the waits of a run without output and keeps the view's shape", () => {
		const run = { waits: 3, earlierMs: 9_000, reports: [] };
		const view = waitPresenter.result?.(
			{
				content: [{ type: "text", text: "No reply within 5.0s." }],
				details: { op: "wait", jobs: [], expired: true },
			},
			{ ...settled, renderContext: { run } },
			args,
		);
		expect(view?.label).toEqual([
			{ s: "toolTitle strong", t: "Wait" },
			{ s: "muted", t: " · 3 waits" },
		]);
		expect(view?.preview).toBeUndefined();
		expect(view?.body).toBeUndefined();
		expect(view?.expired).toBe(true);
	});
});
