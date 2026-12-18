import { afterEach, expect, it } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { cleanupCollab, hostFixture, startHost } from "../helpers/ucodingagen12";
import { installInMemoryRelay } from "./helpers/in-memory-relay";
import { waitFor } from "./helpers/throttled-host";

afterEach(cleanupCollab);

it("keeps the pre-discard conversation connected on a guest snapshot", async () => {
	installInMemoryRelay();
	const manager = SessionManager.inMemory();
	const priorId = manager.appendMessage({ role: "user", content: "prior", timestamp: Date.now() });
	const discardedId = manager.appendMessage({
		role: "assistant",
		content: [],
		stopReason: "stop",
		timestamp: Date.now(),
	} as unknown as AssistantMessage);
	await manager.discardEntryDurably(discardedId);
	const markerId = manager.getBranch().at(-1)!.id;
	const reminderId = manager.appendMessage({ role: "developer", content: "retry", timestamp: Date.now() });

	const { ctx } = hostFixture();
	Object.assign(ctx, { sessionManager: manager });
	const guest = (await startHost(ctx)).join("replication test");
	await waitFor(() => guest.frames.some(frame => frame.t === "snapshot-chunk" && frame.final), "no snapshot");

	const replica = SessionManager.inMemory();
	for (const frame of guest.frames) {
		if (frame.t === "snapshot-chunk") for (const entry of frame.entries) replica.ingestReplicatedEntry(entry);
	}
	expect(replica.getBranch().map(entry => entry.id)).toEqual([priorId, markerId, reminderId]);
	expect(markerId).not.toBe(discardedId);
});
