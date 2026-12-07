import { afterEach, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as fsPromises from "node:fs/promises";
import { ArtifactManager, writeArtifact } from "@oh-my-pi/pi-coding-agent/session/artifacts";
import { TempDir } from "@oh-my-pi/pi-utils";

afterEach(() => vi.restoreAllMocks());

function injectShortWrite() {
	const realWrite = Bun.write.bind(Bun);
	return vi.spyOn(Bun, "write").mockImplementation(async (target, content) => {
		await realWrite(target as string, String(content).slice(0, 3));
		return 3;
	});
}

it("rejects a short write instead of publishing an unreadable spill ID", async () => {
	using dir = TempDir.createSync("@omp-artifact-");
	const manager = new ArtifactManager(dir.path(), null);
	const write = injectShortWrite();
	try {
		await expect(manager.save("complete report")).rejects.toThrow("Artifact write incomplete: wrote 3 of 15 bytes");
	} finally {
		write.mockRestore();
	}
});

it.each([
	["new file", false, false],
	["existing file", true, false],
	["existing file when cleanup also fails", true, true],
])("a short write preserves the destination (%s)", async (_case, seeded, cleanupFails) => {
	using dir = TempDir.createSync("@omp-artifact-");
	const dest = dir.join("Worker.md");
	if (seeded) await writeArtifact(dest, "original valid report");
	const write = injectShortWrite();
	const cleanup = cleanupFails
		? vi.spyOn(fsPromises, "rm").mockRejectedValue(Object.assign(new Error("cleanup denied"), { code: "EPERM" }))
		: undefined;
	try {
		await expect(writeArtifact(dest, "replacement report")).rejects.toThrow("Artifact write incomplete");
		if (seeded) expect(await Bun.file(dest).text()).toBe("original valid report");
		if (!cleanupFails) expect(await fsPromises.readdir(dir.path())).toEqual(seeded ? ["Worker.md"] : []);
	} finally {
		write.mockRestore();
		cleanup?.mockRestore();
	}
});

it("replaces an existing artifact when Windows rejects rename-over-target", async () => {
	using dir = TempDir.createSync("@omp-artifact-");
	const dest = dir.join("Worker.md");
	await writeArtifact(dest, "original report");
	const rename = fs.promises.rename.bind(fs.promises);
	let injected = false;
	vi.spyOn(fs.promises, "rename").mockImplementation(async (source, target) => {
		if (!injected && String(source).includes(".tmp-") && String(target) === dest) {
			injected = true;
			throw Object.assign(new Error("replacement denied"), { code: "EEXIST" });
		}
		await rename(source, target);
	});

	await writeArtifact(dest, "replacement report");

	expect(injected).toBe(true);
	expect(await Bun.file(dest).text()).toBe("replacement report");
	expect(await fsPromises.readdir(dir.path())).toEqual(["Worker.md"]);
});
