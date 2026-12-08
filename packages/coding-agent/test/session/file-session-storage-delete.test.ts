import { expect, it } from "bun:test";
import * as path from "node:path";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";

it("deleteSessionWithArtifacts removes the session's own .bak siblings so the picker cannot resurrect it (#11499)", async () => {
	await using dir = await TempDir.create("@omp-delete-bak-");
	const sessionPath = path.join(dir.path(), "2026-09-21T00-00-00-000Z_abc123.jsonl");
	const ownBak = `${sessionPath}.999.bak`;
	const otherBak = path.join(dir.path(), "other.jsonl.111.bak");
	for (const file of [sessionPath, ownBak, otherBak]) await Bun.write(file, "x");

	await new FileSessionStorage().deleteSessionWithArtifacts(sessionPath);

	expect(await Bun.file(sessionPath).exists()).toBe(false);
	expect(await Bun.file(ownBak).exists()).toBe(false);
	expect(await Bun.file(otherBak).exists()).toBe(true);
});
