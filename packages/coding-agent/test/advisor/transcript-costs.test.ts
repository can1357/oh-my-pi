import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { loadAdvisorTranscriptCosts } from "@oh-my-pi/pi-coding-agent/advisor/transcript-costs";
import { logger, removeWithRetries } from "@oh-my-pi/pi-utils";

const canDenyReads = process.platform !== "win32" && process.getuid?.() !== 0;

let dir: string;
let sessionFile: string;

beforeEach(async () => {
	dir = await fs.mkdtemp(path.join(os.tmpdir(), "advisor-costs-"));
	sessionFile = path.join(dir, "sess.jsonl");
});

afterEach(async () => {
	vi.restoreAllMocks();
	await removeWithRetries(dir);
});

describe("loadAdvisorTranscriptCosts directory read", () => {
	it.skipIf(!canDenyReads)("warns about an unreadable transcript directory and still takes its snapshot", async () => {
		const directory = path.join(dir, "sess");
		await fs.mkdir(directory);
		await fs.chmod(directory, 0o000);
		const warn = vi.spyOn(logger, "warn");
		const onSnapshot = vi.fn();
		try {
			const costs = await loadAdvisorTranscriptCosts(sessionFile, { onSnapshot });
			expect(costs.size).toBe(0);
			expect(onSnapshot).toHaveBeenCalledTimes(1);
			expect(warn).toHaveBeenCalledWith(
				"Failed to read advisor transcript directory",
				expect.objectContaining({ directory }),
			);
		} finally {
			await fs.chmod(directory, 0o755);
		}
	});

	it("stays quiet when the transcript directory does not exist", async () => {
		const warn = vi.spyOn(logger, "warn");
		const onSnapshot = vi.fn();
		const costs = await loadAdvisorTranscriptCosts(sessionFile, { onSnapshot });
		expect(costs.size).toBe(0);
		expect(onSnapshot).toHaveBeenCalledTimes(1);
		expect(warn).not.toHaveBeenCalled();
	});
});
