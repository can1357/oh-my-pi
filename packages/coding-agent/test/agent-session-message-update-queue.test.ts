import { expect, it } from "bun:test";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { assistantMessage, sonnet, useSessionHarness } from "./helpers/agent-session-9";

const h = useSessionHarness({});

async function setup() {
	const sessionManager = SessionManager.inMemory();
	let api!: ExtensionAPI;
	const extensionRunner = await h.extensions(extensionApi => {
		api = extensionApi;
	}, sessionManager);
	const { agent } = h.create({ sessionManager, extensionRunner });
	const message = assistantMessage(sonnet(), [{ type: "text", text: "x" }]);
	const emit = (delta: string) =>
		agent.emitExternalEvent({
			type: "message_update",
			message,
			assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta, partial: message },
		});
	return { api, emit };
}

it("async message_update handlers finish before the next update starts", async () => {
	const { api, emit } = await setup();
	const firstStarted = Promise.withResolvers<void>();
	const releaseFirst = Promise.withResolvers<void>();
	const secondDone = Promise.withResolvers<void>();
	const order: string[] = [];
	api.on("message_update", async event => {
		if (event.assistantMessageEvent.type !== "text_delta") return;
		const delta = event.assistantMessageEvent.delta;
		order.push(`start:${delta}`);
		if (delta === "A") {
			firstStarted.resolve();
			await releaseFirst.promise;
		}
		order.push(`end:${delta}`);
		if (delta === "B") secondDone.resolve();
	});
	emit("A");
	emit("B");
	await firstStarted.promise;
	expect(order).toEqual(["start:A"]);
	releaseFirst.resolve();
	await secondDone.promise;
	expect(order).toEqual(["start:A", "end:A", "start:B", "end:B"]);
});

it("a failing message_update handler does not block later updates", async () => {
	const { api, emit } = await setup();
	const received: string[] = [];
	api.on("message_update", event => {
		if (event.assistantMessageEvent.type !== "text_delta") return;
		if (event.assistantMessageEvent.delta === "A") throw new Error("expected handler failure");
		received.push(event.assistantMessageEvent.delta);
	});
	emit("A");
	emit("B");
	await Bun.sleep(0);
	expect(received).toEqual(["B"]);
});
