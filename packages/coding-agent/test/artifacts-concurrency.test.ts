import { expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import { ArtifactManager } from "@oh-my-pi/pi-coding-agent/session/artifacts";
import { OutputSink } from "@oh-my-pi/pi-coding-agent/tools/streaming-output";
import { spillFileName, TempDir } from "@oh-my-pi/pi-utils";
import { waitFor } from "./fixtures/daemon-harness";

async function read(manager: ArtifactManager, id: string): Promise<string> {
	const file = await manager.getPath(id);
	if (!file) throw new Error(`Missing spill ${id}`);
	return Bun.file(file).text();
}

it.each([[false], [true]])("first-use races keep spill IDs and content distinct (preseeded: %s)", async seeded => {
	using dir = TempDir.createSync("omp-artifacts-");
	const root = dir.join("local");
	const old = seeded ? await new ArtifactManager(root, null).save("old") : undefined;
	const manager = new ArtifactManager(root, null);
	const [a, b] = await Promise.all([manager.save("A"), manager.save("B")]);
	expect(a).not.toBe(b);
	expect(await read(manager, a)).toBe("A");
	expect(await read(manager, b)).toBe("B");
	if (old !== undefined) expect(await read(manager, old)).toBe("old");
});

it("does not clobber a model-written spill name created after scanning", async () => {
	using dir = TempDir.createSync("omp-artifacts-");
	const manager = new ArtifactManager(dir.path(), null);
	const first = await manager.save("first");
	const occupied = String(Number(first) + 1);
	const modelFile = dir.join(spillFileName(occupied));
	await Bun.write(modelFile, "model notes");

	const second = await manager.save("second");
	expect(second).not.toBe(occupied);
	expect(await Bun.file(modelFile).text()).toBe("model notes");
	expect(await read(manager, second)).toBe("second");
});

it.each(["none", "before", "after"] as const)(
	"keeps an open OutputSink spill across a project rename (continuation: %s)",
	async continuation => {
		using dir = TempDir.createSync("omp-open-spill-");
		const manager = new ArtifactManager(dir.join("old", "session"), null);
		const allocation = await manager.allocatePath();
		const sink = new OutputSink({ allocateArtifact: async () => allocation, spillThreshold: 4, artifactMaxBytes: 0 });
		const continueIn = async (project: string) => {
			const root = dir.join(project, "continued");
			await fs.cp(manager.dir, root, { recursive: true });
			manager.adoptContinuation(root, null, Promise.resolve());
		};

		try {
			const prefix = "p".repeat(128 * 1024);
			sink.push(prefix);
			await waitFor(async () => (await fs.stat(allocation.path)).size > 0, "prefix to reach disk");

			if (continuation === "before") await continueIn("old");
			const from = dir.join("old");
			const to = dir.join("new");
			manager.projectMoveWriter.freeze();
			await fs.rename(from, to);
			manager.adoptProjectPaths([{ from, to }]);
			manager.projectMoveWriter.thaw();
			if (continuation === "after") await continueIn("new");

			sink.push("suffix");
			const result = await sink.dump();
			expect(result.artifactError).toBeUndefined();
			if (!result.artifactId) throw new Error("Missing output ID");
			if (continuation === "none") expect(result.artifactId).toBe(allocation.id);
			else expect(result.artifactId).not.toBe(allocation.id);
			expect(await read(manager, result.artifactId)).toBe(`${prefix}suffix`);
		} finally {
			await sink.dispose();
		}
	},
);
