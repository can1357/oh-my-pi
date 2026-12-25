import { afterEach, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createSurface, startHost } from "@oh-my-pi/pi-tui";
import { memoryTerminal } from "@oh-my-pi/pi-tui/testing/memory-terminal";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { logger } from "@oh-my-pi/pi-utils";

afterEach(() => {
	vi.restoreAllMocks();
});

it("a warning logged while the UI runs is not written on the thread that reads keys", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-background-log-"));
	const surface = createSurface(() => ({}));
	logger.setTransports({ console: false, file: dir });
	const writeSync = vi.spyOn(fs, "writeSync");
	/** Whether a blocking write carried a record with this message. */
	const blockedOn = (message: string) =>
		writeSync.mock.calls.some(([, data]: unknown[]) =>
			(data instanceof Uint8Array ? Buffer.from(data).toString("utf8") : String(data)).includes(message),
		);
	try {
		const host = await startHost({
			surface,
			theme: () => loadThemeSync("dark"),
			native: false,
			driver: memoryTerminal({ columns: 40, rows: 10 }).options,
		});
		try {
			logger.warn("logged-while-running");
			expect(blockedOn("logged-while-running")).toBe(false);
		} finally {
			await host.stop();
		}
		logger.warn("logged-after-stop");
		expect(blockedOn("logged-after-stop")).toBe(true);
	} finally {
		logger.setTransports({ console: false, file: false });
		surface.dispose();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
