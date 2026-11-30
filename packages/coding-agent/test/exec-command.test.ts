import * as fs from "node:fs";
import { describe, expect, it } from "bun:test";
import { TempDir } from "@oh-my-pi/pi-utils";
import { execCommand } from "../src/exec/exec";

const HANG = ["-e", "setTimeout(() => {}, 30_000)"];

describe("execCommand", () => {
	it.each([["timeout"], ["abort"]])("reports the killed exit code on %s", async mode => {
		const controller = new AbortController();
		const pending = execCommand(
			process.execPath,
			HANG,
			process.cwd(),
			mode === "abort" ? { signal: controller.signal } : { timeout: 50 },
		);
		if (mode === "abort") controller.abort();
		expect(await pending).toMatchObject({ killed: true, code: -1 });
	});

	it("reports cancellation when the child traps SIGTERM and exits zero", async () => {
		using dir = TempDir.createSync("@omp-exec-graceful-");
		const marker = dir.join("ready");
		const watcher = fs.watch(dir.path());
		const ready = Promise.withResolvers<void>();
		watcher.once("change", () => ready.resolve());

		try {
			const controller = new AbortController();
			// The child signals readiness after installing its handler; its timer never fires.
			const script = `process.on("SIGTERM", () => process.exit(0)); await Bun.write(${JSON.stringify(marker)}, "ready"); setTimeout(() => {}, 30_000);`;
			const pending = execCommand(process.execPath, ["-e", script], process.cwd(), { signal: controller.signal });
			await ready.promise;
			controller.abort();
			const result = await pending;
			expect(result.killed).toBe(true);
			expect(result.code).toBe(-1);
		} finally {
			watcher.close();
		}
	});
});
