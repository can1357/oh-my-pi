/**
 * A custom or MCP prompt command gets `ctx.signal`, which aborting the session fires: the command
 * ends without an error report, while an unrelated error it throws after the abort is still reported.
 */
import { expect, it } from "bun:test";
import type { CustomCommand, LoadedCustomCommand } from "@oh-my-pi/pi-coding-agent/extensibility/custom-commands/types";
import type { ExtensionError } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { untilAborted, withTimeout } from "@oh-my-pi/pi-utils";
import { useSessionHarness } from "./helpers/agent-session-9";

const h = useSessionHarness();

/** A session whose only custom command is `/wait`, which runs `execute` with its context's signal. */
async function sessionWithCommand(execute: (signal: AbortSignal) => Promise<string | undefined>) {
	const command: CustomCommand = {
		name: "wait",
		description: "Waits for the session to be aborted",
		execute: (_args, ctx) => {
			if (!ctx.signal) throw new Error("the command got no signal");
			return execute(ctx.signal);
		},
	};
	const loaded: LoadedCustomCommand = { path: "wait", resolvedPath: "wait", command, source: "bundled" };
	const sessionManager = SessionManager.inMemory();
	const extensionRunner = await h.extensions(() => {}, sessionManager);
	const errors: ExtensionError[] = [];
	extensionRunner.onError(error => errors.push(error));
	const { session } = h.create({ mock: { responses: [] }, sessionManager, extensionRunner, customCommands: [loaded] });
	return { session, errors };
}

it("ends a running command through its signal when the session is aborted, without reporting an error", async () => {
	const started = Promise.withResolvers<void>();
	const { session, errors } = await sessionWithCommand(async signal => {
		started.resolve();
		// Waits until aborted, rejecting with the abort reason as an MCP request does.
		await untilAborted(signal, () => Promise.withResolvers<never>().promise);
		return "never sent";
	});

	const prompting = session.prompt("/wait");
	await withTimeout(started.promise, 2_000, "the command never started");
	await session.abort();

	await withTimeout(prompting, 2_000, "the command did not end on abort");
	expect(errors).toEqual([]);
});

it("still reports an error a command throws after the abort that is not the abort itself", async () => {
	const started = Promise.withResolvers<void>();
	const { session, errors } = await sessionWithCommand(async signal => {
		started.resolve();
		await untilAborted(signal, () => Promise.withResolvers<never>().promise).catch(() => {});
		throw new Error("cleanup failed");
	});

	const prompting = session.prompt("/wait");
	await withTimeout(started.promise, 2_000, "the command never started");
	await session.abort();

	await withTimeout(prompting, 2_000, "the command did not end on abort");
	expect(errors.map(error => error.error)).toEqual(["cleanup failed"]);
});
