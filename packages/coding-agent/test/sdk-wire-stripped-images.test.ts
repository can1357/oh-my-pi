import { afterEach, describe, expect, it, vi } from "bun:test";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { captureFetchBodies, LeanSessionKit } from "./helpers/sdk-lean-session";

const PNG_1X1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

describe("session image replacement on a wire that strips images", () => {
	afterEach(() => vi.restoreAllMocks());

	it("replaces history images with text before the provider transforms run", async () => {
		await using kit = new LeanSessionKit("@pi-wire-stripped-images-", { keys: ["fireworks"] });
		const bodies = captureFetchBodies();
		const sessionManager = SessionManager.inMemory(kit.dir.path());
		sessionManager.appendMessage({
			role: "user",
			content: [
				{ type: "text", text: "earlier screenshot" },
				{ type: "image", data: PNG_1X1, mimeType: "image/png" },
			],
			timestamp: Date.now(),
		});
		const session = await kit.start({
			sessionManager,
			settings: Settings.isolated({ "compaction.enabled": false }),
			// Declares image input; `compat.stripImageInput` drops images on the wire.
			model: getBundledModel("fireworks", "deepseek-v4-flash"),
			taskDepth: 1,
			agentId: "SubAgent",
		});

		await session.sendUserMessage("next");

		const request = bodies.find(body => body.includes("earlier screenshot"));
		// The session's own text-only replacement ran, not the wire's last-resort strip.
		expect(request).toContain("[image omitted: the active model does not support image input]");
		expect(request).not.toContain("model does not support vision");
		expect(request).not.toContain(PNG_1X1);
	});
});
