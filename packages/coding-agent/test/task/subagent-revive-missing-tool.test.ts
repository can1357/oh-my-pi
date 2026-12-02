/**
 * A cold-revived subagent whose eval-defined custom tool no live kernel defines keeps that tool in its
 * tool list from its stored descriptor, carries its held base prompt, receives a notice naming the tool,
 * gets an unavailable error when it calls the tool, and logs a warning naming the subagent and the tool.
 */
import { afterEach, expect, it, vi } from "bun:test";
import { createEvalCustomTools } from "@oh-my-pi/pi-coding-agent/task/eval-tools";
import { logger } from "@oh-my-pi/pi-utils";
import { LOOKUP_TOOL, lastToolResult, openReviveEnv, type ReviveEnv, userTexts } from "./revive-harness";

let env: ReviveEnv | undefined;

afterEach(async () => {
	await env?.close();
	env = undefined;
});

it("keeps a custom tool no live kernel defines after parent resume, notifies the model, answers unavailable, and logs a warning", async () => {
	const id = "ToolGone";
	const opened = await openReviveEnv({ "eval.tools.enabled": true });
	env = opened;
	const root = opened.createLiveParent();
	opened.kernels.define(root.toolSession, [LOOKUP_TOOL]);
	const customTools = createEvalCustomTools(root.toolSession, [LOOKUP_TOOL]);
	const spawned = await opened.spawn(opened.taskSpawn(root, id, { invocationKind: "eval", customTools }));
	await opened.park(id);

	// The parent resumes in a new lifecycle manager whose eval kernel defines no tools.
	opened.restart(opened.createLiveParent());
	const warn = vi.spyOn(logger, "warn");
	opened.wakeToolCall = { name: LOOKUP_TOOL.name, arguments: { key: "a" } };

	const sent = await opened.ircSend(id);

	expect(sent.receipt.outcome).toBe("revived");
	expect(sent.request?.toolNames).toContain(LOOKUP_TOOL.name);
	expect(sent.request?.tools).toBe(spawned.lastRequest.tools);
	expect(sent.request?.system).toEqual(spawned.lastRequest.system);
	const notices = sent.request ? userTexts(sent.request).filter(text => text.includes(LOOKUP_TOOL.name)) : [];
	expect(notices.length).toBeGreaterThan(0);
	const result = sent.session ? lastToolResult(sent.session, LOOKUP_TOOL.name) : undefined;
	expect(result?.isError).toBe(true);
	expect(result?.text).toContain(LOOKUP_TOOL.name);
	expect(result?.text).toMatch(/unavailable/i);
	const warnings = warn.mock.calls
		.map(args => Bun.inspect(args))
		.filter(text => text.includes(id) && text.includes(LOOKUP_TOOL.name));
	expect(warnings.length).toBeGreaterThan(0);
}, 30_000);
