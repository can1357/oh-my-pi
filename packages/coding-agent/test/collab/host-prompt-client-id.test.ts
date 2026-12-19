/**
 * Contract: a guest may tag a prompt with a `clientId`. The host stores it as `details.clientId` on the
 * `collab-prompt` entry it adds to the session, every guest receives that entry with the id, and the model is
 * not sent the id, so a guest can match its own prompt even when the same text is in flight twice. Frames are
 * unvalidated JSON, so anything but a string of 1-128 UTF-16 code units is dropped and the prompt still goes
 * through.
 */
import { afterEach, expect, it } from "bun:test";
import { seal } from "@oh-my-pi/pi-coding-agent/collab/crypto";
import { COLLAB_PROMPT_MESSAGE_TYPE, COLLAB_PROTO, packEnvelope } from "@oh-my-pi/pi-coding-agent/collab/protocol";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { sealText } from "@oh-my-pi/pi-utils/aes-gcm";
import { createTestSession, disposeTestSessions, onDispose } from "../helpers/t-agent-session-7";
import { hostContext } from "../helpers/tcodingagen21";
import { cleanupCollab, hostFixture, startHost, type TestGuest } from "../helpers/ucodingagen12";
import { installInMemoryRelay } from "./helpers/in-memory-relay";
import { waitFor } from "./helpers/throttled-host";

afterEach(async () => {
	await cleanupCollab();
	await disposeTestSessions();
});

/** The `collab-prompt` entries a guest has received, in arrival order. */
const promptEntries = (guest: TestGuest) =>
	guest.frames.flatMap(frame =>
		frame.t === "entry" &&
		frame.entry.type === "custom_message" &&
		frame.entry.customType === COLLAB_PROMPT_MESSAGE_TYPE
			? [frame.entry]
			: [],
	);

it("echoes each id on its own stored entry when the same text is sent twice and the second prompt queues", async () => {
	installInMemoryRelay();
	const firstTurnHeld = Promise.withResolvers<void>();
	const { session, sessionManager, mock } = createTestSession({
		agent: { convertToLlm },
		responses: (async function* () {
			await firstTurnHeld.promise;
			yield { content: ["first reply"] };
			yield { content: ["second reply"] };
		})(),
	});
	// Disposal runs newest first: release a held model call before the session disposes.
	onDispose(() => firstTurnHeld.resolve());
	const ctx = hostContext({ session, sessionManager, updatePendingMessagesDisplay: () => {} });
	const guest = (await startHost(ctx)).join("panel", true);
	await waitFor(() => guest.frames.some(frame => frame.t === "welcome"), "the guest was never welcomed");

	guest.socket.send({ t: "prompt", text: "ping", clientId: "web-msg-1" });
	await waitFor(() => mock.calls.length === 1, "the first turn never reached the model");
	guest.socket.send({ t: "prompt", text: "ping", clientId: "web-msg-2" });
	await waitFor(() => session.queuedMessageCount === 1, "the second prompt was never queued");
	firstTurnHeld.resolve();
	await waitFor(() => promptEntries(guest).length === 2, "the guest never received both stored prompts");
	await session.waitForIdle();

	const entries = promptEntries(guest);
	expect(entries.map(({ content, details }) => ({ content, details }))).toEqual([
		{ content: "ping", details: { from: "panel", clientId: "web-msg-1" } },
		{ content: "ping", details: { from: "panel", clientId: "web-msg-2" } },
	]);
	expect(new Set(entries.map(entry => entry.id)).size).toBe(2);
	// The model reads the guest's text and never the id.
	const sent = JSON.stringify(mock.calls.map(call => call.context.messages));
	expect(sent).toContain("ping");
	expect(sent).not.toContain("web-msg");
});

/** A host whose session only records the `details` it is prompted with. */
async function hostRecordingDetails() {
	installInMemoryRelay();
	const { ctx } = hostFixture();
	const prompted: unknown[] = [];
	ctx.session.promptCustomMessage = async ({ details }) => {
		prompted.push(details);
		return true;
	};
	return { hosted: await startHost(ctx), prompted };
}

it.each([
	["keeps a 128-character id, the longest allowed", "m".repeat(128), "m".repeat(128)],
	["drops a 129-character id", "x".repeat(129), undefined],
	["drops 65 emoji, which are 130 UTF-16 code units", "😀".repeat(65), undefined],
	["drops an empty id", "", undefined],
	["stores nothing when the guest sends no id", undefined, undefined],
])("%s", async (_label, clientId, stored) => {
	const { hosted, prompted } = await hostRecordingDetails();
	const guest = hosted.join("panel", true);
	await waitFor(() => guest.frames.some(frame => frame.t === "welcome"), "the guest was never welcomed");

	guest.socket.send({ t: "prompt", text: "hello", clientId });
	await waitFor(() => prompted.length > 0, "the host never prompted the session");

	expect(prompted).toEqual([{ from: "panel", clientId: stored }]);
});

it("drops an id that is not a string when it arrives as raw JSON", async () => {
	const { hosted, prompted } = await hostRecordingDetails();
	const sender = new WebSocket(`${hosted.parsed.wsUrl}?role=guest`);
	const opened = Promise.withResolvers<void>();
	sender.onopen = () => opened.resolve();
	await opened.promise;

	sender.send(
		packEnvelope(
			0,
			await seal(hosted.key, { t: "hello", proto: COLLAB_PROTO, name: "raw", writeToken: hosted.writeToken }),
		),
	);
	// A frame no typed client can build: the id is an array, which has a `length` too.
	const prompt = JSON.stringify({ t: "prompt", text: "hello", clientId: ["web-msg-42"] });
	sender.send(packEnvelope(0, await sealText(hosted.key, prompt)));
	await waitFor(() => prompted.length > 0, "the host never prompted the session");
	sender.close();

	expect(prompted).toEqual([{ from: "raw" }]);
});
