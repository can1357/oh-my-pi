import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { validateAgentCacheRetentionOverrides as validate } from "@oh-my-pi/pi-coding-agent/config/cache-retention";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { FileEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { extractSessionInit } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { cfgProvidersCacheRetention as retention } from "@oh-my-pi/pi-coding-agent/session/settings";
import { cacheRetentionSettings, createSubagentSettings } from "@oh-my-pi/pi-coding-agent/task/executor";
import { cfgTaskAgentCacheRetentionOverrides as agentOverrides } from "@oh-my-pi/pi-coding-agent/task/settings";

const OVERRIDES = "task.agentCacheRetentionOverrides";

describe(OVERRIDES, () => {
	it("keeps exact agent names mapped to a providers.cacheRetention value", () => {
		expect(validate(null)).toEqual({});
		expect(validate({ "reviewer-a": "short", scout: "none", main: "auto", "long-runner": "long" })).toEqual({
			"reviewer-a": "short",
			scout: "none",
			main: "auto",
			"long-runner": "long",
		});
	});

	it("rejects malformed maps and entries with the offending setting path", () => {
		for (const map of ["reviewer-a: short", [], 5]) expect(() => validate(map)).toThrow(`Invalid ${OVERRIDES}:`);
		for (const reviewer of ["5m", "Short", 300, null, ["short"]]) {
			expect(() => validate({ reviewer })).toThrow(`${OVERRIDES}.reviewer`);
		}
	});

	it("rejects a malformed value on settings load", async () => {
		const agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-cache-retention-"));
		try {
			await Bun.write(
				path.join(agentDir, "config.yml"),
				JSON.stringify({ task: { agentCacheRetentionOverrides: { reviewer: "1h" } } }),
			);
			await expect(Settings.loadReadOnly({ agentDir, cwd: agentDir })).rejects.toThrow(OVERRIDES);
			await Bun.write(
				path.join(agentDir, "config.yml"),
				JSON.stringify({ task: { agentCacheRetentionOverrides: { reviewer: "short" } } }),
			);
			const settings = await Settings.loadReadOnly({ agentDir, cwd: agentDir });
			expect(validate(agentOverrides.get(settings))).toEqual({ reviewer: "short" });
		} finally {
			await fs.rm(agentDir, { recursive: true, force: true });
		}
	});

	it("applies an entry to the named child only; that child's own children resolve against the root", () => {
		const root = Settings.isolated({ "providers.cacheRetention": "long" });
		const reviewer = createSubagentSettings(root, cacheRetentionSettings("short"));
		expect(retention.get(reviewer)).toBe("short");
		// The parent session keeps its own retention.
		expect(retention.get(root)).toBe("long");
		// A child of the overridden agent without its own entry is back on the root value...
		expect(retention.get(createSubagentSettings(reviewer))).toBe("long");
		// ...and an entry of its own still wins there.
		expect(retention.get(createSubagentSettings(reviewer, cacheRetentionSettings("none")))).toBe("none");
		// Children of a root without an entry keep reading the root live.
		const plain = createSubagentSettings(root);
		retention.override(root, "short");
		expect(retention.get(root)).toBe("short");
		expect(retention.get(plain)).toBe("short");
		expect(cacheRetentionSettings(undefined)).toBeUndefined();
	});

	it("reads a child's entry back from its session contract for a cold revive", () => {
		const init = (extra: object) =>
			extractSessionInit([
				{
					type: "session_init",
					id: "i",
					parentId: null,
					timestamp: "",
					systemPrompt: "s",
					task: "t",
					tools: [],
					...extra,
				},
			] as unknown as FileEntry[]);
		expect(init({ cacheRetention: "short" })?.cacheRetention).toBe("short");
		expect(init({})).not.toHaveProperty("cacheRetention");
	});
});
