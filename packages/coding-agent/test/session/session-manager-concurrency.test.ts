import { describe, expect, it, spyOn } from "bun:test";
import { openJournal, skewPathIdentity } from "../fixtures/open-journal";
import * as fs from "node:fs";
import * as path from "node:path";
import { parseSessionContent } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager, SessionMoveRefusedError } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { getSessionsDir, TempDir } from "@oh-my-pi/pi-utils";
import { daemonClient } from "../../src/daemon/client";
import { SESSION_LEASES_KIND } from "../../src/session/move-control";
import { IsolatedDaemon } from "../fixtures/daemon-harness";

class GatedStorage extends FileSessionStorage {
	gate: Promise<void> | undefined;
	entered: PromiseWithResolvers<void> | undefined;

	override openWriter(...args: Parameters<FileSessionStorage["openWriter"]>) {
		const writer = super.openWriter(...args);
		const close = writer.close.bind(writer);
		writer.close = async () => {
			this.entered?.resolve();
			if (this.gate) await this.gate;
			return close();
		};
		return writer;
	}
}

describe("session manager ownership windows", () => {
	it.each(["rewrite", "rename", "move"])(
		"keeps the resumed journal on %s when by-name and handle identities disagree",
		async operation => {
			using dir = TempDir.createSync("omp-resume-identity-");
			const owner = SessionManager.create(dir.path(), dir.path());
			const { file, id } = await openJournal(owner);
			await owner.close();
			using _skew = skewPathIdentity(file);
			const resumed = await SessionManager.open(file, dir.path(), new FileSessionStorage(), {
				suppressBreadcrumb: true,
			});
			const target = dir.join("moved");
			const expected = operation === "move" ? path.join(target, path.basename(file)) : file;
			try {
				if (operation === "move") await resumed.moveTo(target, target);
				else if (operation === "rename") await resumed.setSessionName("New title", "user");
				else await resumed.rewriteEntries();
				resumed.appendMessage({ role: "user", content: "after resume", timestamp: 2 });
				await resumed.flush();
				expect(resumed.getSessionFile()).toBe(expected);
				expect(resumed.getSessionId()).toBe(id);
			} finally {
				await resumed.close();
			}
			const saved = parseSessionContent(await Bun.file(expected).text());
			expect(
				saved.entries.flatMap(entry =>
					entry.type === "message" && entry.message.role === "user" ? [entry.message.content] : [],
				),
			).toEqual(["before", "after resume"]);
			if (operation === "rename") expect(saved.titleSlot?.title).toBe("New title");
		},
	);

	it("releases the session lease after close drains a queued title write", async () => {
		await using daemon = await IsolatedDaemon.running();
		using dir = TempDir.createSync("omp-close-leak-");
		const manager = SessionManager.create(dir.path(), dir.path(), new FileSessionStorage());
		await manager.setSessionName("Initial title", "auto", "initial");
		const { file, id } = await openJournal(manager);

		const title = manager.setSessionName("Renamed", "user", "rename");
		const closing = manager.close();
		await Promise.all([title, closing]);

		const saved = parseSessionContent(await Bun.file(file).text());
		expect(saved.malformedRecords).toBe(0);
		expect(saved.entries.filter(entry => entry.type === "title_change")).toHaveLength(2);
		expect(saved.entries.at(-1)).toMatchObject({ type: "title_change", title: "Renamed" });
		expect(saved.titleSlot?.title).toBe("Renamed");

		const peer = await daemonClient();
		daemon.track(peer.welcome.daemon.pid);
		const claim = { profile: getSessionsDir(), key: `session:${id}` };
		expect(await peer.call(SESSION_LEASES_KIND, "claim", claim)).toBe(true);
		await peer.call(SESSION_LEASES_KIND, "release", claim);
	}, 30_000);

	it("refuses a move when ownership is lost during the drain, before any rename", async () => {
		await using daemon = await IsolatedDaemon.running();
		using dir = TempDir.createSync("omp-move-final-");
		const root = await fs.promises.realpath(dir.path());
		const storage = new GatedStorage();
		const manager = SessionManager.create(root, root, storage);
		try {
			const { file, id, original } = await openJournal(manager);
			const artifacts = manager.getArtifactsDir();
			if (!artifacts) throw new Error("Missing artifacts directory");
			await Bun.write(path.join(artifacts, "1.bash.log"), "tool output");
			const target = path.join(root, "target");
			await fs.promises.mkdir(target);

			const gate = Promise.withResolvers<void>();
			storage.gate = gate.promise;
			storage.entered = Promise.withResolvers<void>();
			const moving = manager.moveTo(target, target);
			await storage.entered.promise;

			const peer = await daemon.restart();
			const claim = { profile: getSessionsDir(), key: `session:${id}` };
			expect(await peer.call(SESSION_LEASES_KIND, "claim", claim)).toBe(true);
			try {
				gate.resolve();
				await expect(moving).rejects.toBeInstanceOf(SessionMoveRefusedError);
				expect(manager.getSessionFile()).toBe(file);
				expect(manager.getCwd()).toBe(root);
				expect(await Bun.file(file).text()).toBe(original);
				expect(await Bun.file(path.join(artifacts, "1.bash.log")).text()).toBe("tool output");
				expect(await fs.promises.readdir(target)).toEqual([]);

				manager.appendMessage({ role: "user", content: "after-the-refused-move", timestamp: 2 });
				manager.flushSync();
				const sibling = manager.getSessionFile();
				if (!sibling) throw new Error("Expected a continuation journal");
				expect(sibling).not.toBe(file);
				expect(await Bun.file(file).text()).toBe(original);
				expect(await Bun.file(sibling).text()).toContain("after-the-refused-move");
			} finally {
				await peer.call(SESSION_LEASES_KIND, "release", claim);
			}
		} finally {
			await manager.close();
		}
	}, 30_000);

	it("writes relocation appends to the source while the drain is gated", async () => {
		await using _daemon = await IsolatedDaemon.running();
		using dir = TempDir.createSync("omp-move-source-");
		const root = await fs.promises.realpath(dir.path());
		const storage = new GatedStorage();
		const manager = SessionManager.create(root, root, storage);
		try {
			const { file } = await openJournal(manager);
			const target = path.join(root, "target");
			await fs.promises.mkdir(target);
			const dest = path.join(target, path.basename(file));
			await Bun.write(dest, "preexisting destination\n");

			const gate = Promise.withResolvers<void>();
			storage.gate = gate.promise;
			storage.entered = Promise.withResolvers<void>();
			const moving = manager.moveTo(target, target);
			await storage.entered.promise;

			manager.appendMessage({ role: "user", content: "during move", timestamp: 2 });
			await manager.flush();
			expect(await Bun.file(file).text()).toContain("during move");
			expect(await Bun.file(dest).text()).toBe("preexisting destination\n");

			gate.resolve();
			await moving;
			const moved = manager.getSessionFile();
			if (!moved) throw new Error("Expected the moved journal");
			const saved = await Bun.file(moved).text();
			expect(saved.match(/during move/g)).toHaveLength(1);
			expect(saved.match(/"before"/g)).toHaveLength(1);
			expect(await Bun.file(dest).text()).toBe(saved);
		} finally {
			await manager.close();
		}
	}, 30_000);

	it("keeps the source recoverable when the daemon restarts during a move drain", async () => {
		await using daemon = await IsolatedDaemon.running();
		using dir = TempDir.createSync("omp-move-restart-");
		const root = await fs.promises.realpath(dir.path());
		const storage = new GatedStorage();
		const manager = SessionManager.create(root, root, storage);
		try {
			const { file, id } = await openJournal(manager);
			const target = path.join(root, "target");
			await fs.promises.mkdir(target);

			const gate = Promise.withResolvers<void>();
			storage.gate = gate.promise;
			storage.entered = Promise.withResolvers<void>();
			const moving = manager.moveTo(target, target);
			await storage.entered.promise;
			await daemon.restart();
			gate.resolve();
			await expect(moving).rejects.toBeInstanceOf(SessionMoveRefusedError);

			storage.gate = undefined;
			manager.appendMessage({ role: "user", content: "still-here", timestamp: 2 });
			manager.flushSync();
			expect(manager.getSessionFile()).toBe(file);
			expect(manager.getSessionId()).toBe(id);
			expect(await Bun.file(file).text()).toContain("still-here");
			expect(storage.listFilesSync(root, "*.jsonl")).toEqual([file]);
		} finally {
			await manager.close();
		}
	}, 30_000);

	it("keeps writing to the destination after the rename when the source path is recreated", async () => {
		await using _daemon = await IsolatedDaemon.running();
		using dir = TempDir.createSync("omp-move-recreated-");
		const root = await fs.promises.realpath(dir.path());
		const manager = SessionManager.create(root, root, new FileSessionStorage());
		try {
			const { file } = await openJournal(manager);
			const artifacts = manager.getArtifactsDir();
			if (!artifacts) throw new Error("Missing artifacts directory");
			await Bun.write(path.join(artifacts, "1.bash.log"), "tool output");
			const target = path.join(root, "target");
			await fs.promises.mkdir(target);
			const dest = path.join(target, path.basename(file));

			const gate = Promise.withResolvers<void>();
			const entered = Promise.withResolvers<void>();
			const rename = fs.promises.rename.bind(fs.promises);
			const spy = spyOn(fs.promises, "rename").mockImplementation((from, to) => {
				if (from === artifacts) {
					entered.resolve();
					return gate.promise.then(() => rename(from, to));
				}
				return rename(from, to);
			});
			try {
				const moving = manager.moveTo(target, target);
				await entered.promise;
				// The journal rename has landed; a foreign journal now reappears
				// at the vacated source path. Appends must still target the destination.
				await Bun.write(file, "recreated source\n");
				manager.appendMessage({ role: "user", content: "after rename", timestamp: 2 });
				await manager.flush();
				expect(await Bun.file(file).text()).toBe("recreated source\n");
				expect(await Bun.file(dest).text()).toContain("after rename");

				gate.resolve();
				await moving;
				const saved = await Bun.file(dest).text();
				expect(saved.match(/after rename/g)).toHaveLength(1);
			} finally {
				gate.resolve();
				spy.mockRestore();
			}
		} finally {
			await manager.close();
		}
	}, 30_000);
});
