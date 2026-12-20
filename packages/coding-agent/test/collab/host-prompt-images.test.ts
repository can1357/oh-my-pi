/**
 * Contract: a guest prompt's images reach the agent. The side panel attaches screenshots and region crops to
 * collab prompts; the host must hand them to the session alongside the text, not just the text.
 */
import { afterEach, expect, it } from "bun:test";
import type { ImageContent } from "@oh-my-pi/pi-wire";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { refuseFirstPreparation } from "../../../agent/test/helpers";
import { createModeHarness } from "../helpers/tcodingagen19";
import { joinWelcomed, runDeferred, startHost as startRealHost } from "../helpers/tcodingagen21";
import { hold, recordedUserMessages } from "../helpers/queued-message-fixtures";
import { cleanupCollab, hostFixture, startHost } from "../helpers/ucodingagen12";
import { installInMemoryRelay } from "./helpers/in-memory-relay";
import { waitFor } from "./helpers/throttled-host";

afterEach(cleanupCollab);

it("prompts the session with the guest's text and images", async () => {
	installInMemoryRelay();
	const { ctx } = hostFixture();
	const prompted: unknown[] = [];
	ctx.session.promptCustomMessage = async message => {
		prompted.push(message.content);
		return true;
	};
	const guest = (await startHost(ctx)).join("panel", true);
	await waitFor(() => guest.frames.some(frame => frame.t === "welcome"), "the guest was never welcomed");

	const image: ImageContent = { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" };
	guest.socket.send({ t: "prompt", text: "what is on this page?", images: [image] });
	await waitFor(() => prompted.length > 0, "the host never prompted the session");
	expect(prompted).toEqual([[{ type: "text", text: "what is on this page?" }, image]]);
}, 20_000);

it.each([{ route: "idle" }, { route: "streaming" }])(
	"delivers a writable peer's prompt on the $route route and releases the refused cohort once",
	async ({ route }) => {
		installInMemoryRelay();
		const retained = "refused task before the guest prompt";
		const peerText = "peer prompt with outside authority";
		const wake = hold();
		const mock = createMockModel({
			responses: [{ content: ["seeded"] }, ...(route === "streaming" ? [wake.response] : [])],
			handler: { content: ["answered"] },
		});
		const harness = await createModeHarness({
			agent: { streamFn: mock.stream, convertToLlm },
			setup: ({ authStorage }) => authStorage.keys.setRuntime("anthropic", "test-key"),
			session: () => ({ settings: Settings.isolated({ "compaction.enabled": false, "retry.enabled": false }) }),
			startTerminal: true,
		});
		const { session, mode } = harness;
		let waking: Promise<boolean> | undefined;
		const recorded = Promise.withResolvers<void>();
		const queued = Promise.withResolvers<void>();
		const unsubscribe = session.subscribe(event => {
			if (
				event.type === "message_end" &&
				event.message.role === "custom" &&
				JSON.stringify(event.message.content).includes(peerText)
			)
				recorded.resolve();
			if (
				event.type === "queue_update" &&
				[...event.steering, ...event.followUp].some(text => text.includes(peerText))
			)
				queued.resolve();
		});
		try {
			await session.prompt("seed");
			refuseFirstPreparation(session.agent, new RangeError("queued task refused"));
			await session.followUp(retained);
			await session.waitForIdle();
			const before = session.getSessionStatsWithoutAiu().userMessages;
			const host = await startRealHost(mode);
			const guest = await joinWelcomed(host.link);
			if (route === "streaming") {
				// A host turn runs its own input under the standing refusal, so a run is live when the prompt arrives.
				waking = session.prompt("background wake", {
					synthetic: true,
					attribution: "agent",
					expandPromptTemplates: false,
					hostTurn: true,
				});
				await wake.reached;
			}
			const image: ImageContent = {
				type: "image",
				data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jD3sAAAAASUVORK5CYII=",
				mimeType: "image/png",
			};
			guest.send({ t: "prompt", text: peerText, images: [image] });
			if (route === "streaming") await queued.promise;
			wake.release();
			await recorded.promise;
			await waking;
			await session.waitForIdle();

			expect(recordedUserMessages(session.messages, retained)).toBe(1);
			const delivered = session.messages.filter(
				message => message.role === "custom" && JSON.stringify(message.content).includes(peerText),
			);
			expect(delivered).toHaveLength(1);
			expect(delivered[0]).toMatchObject({ attribution: "user" });
			expect(session.getSessionStatsWithoutAiu().userMessages).toBe(before + 1);
			expect(
				mock.calls.some(call =>
					call.context.messages.some(
						message => Array.isArray(message.content) && message.content.some(part => part.type === "image"),
					),
				),
			).toBe(true);
			await session.followUp("later explicit request");
			await session.waitForIdle();
			expect(recordedUserMessages(session.messages, retained)).toBe(1);
			expect(session.agent.hasQueuedMessages()).toBe(false);
		} finally {
			unsubscribe();
			wake.release();
			await waking;
			await runDeferred();
			await harness.dispose();
		}
	},
);
