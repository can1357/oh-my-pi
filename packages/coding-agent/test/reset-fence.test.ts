import { expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { withResetFence } from "@oh-my-pi/pi-coding-agent/session/reset-fence";
import { TempDir } from "@oh-my-pi/pi-utils";

it("returns a spent reset when the marker write after it fails", async () => {
	using tempDir = TempDir.createSync("@pi-reset-fence-");
	const lockPath = path.join(tempDir.path(), "reset.lock");
	const result = await withResetFence(
		lockPath,
		async () => undefined,
		markedRedeem =>
			markedRedeem(async () => {
				// The provider spent the reset; the marker path then refuses the write.
				await fs.rm(lockPath);
				await fs.mkdir(lockPath);
				return { ok: true, code: "reset" };
			}),
	);
	expect(result?.outcome.code).toBe("reset");
});
