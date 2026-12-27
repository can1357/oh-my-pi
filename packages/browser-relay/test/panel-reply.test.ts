import { expect, it } from "bun:test";
import { GuestClient } from "@oh-my-pi/collab-web/src/lib/client";
import { COLLAB_PROTO, encodeBase64Url } from "@oh-my-pi/collab-web/src/lib/link";
import type { SessionState } from "@oh-my-pi/pi-wire";
import { replyAfter } from "../extension/panel/session";
import { assistant, entry } from "./helpers/Ubrowserrel1";

const textEntry = (id: string, text: string) => entry(id, assistant([{ type: "text", text }], "stop"));

it("resolves a collab reply when its turn ends, not when the host's run does", async () => {
	const waiting: SessionState = {
		isStreaming: false,
		queuedMessageCount: 0,
		cwd: "/work",
		participants: [],
		runStartedAt: 1,
	};
	const client = new GuestClient(`roomroomroom1234#${encodeBase64Url(new Uint8Array(32))}`, "tester");
	try {
		client.applyFrameForTest({
			t: "welcome",
			proto: COLLAB_PROTO,
			header: { type: "session", id: "s1", timestamp: "2026-01-01T00:00:00Z", cwd: "/work" },
			state: waiting,
			agents: [],
			entryCount: 0,
		});
		const reply = replyAfter(client, 0);
		// The wait itself is not the turn that answers.
		client.applyFrameForTest({ t: "state", state: { ...waiting, queuedMessageCount: 1 } });
		client.applyFrameForTest({ t: "event", event: { type: "agent_start" } });
		client.applyFrameForTest({ t: "entry", entry: textEntry("e1", "the shortcut prompt") });
		client.applyFrameForTest({ t: "event", event: { type: "agent_end", isTerminal: false } });
		client.applyFrameForTest({ t: "state", state: waiting });
		// The background job's result then starts a turn of its own.
		client.applyFrameForTest({ t: "event", event: { type: "agent_start" } });
		client.applyFrameForTest({ t: "entry", entry: textEntry("e2", "The build passed") });
		client.applyFrameForTest({ t: "event", event: { type: "agent_end", isTerminal: true } });
		expect(await reply).toBe("the shortcut prompt");
	} finally {
		client.close();
	}
});
