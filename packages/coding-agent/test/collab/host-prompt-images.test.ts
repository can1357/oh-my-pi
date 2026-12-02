/**
 * Contract: a guest prompt's images reach the agent. The side panel attaches screenshots and region crops to
 * collab prompts; the host must hand them to the session alongside the text, not just the text.
 */
import { afterEach, expect, it } from "bun:test";
import type { ImageContent } from "@oh-my-pi/pi-wire";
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
