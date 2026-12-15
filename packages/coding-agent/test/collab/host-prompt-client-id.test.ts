/**
 * Contract: a guest may tag a prompt with a `clientId`, and the host stores it as `details.clientId` on the
 * `collab-prompt` message it injects, so the guest can recognize its own prompt in the transcript. The id rides in
 * `details` only: the message content, the part of the prompt the model reads, stays the guest's text. Frames are
 * unvalidated JSON, so anything but a string of 1-128 characters is dropped and the prompt still goes through.
 */
import { afterEach, expect, it } from "bun:test";
import type { CollabFrame } from "@oh-my-pi/pi-coding-agent/collab/protocol";
import { cleanupCollab, hostFixture, startHost } from "../helpers/ucodingagen12";
import { installInMemoryRelay } from "./helpers/in-memory-relay";
import { waitFor } from "./helpers/throttled-host";

afterEach(cleanupCollab);

const LONGEST_ID = "m".repeat(128);

it.each([
	["keeps a 128-character id, the longest allowed", LONGEST_ID, LONGEST_ID],
	["stores nothing when the guest sends no id", undefined, undefined],
	["drops a 129-character id", "x".repeat(129), undefined],
	["drops an empty id", "", undefined],
	["drops an id that is not a string", ["web-msg-42"], undefined],
])("%s", async (_label, clientId, stored) => {
	installInMemoryRelay();
	const { ctx } = hostFixture();
	const prompted: { content: unknown; details: unknown }[] = [];
	ctx.session.promptCustomMessage = async ({ content, details }) => {
		prompted.push({ content, details });
		return true;
	};
	const guest = (await startHost(ctx)).join("panel", true);
	await waitFor(() => guest.frames.some(frame => frame.t === "welcome"), "the guest was never welcomed");

	guest.socket.send({ t: "prompt", text: "hello", clientId } as CollabFrame);
	await waitFor(() => prompted.length > 0, "the host never prompted the session");

	expect(prompted).toEqual([{ content: "hello", details: { from: "panel", clientId: stored } }]);
});
