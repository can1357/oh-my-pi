import { expect, it } from "bun:test";
import { Mnemopi } from "@oh-my-pi/pi-mnemopi/core/memory";
import { TempDir } from "@oh-my-pi/pi-utils";
import { owned as closing, environment as env } from "./helpers/Umnemopi1";

it("persists identity, defaults anonymous channels, and filters recall and stats", async () => {
	using _settings = env({ MNEMOPI_NO_EMBEDDINGS: "1" });
	using root = TempDir.createSync();
	const dbPath = root.join("mnemopi.db");
	using ada = closing(
		new Mnemopi({ dbPath, sessionId: "a", authorId: "ada", authorType: "human", channelId: "team-a" }),
	);
	using sarah = closing(
		new Mnemopi({ dbPath, sessionId: "b", authorId: "sarah", authorType: "human", channelId: "team-a" }),
	);
	using ci = closing(
		new Mnemopi({ dbPath, sessionId: "c", authorId: "ci-bot", authorType: "agent", channelId: "team-b" }),
	);
	using anonymous = closing(new Mnemopi({ dbPath, sessionId: "anonymous" }));
	const scope = { scope: "channel" };
	const preference = ada.remember("Dark mode is preferred", scope);
	ada.remember("Release testing starts Thursday", scope);
	sarah.remember("Launch is Friday", scope);
	ci.remember("Deploy succeeded", scope);
	const anon = anonymous.remember("Anonymous session memory");
	const statement = ada.conn.query("SELECT author_id, author_type, channel_id FROM working_memory WHERE id = ?");
	expect(statement.get(preference)).toEqual({ author_id: "ada", author_type: "human", channel_id: "team-a" });
	expect(statement.get(anon)).toEqual({ author_id: null, author_type: null, channel_id: "anonymous" });

	expect((await ada.recall("dark", 5, { authorId: "ada" }))[0]?.author_id).toBe("ada");
	expect(await ada.recall("dark", 5, { authorId: "sarah" })).toEqual([]);
	expect((await ci.recall("deploy", 5, { authorType: "agent" }))[0]?.author_type).toBe("agent");
	expect((await ada.recall("launch", 5, { channelId: "team-a" }))[0]).toMatchObject({
		author_id: "sarah",
		channel_id: "team-a",
	});
	expect((await ada.recall("deploy", 5, { channelId: "team-a" })).map(row => row.channel_id)).not.toContain("team-b");
	expect(ada.beam.getWorkingStats("ada").total).toBe(2);
	expect(ada.beam.getWorkingStats("nobody").total).toBe(0);
	expect(ada.beam.getWorkingStats(null, null, "team-a").total).toBe(3);
});
