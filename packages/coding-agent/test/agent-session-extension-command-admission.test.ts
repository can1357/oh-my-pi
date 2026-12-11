/**
 * A prompt routed to a registered extension command is admitted (fires
 * `onPromptAdmitted`) once the command resolves, before its handler runs, so an
 * RPC `prompt` ack never waits out the handler's full duration.
 */
import { expect, it } from "bun:test";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { withTimeout } from "@oh-my-pi/pi-utils";
import { useSessionHarness } from "./helpers/agent-session-9";
import { refusalDisplayRows } from "../../agent/test/helpers";

const h = useSessionHarness();

it("fires onPromptAdmitted once the command is routed, before its handler runs", async () => {
	const order: string[] = [];
	const handlerEntered = Promise.withResolvers<void>();
	const releaseHandler = Promise.withResolvers<void>();
	const sessionManager = SessionManager.inMemory();
	const extensionRunner = await h.extensions(pi => {
		pi.registerCommand("slow", {
			handler: async () => {
				order.push("handler-entered");
				handlerEntered.resolve();
				await releaseHandler.promise;
				order.push("handler-done");
			},
		});
	}, sessionManager);
	const { session } = h.create({ mock: { responses: [] }, sessionManager, extensionRunner });

	const promptPromise = session.prompt("/slow", { onPromptAdmitted: () => order.push("admitted") });

	await withTimeout(handlerEntered.promise, 2_000, "Extension command handler never started");
	expect(order).toEqual(["admitted", "handler-entered"]);
	releaseHandler.resolve();
	expect(await promptPromise).toBe(false);
	expect(order).toEqual(["admitted", "handler-entered", "handler-done"]);
});

// Failure mode: converting a command's thrown value rejects the prompt instead of returning the failed-command result.
it.each(refusalDisplayRows())(
	"settles a failed extension command after a %s handler failure",
	async (_label, failure) => {
		const sessionManager = SessionManager.inMemory();
		const extensionRunner = await h.extensions(pi => {
			pi.registerCommand("broken", {
				handler: async () => {
					throw failure;
				},
			});
		}, sessionManager);
		const errors: string[] = [];
		const unsubscribe = extensionRunner.onError(event => errors.push(event.error));
		const { session, mock } = h.create({ mock: { responses: [] }, sessionManager, extensionRunner });
		try {
			const outcome = await session.prompt("/broken").then(
				result => ({ result }),
				error => ({ error }),
			);
			// The catch must still return "failed": no model turn and no rejection escape to the prompt's caller.
			expect(outcome).toEqual({ result: false });
			expect(errors).toHaveLength(1);
			expect(typeof errors[0]).toBe("string");
			expect(mock.calls).toHaveLength(0);
		} finally {
			unsubscribe();
		}
	},
);

// Failure mode: a stop hook's error listener throws an unprintable value, and maintenance cannot publish its notice or end.
it.each(refusalDisplayRows())(
	"publishes the maintenance notice and ends the run after a %s error listener failure",
	async (_label, failure) => {
		const sessionManager = SessionManager.inMemory();
		const extensionRunner = await h.extensions(pi => {
			pi.on("session_stop", () => {
				throw new Error("stop handler failed");
			});
		}, sessionManager);
		const unsubscribe = extensionRunner.onError(() => {
			throw failure;
		});
		const { session } = h.create({ sessionManager, extensionRunner });
		const notices: string[] = [];
		const detach = session.subscribe(event => {
			if (event.type === "notice" && event.source === "agent-end") notices.push(event.message);
		});
		try {
			await session.prompt("Complete this turn.");
			await session.waitForIdle();
			expect(notices).toHaveLength(1);
			expect(notices[0]).toContain("Post-turn maintenance failed:");
			expect(session.isRunActive).toBe(false);
		} finally {
			detach();
			unsubscribe();
		}
	},
);
