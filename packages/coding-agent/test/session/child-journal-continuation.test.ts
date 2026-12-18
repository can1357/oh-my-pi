import { expect, it } from "bun:test";
import * as path from "node:path";
import { SESSION_LEASES_KIND } from "@oh-my-pi/pi-coding-agent/session/move-control";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { collectSubSessions } from "@oh-my-pi/pi-coding-agent/session/sub-sessions";
import { getSessionsDir, TempDir } from "@oh-my-pi/pi-utils";
import { IsolatedDaemon } from "../fixtures/daemon-harness";
import { openJournal } from "../fixtures/open-journal";

it.each(["nested", "sibling"])(
	"preserves %s child turns across a contested parent restart",
	async location => {
		await using daemon = await IsolatedDaemon.running();
		using dir = TempDir.createSync("omp-child-journal-");
		const parent = SessionManager.create(dir.path(), dir.path(), new FileSessionStorage());
		const { id, file } = await openJournal(parent);
		const root = parent.getArtifactsDir();
		if (!root) throw new Error("Missing parent directory");
		const childFile = path.join(location === "nested" ? root : `${root}-other`, "Worker.jsonl");
		const child = await SessionManager.open(childFile, dir.path(), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		try {
			child.adoptArtifactManager(parent.getArtifactManager());
			const { original } = await openJournal(child, "early");
			const snapshot = parent.captureState();
			const peer = await daemon.restart();
			const claim = { profile: getSessionsDir(), key: `session:${id}` };
			expect(await peer.call(SESSION_LEASES_KIND, "claim", claim)).toBe(true);
			parent.appendMessage({ role: "user", content: "continue", timestamp: 2 });
			await parent.flush();
			const target = parent.getSessionFile();
			if (!target) throw new Error("Missing continuation");
			expect(target).not.toBe(file);
			child.appendMessage({ role: "user", content: "late", timestamp: 3 });
			await child.flush();
			const sessions = await collectSubSessions(target);
			if (location === "sibling") {
				expect(sessions.Worker).toBeUndefined();
				expect(await Bun.file(childFile).text()).toContain("late");
			} else {
				expect(await Bun.file(childFile).text()).toBe(original);
				expect(
					sessions.Worker?.entries.flatMap(e =>
						e.type === "message" && e.message.role === "user" ? [e.message.content] : [],
					),
				).toEqual(["early", "late"]);
				parent.restoreState(snapshot);
				child.appendMessage({ role: "user", content: "restored", timestamp: 4 });
				await child.flush();
				const restored = await collectSubSessions(file);
				expect(
					restored.Worker?.entries.flatMap(e =>
						e.type === "message" && e.message.role === "user" ? [e.message.content] : [],
					),
				).toEqual(["early", "late", "restored"]);
			}
		} finally {
			await child.close();
			await parent.close();
		}
	},
	30_000,
);
