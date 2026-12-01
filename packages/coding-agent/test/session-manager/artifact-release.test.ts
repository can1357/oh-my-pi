import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { ArtifactManager } from "@oh-my-pi/pi-coding-agent/session/artifacts";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";

/** Terminal release: close, then drop the retained entries. */
async function release(manager: SessionManager): Promise<void> {
	await manager.close();
	manager.releaseRetainedEntries();
}

async function expectNoNewSpills(manager: SessionManager): Promise<void> {
	expect(await manager.saveArtifact(`late-${crypto.randomUUID()}`)).toBeUndefined();
	expect(await manager.allocateArtifactPath()).toEqual({});
}

async function readArtifact(manager: SessionManager, id: string | undefined): Promise<string> {
	return Bun.file((await manager.getArtifactPath(id!))!).text();
}

function adopting(dir: TempDir, artifacts: ArtifactManager): SessionManager {
	const manager = SessionManager.inMemory(dir.path());
	manager.adoptArtifactManager(artifacts);
	return manager;
}

describe("SessionManager artifact terminal release", () => {
	it("accepts spills across nonterminal close and branch changes, then drops them after terminal release", async () => {
		using dir = TempDir.createSync("@omp-artifact-release-");
		const manager = SessionManager.inMemory(dir.path());
		const firstEntry = manager.appendMessage({ role: "user", content: "first branch", timestamp: 1 });
		expect(await manager.saveArtifact("first spill")).toBe("0");
		await manager.close();
		manager.appendMessage({ role: "user", content: "second branch", timestamp: 2 });
		manager.branch(firstEntry);
		expect(await manager.saveArtifact("second spill")).toBe("1");
		await release(manager);
		await expectNoNewSpills(manager);
	});

	it("preserves adopted artifacts and their owner when a child is released", async () => {
		using dir = TempDir.createSync("@omp-artifact-release-");
		const shared = new ArtifactManager(path.join(dir.path(), "shared"), null);
		const child = adopting(dir, shared);
		const sibling = adopting(dir, shared);
		const firstId = await child.saveArtifact("completed child output");
		await release(child);
		await expectNoNewSpills(child);
		const secondId = await sibling.saveArtifact("sibling output");
		expect(secondId).not.toBe(firstId);
		expect(await readArtifact(child, firstId)).toBe("completed child output");
		expect(await readArtifact(sibling, secondId)).toBe("sibling output");
		expect(await fs.readdir(shared.dir)).toHaveLength(2);
		await sibling.close();
	});

	it("finishes a disk spill admitted before release", async () => {
		using dir = TempDir.createSync("@omp-artifact-release-");
		const ready = Promise.withResolvers<void>();
		const manager = adopting(dir, new ArtifactManager(path.join(dir.path(), "pending"), null, ready.promise));
		const content = `complete-${"x".repeat(32 * 1024)}`;
		const saving = manager.saveArtifact(content);
		await release(manager);
		ready.resolve();
		expect(await readArtifact(manager, await saving)).toBe(content);
	});

	it("keeps owned disk artifacts readable after release without creating new spills", async () => {
		using dir = TempDir.createSync("@omp-artifact-release-");
		const manager = SessionManager.create(dir.path(), dir.path());
		const id = await manager.saveArtifact("persisted output");
		await release(manager);
		expect(await readArtifact(manager, id)).toBe("persisted output");
		await expectNoNewSpills(manager);
	});
});
