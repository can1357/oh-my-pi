/**
 * A prompt routed to a registered extension command is admitted (fires
 * `onPromptAdmitted`) once the command resolves, before its handler runs, so an
 * RPC `prompt` ack never waits out the handler's full duration.
 */
import { expect, it } from "bun:test";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { withTimeout } from "@oh-my-pi/pi-utils";
import { useSessionHarness } from "./helpers/agent-session-9";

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
