import { expect, it } from "bun:test";
import { ArtifactManager } from "@oh-my-pi/pi-coding-agent/session/artifacts";
import { spillFileName, TempDir } from "@oh-my-pi/pi-utils";

async function read(manager: ArtifactManager, id: string): Promise<string> {
	const file = await manager.getPath(id);
	if (!file) throw new Error(`Missing spill ${id}`);
	return Bun.file(file).text();
}

it.each([[false], [true]])("first-use races keep spill IDs and content distinct (preseeded: %s)", async seeded => {
	using dir = TempDir.createSync("@omp-artifacts-");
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
	using dir = TempDir.createSync("@omp-artifacts-");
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
