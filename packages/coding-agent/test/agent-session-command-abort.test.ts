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
import { refusalDisplayRows } from "../../agent/test/helpers";

const h = useSessionHarness();

/** Waits until `signal` aborts, rejecting with its reason as an MCP request does. */
const abortOf = (signal: AbortSignal): Promise<never> =>
	untilAborted(signal, () => Promise.withResolvers<never>().promise);

/**
 * Run `/wait`, a custom command whose body is `body`, abort the session while it runs, and wait for the
 * command to end. Resolves with the errors the session reported for it.
 */
async function abortWhileRunning(body: (signal: AbortSignal) => Promise<string | undefined>): Promise<string[]> {
	const started = Promise.withResolvers<void>();
	const command: CustomCommand = {
		name: "wait",
		description: "Runs until the session is aborted",
		execute: (_args, ctx) => {
			if (!ctx.signal) throw new Error("the command got no signal");
			started.resolve();
			return body(ctx.signal);
		},
	};
	const loaded: LoadedCustomCommand = { path: "wait", resolvedPath: "wait", command, source: "bundled" };
	const sessionManager = SessionManager.inMemory();
	const extensionRunner = await h.extensions(() => {}, sessionManager);
	const errors: ExtensionError[] = [];
	extensionRunner.onError(error => errors.push(error));
	const { session } = h.create({ mock: { responses: [] }, sessionManager, extensionRunner, customCommands: [loaded] });

	const prompting = session.prompt("/wait");
	await withTimeout(started.promise, 2_000, "the command never started");
	await session.abort();
	await withTimeout(prompting, 2_000, "the command did not end on abort");
	return errors.map(error => error.error);
}

it("ends a running command through its signal when the session is aborted, without reporting an error", async () => {
	expect(await abortWhileRunning(abortOf)).toEqual([]);
});

it("still reports an error a command throws after the abort that is not the abort itself", async () => {
	const errors = await abortWhileRunning(async signal => {
		await abortOf(signal).catch(() => {});
		throw new Error("cleanup failed");
	});
	expect(errors).toEqual(["cleanup failed"]);
});

// Failure mode: formatting a custom command failure rejects prompt() instead of reporting and returning handled.
it.each(refusalDisplayRows())("settles a custom command after a %s execute failure", async (_label, failure) => {
	const command: CustomCommand = {
		name: "broken",
		description: "Fails in outside command code",
		execute: async () => {
			throw failure;
		},
	};
	const loaded: LoadedCustomCommand = { path: "broken", resolvedPath: "broken", command, source: "bundled" };
	const sessionManager = SessionManager.inMemory();
	const extensionRunner = await h.extensions(() => {}, sessionManager);
	const errors: string[] = [];
	const unsubscribe = extensionRunner.onError(event => errors.push(event.error));
	const { session, mock } = h.create({
		mock: { responses: [] },
		sessionManager,
		extensionRunner,
		customCommands: [loaded],
	});
	try {
		const outcome = await session.prompt("/broken").then(
			result => ({ result }),
			error => ({ error }),
		);
		expect(outcome).toEqual({ result: false });
		expect(errors).toHaveLength(1);
		expect(typeof errors[0]).toBe("string");
		expect(mock.calls).toHaveLength(0);
	} finally {
		unsubscribe();
	}
});

// The runner-less catch has its own reporting branch, but must return the same handled-command result.
it.each(refusalDisplayRows())(
	"settles a runner-less custom command after a %s execute failure",
	async (_label, failure) => {
		const command: CustomCommand = {
			name: "broken",
			description: "Fails without an extension runner",
			execute: async () => {
				throw failure;
			},
		};
		const { session, mock } = h.create({
			mock: { responses: [] },
			customCommands: [{ path: "broken", resolvedPath: "broken", command, source: "bundled" }],
		});
		const outcome = await session.prompt("/broken").then(
			result => ({ result }),
			error => ({ error }),
		);
		expect(outcome).toEqual({ result: false });
		expect(mock.calls).toHaveLength(0);
	},
);
