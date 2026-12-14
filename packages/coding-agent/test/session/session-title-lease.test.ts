import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { TITLE_CHANGE_ENTRY_TYPE } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { parseSessionContent } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager, type SessionPersistenceNotice } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { closeDaemonClient, daemonClient } from "../../src/daemon/client";
import { IsolatedDaemon, waitFor } from "../fixtures/daemon-harness";
import { useTempAgentDir } from "../helpers/session-dirs-3";

class PausedTitleStorage extends FileSessionStorage {
	readonly paused = Promise.withResolvers<void>();
	readonly resume = Promise.withResolvers<void>();

	constructor(readonly pauseAt: "before append" | "after append") {
		super();
	}

	override openWriter(...args: Parameters<FileSessionStorage["openWriter"]>) {
		const writer = super.openWriter(...args);
		const holdAcknowledgement = () => {
			this.paused.resolve();
			return this.resume.promise;
		};
		if (this.pauseAt === "before append") {
			const flush = writer.flush.bind(writer);
			writer.flush = () => flush().then(holdAcknowledgement);
		} else {
			const append = writer.append.bind(writer);
			writer.append = line => append(line).then(holdAcknowledgement);
		}
		return writer;
	}
}

describe("queued session titles across lease loss", () => {
	const dirs = useTempAgentDir("omp-title-lease-");

	it.each(["before append", "after append"] as const)(
		"preserves the replacement journal and continues the title once when ownership is lost %s",
		async pauseAt => {
			await using daemon = await IsolatedDaemon.running();
			const storage = new PausedTitleStorage(pauseAt);
			const manager = SessionManager.create(dirs.cwd, undefined, storage);
			try {
				await manager.setSessionName("Initial title", "auto", "initial");
				await manager.ensureOnDisk();
				const file = manager.getSessionFile();
				if (!file) throw new Error("Expected a session journal");
				const id = manager.getSessionId();
				const turnId = manager.appendMessage({ role: "user", content: "our turn", timestamp: 1 });
				const original = await Bun.file(file).text();
				const foreign = SessionManager.createEmptySessionFile(dirs.cwd);
				const replacement = await Bun.file(foreign).text();
				const notices: SessionPersistenceNotice[] = [];
				manager.onPersistenceNotice(notice => notices.push(notice));
				const change = {
					type: TITLE_CHANGE_ENTRY_TYPE,
					parentId: turnId,
					title: "Our rename",
					previousTitle: "Initial title",
					source: "user",
					trigger: "rename",
				};

				const flush = pauseAt === "before append" ? manager.flush() : undefined;
				const pending = Promise.all([flush, manager.setSessionName("Our rename", "user", "rename")]);
				try {
					await Promise.race([storage.paused.promise, pending]);
					const inFlight = await Bun.file(file).text();
					if (pauseAt === "before append") {
						expect(inFlight).toBe(original);
					} else {
						expect(inFlight.startsWith(original)).toBe(true);
						expect(parseSessionContent(inFlight).entries.at(-1)).toMatchObject(change);
					}

					process.kill((await daemonClient()).welcome.daemon.pid, "SIGKILL");
					await waitFor(() => storage.isSessionClaimLost(id), "session lease loss");
					await closeDaemonClient();
					await fs.rename(foreign, file);
					daemon.track((await daemonClient()).welcome.daemon.pid);
				} finally {
					storage.resume.resolve();
					await pending;
				}

				expect(await Bun.file(file).text()).toBe(replacement);
				const sibling = manager.getSessionFile();
				if (!sibling) throw new Error("Expected a continuation journal");
				expect(sibling).not.toBe(file);
				expect(path.dirname(sibling)).toBe(path.dirname(file));
				expect(manager.getSessionId()).not.toBe(id);
				expect(notices).toEqual([{ reason: "lease-lost", from: file, to: sibling }]);
				const saved = parseSessionContent(await Bun.file(sibling).text());
				expect(saved.malformedRecords).toBe(0);
				expect(saved.entries).toEqual([
					expect.objectContaining({ type: "session", id: manager.getSessionId(), continuationOf: id }),
					...parseSessionContent(original).entries.slice(1),
					expect.objectContaining(change),
				]);
				expect(saved.titleSlot?.title).toBe("Our rename");
				expect(saved.titleSlot?.source).toBe("user");
				expect(saved.titleSlot?.updatedAt).toBe(saved.entries.at(-1)?.timestamp);
			} finally {
				await manager.close();
			}
		},
		30_000,
	);
});
