import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import type { AgentToolContext } from "@oh-my-pi/pi-agent-core";
import type { ToolCall } from "@oh-my-pi/pi-ai";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { WriteTool } from "@oh-my-pi/pi-coding-agent/tools/write";
import { YieldTool } from "@oh-my-pi/pi-coding-agent/tools/yield";
import { useSessionHarness } from "../helpers/agent-session-8";

function call(id: string, name: string, args: ToolCall["arguments"]): ToolCall {
	return { type: "toolCall", id, name, arguments: args };
}

/** Hold a predecessor until the test releases it, independently of the yield's abort signal. */
function heldBatch() {
	const gate = Promise.withResolvers<void>();
	const toolCalls = [
		{ id: "prior", name: "write" },
		{ id: "id", name: "yield" },
	];
	const context: Pick<AgentToolContext, "toolCall"> = {
		toolCall: { batchId: "batch", index: 1, total: 2, toolCalls, earlierSettled: () => gate.promise },
	};
	return { release: gate.resolve, context: context as AgentToolContext };
}

describe("yield in a tool batch", () => {
	const harness = useSessionHarness();
	function toolSession(): ToolSession {
		return {
			cwd: harness.cwd,
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			settings: Settings.isolated({ "lsp.enabled": false, "edit.mode": "replace", "edit.enforceSeenLines": false }),
		};
	}

	it.each([false, true])("settles the write (failure=%s); only the first terminal yield is delivered", async fails => {
		const tools = toolSession();
		const target = fails ? "not-a-directory/marker" : "marker";
		if (fails) await Bun.write(path.join(harness.cwd, "not-a-directory"), "file");
		const calls = [
			call("write", "write", { path: target, content: "saved" }),
			call("first", "yield", { data: "first" }),
			call("later", "yield", { data: "later" }),
		];
		const { session } = harness.create({
			tools: [new WriteTool(tools), new YieldTool(tools)],
			mock: { responses: [{ content: calls }] },
			agent: { getToolContext: toolCall => ({ toolCall }) as AgentToolContext },
		});
		const ends: [string, boolean | undefined][] = [];
		session.subscribe(event => {
			if (event.type === "tool_execution_end") ends.push([event.toolCallId, event.isError]);
		});
		await session.prompt("Save and finish");
		expect(ends[0]).toEqual(["write", fails]);
		expect(Object.fromEntries(ends)).toEqual({ write: fails, first: false, later: true });
		if (!fails) expect(await Bun.file(path.join(harness.cwd, target)).text()).toBe("saved");
	});

	it("returns validation errors and sections while a predecessor is held, but cancels a pending finalize", async () => {
		const tool = new YieldTool({ ...toolSession(), outputSchema: { properties: { note: { type: "string" } } } });
		const batch = heldBatch();
		const controller = new AbortController();
		const submit = (args: unknown) => tool.execute("id", args, controller.signal, undefined, batch.context);
		try {
			await expect(submit({ data: { note: 42 } })).rejects.toThrow(/schema/);
			expect((await submit({ type: ["note"], data: "partial" })).details?.data).toBe("partial");
			const final = submit({ type: "result" });
			controller.abort(new Error("cancel finalize"));
			await expect(final).rejects.toThrow(/cancel finalize/i);
		} finally {
			batch.release();
		}
	});

	it("does not offer a replacement for a strict incremental section recorded under the forced final yield", async () => {
		const { session } = harness.create();
		const tool = new YieldTool({
			...toolSession(),
			outputSchemaMode: "strict",
			outputSchema: { type: "object", properties: { token: { type: "string", minLength: 3 } }, required: ["token"] },
			getAgentSession: () => session,
		});
		const section = () => tool.execute("forced", { type: ["token"], data: "ab" });
		for (let attempt = 0; attempt < 3; attempt++) await expect(section()).rejects.toThrow("does not match schema");
		session.forcedFinalYield = true;
		try {
			const recorded = await section();
			const text = recorded.content[0]?.type === "text" ? recorded.content[0].text : "";
			expect(text).toMatch(/run fails with a schema violation/);
			expect(text).not.toMatch(/replace/);
		} finally {
			session.forcedFinalYield = false;
		}
	});

	it("holds a forced incremental report but delivers an ordinary section with the same predecessor pending", async () => {
		const { session } = harness.create();
		const tool = new YieldTool({ ...toolSession(), getAgentSession: () => session });
		const batch = heldBatch();
		const controller = new AbortController();
		const args = { type: ["note"], data: "partial" };
		try {
			session.forcedFinalYield = true;
			try {
				const forced = tool.execute("forced", args, controller.signal, undefined, batch.context);
				controller.abort(new Error("cancel forced report"));
				await expect(forced).rejects.toThrow("cancel forced report");
			} finally {
				session.forcedFinalYield = false;
			}
			const section = await tool.execute("section", args, undefined, undefined, batch.context);
			expect(section.details).toMatchObject({ status: "success", type: ["note"], data: "partial" });
		} finally {
			batch.release();
		}
	});

	it("keeps rejected attempts, including a sibling rejection, when valid and override reports are cancelled", async () => {
		const tool = new YieldTool({ ...toolSession(), outputSchema: { properties: { note: { type: "string" } } } });
		const invalid = { data: { note: 42 } };
		const batch = heldBatch();
		try {
			for (let i = 0; i < 2; i++) await expect(tool.execute("invalid", invalid)).rejects.toThrow(/schema/);
			const validController = new AbortController();
			const valid = tool.execute(
				"valid",
				{ data: { note: "ok" } },
				validController.signal,
				undefined,
				batch.context,
			);
			await expect(tool.execute("sibling", invalid)).rejects.toThrow(/final retry/);
			validController.abort(new Error("cancel valid"));
			await expect(valid).rejects.toThrow("cancel valid");

			const overrideController = new AbortController();
			const override = tool.execute("override", invalid, overrideController.signal, undefined, batch.context);
			overrideController.abort(new Error("cancel override"));
			await expect(override).rejects.toThrow("cancel override");
			expect((await tool.execute("redeliver", invalid)).details?.schemaOverridden).toBe(true);
			await expect(tool.execute("next", invalid)).rejects.toThrow(/2 retry attempt/);
		} finally {
			batch.release();
		}
	});

	it("publishes intermediate workpool items immediately and permits retry of an interrupted final item", async () => {
		const tool = new YieldTool({
			...toolSession(),
			workPoolWorker: true,
			getWorkPoolYieldItems: () => [
				{ id: "one", index: 1 },
				{ id: "two", index: 2 },
			],
		});
		const batch = heldBatch();
		const controller = new AbortController();
		const submit = (key: number) =>
			tool.execute(`call-${key}`, { key, error: "failed item" }, controller.signal, undefined, batch.context);
		try {
			expect((await submit(1)).details).toMatchObject({ type: ["one"], complete: undefined });
			const final = submit(2);
			controller.abort(new Error("cancel final item"));
			await expect(final).rejects.toThrow(/cancel final item/i);
		} finally {
			batch.release();
		}
		expect((await tool.execute("retry", { key: 2, data: "recovered" })).details).toMatchObject({ complete: true });
	});

	it.each(["empty", "explicit error", "valid data"])(
		"preserves exhausted empty retries after cancelling %s",
		async kind => {
			const tool = new YieldTool(toolSession());
			const batch = heldBatch();
			const controller = new AbortController();
			const empty = { type: ["section"] };
			const args =
				kind === "empty" ? empty : kind === "explicit error" ? { ...empty, error: "failed" } : { data: "ok" };
			try {
				for (let i = 0; i < 3; i++)
					await expect(tool.execute("empty", empty)).rejects.toThrow(/empty result retries/i);
				const final = tool.execute("id", args, controller.signal, undefined, batch.context);
				controller.abort(new Error("cancel report"));
				await expect(final).rejects.toThrow("cancel report");
				expect((await tool.execute("retry", empty)).details?.status).toBe("aborted");
			} finally {
				batch.release();
			}
		},
	);
});
