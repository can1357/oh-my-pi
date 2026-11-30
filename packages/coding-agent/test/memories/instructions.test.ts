import { expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { buildMemoryToolDeveloperInstructions, getMemoryRoot } from "@oh-my-pi/pi-coding-agent/memories";
import { removeWithRetries } from "@oh-my-pi/pi-utils";

it("memory tool instructions use memory:// URLs and do not expose raw memory root paths", async () => {
	const agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "memory-instructions-"));
	try {
		const settings = Settings.isolated({ "memories.enabled": true });
		const memoryRoot = getMemoryRoot(agentDir, settings.getCwd());
		await Bun.write(path.join(memoryRoot, "memory_summary.md"), "Use structured retries for flaky network calls.");
		const instructions = await buildMemoryToolDeveloperInstructions(agentDir, settings.getCwd(), settings);
		expect(instructions).toContain("memory://root/memory_summary.md");
		expect(instructions).toContain("memory://root/skills/<name>/SKILL.md");
		expect(instructions).not.toContain(memoryRoot);
	} finally {
		await removeWithRetries(agentDir);
	}
});
