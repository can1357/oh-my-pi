import { describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { EvalTool } from "../../src/tools/eval";
import { evalToolSandbox, PYTHON_INTEGRATION } from "../helpers/codingagen-11";

const sandbox = evalToolSandbox("eval-session-tool-timeout");

/** A tool whose work stays in flight until the call is aborted. */
function pendingTool(name: string): { tool: AgentTool; started: Promise<void>; aborted: () => boolean } {
	const started = Promise.withResolvers<void>();
	let aborted = false;
	return {
		started: started.promise,
		aborted: () => aborted,
		tool: {
			name,
			label: name,
			description: "Never finishes on its own",
			parameters: type({}),
			execute(_id, _args, signal) {
				const result = Promise.withResolvers<AgentToolResult>();
				const onAbort = () => {
					aborted = true;
					result.reject(signal?.reason);
				};
				if (signal?.aborted) onAbort();
				else signal?.addEventListener("abort", onAbort, { once: true });
				started.resolve();
				return result.promise;
			},
		},
	};
}

describe("eval delegated session tools", () => {
	for (const language of ["js", "py"] as const) {
		it.skipIf(language === "py" && !PYTHON_INTEGRATION)(
			`${language}: still aborts an awaited tool.task when the turn is cancelled`,
			async () => {
				const delegated = pendingTool("task");
				const evalTool = new EvalTool(
					sandbox.session(
						{ "async.enabled": false },
						{ getToolByName: name => (name === "task" ? delegated.tool : undefined) },
					),
				);
				// Start the real worker/kernel outside the measured cell, so interpreter
				// startup cannot hide whether the delegated call reached execution.
				await evalTool.execute("warmup", { language, code: "print('ready')", timeout: 0 });
				const controller = new AbortController();
				const pending = evalTool.execute(
					"cancel-delegated-work",
					{ language, code: "print(await tool.task({}))", timeout: 1 },
					controller.signal,
				);

				await delegated.started;
				controller.abort(new Error("turn cancelled"));
				const result = await pending;
				expect(delegated.aborted()).toBe(true);
				expect(result.details?.cells?.[0]?.status).toBe("error");
			},
			15_000,
		);
	}
});
