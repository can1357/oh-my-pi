import { describe, expect, it } from "bun:test";
import type { Rule } from "@oh-my-pi/pi-coding-agent/capability/rule";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

import { cfgTtsrDisabledRules, cfgTtsrEnabled } from "@oh-my-pi/pi-coding-agent/export/ttsr-settings";

const guard: Rule = {
	name: "live-guard",
	path: "/tmp/live-guard.md",
	content: "Never write FORBIDDEN_TOKEN.",
	description: "blocks the forbidden token",
	condition: ["FORBIDDEN_TOKEN"],
	_source: { provider: "native", providerName: "native", path: "/tmp/live-guard.md", level: "user" },
};

/** Lets the coalesced settings watcher run, then waits for the prompt rebuild it queued. */
async function settleSettingWatchers(session: AgentSession): Promise<void> {
	await Promise.resolve();
	await session.runToolRegistryMutation(async () => {});
}

async function withGuardedSession(run: (session: AgentSession, settings: Settings) => Promise<void>): Promise<void> {
	await using kit = new LeanSessionKit("@omp-ttsr-live-", { keys: ["openai"] });
	const settings = Settings.isolated({ "compaction.enabled": false });
	const session = await kit.start({
		settings,
		rules: [guard],
		systemPromptTemplate: "Rulebook:\n{% for rule in rules %}\n{{ rule.description }}\n{% endfor %}",
	});
	await run(session, settings);
}

describe("TTSR settings changed mid-session", () => {
	it("stops and resumes stream matching when ttsr.enabled flips", async () => {
		await withGuardedSession(async (session, settings) => {
			const manager = session.ttsrManager!;
			expect(manager.checkDelta("FORBIDDEN_TOKEN", { source: "text" })).toEqual([guard]);
			manager.resetBuffer();

			cfgTtsrEnabled.set(settings, false);
			expect(manager.hasRules()).toBe(false);
			expect(manager.checkDelta("FORBIDDEN_TOKEN", { source: "text" })).toEqual([]);
			await settleSettingWatchers(session);
			// Disabled TTSR re-buckets the described rule into the rulebook.
			expect(session.systemPrompt.join("\n")).toContain("blocks the forbidden token");

			cfgTtsrEnabled.set(settings, true);
			await settleSettingWatchers(session);
			expect(manager.getRules()).toEqual([guard]);
			expect(manager.checkDelta("FORBIDDEN_TOKEN", { source: "text" })).toEqual([guard]);
		});
	});

	it("drops a rule named in ttsr.disabledRules without a session reset", async () => {
		await withGuardedSession(async (session, settings) => {
			const manager = session.ttsrManager!;
			expect(manager.getRules()).toEqual([guard]);

			cfgTtsrDisabledRules.set(settings, [guard.name]);
			await settleSettingWatchers(session);

			expect(manager.getRules()).toEqual([]);
			expect(manager.checkDelta("FORBIDDEN_TOKEN", { source: "text" })).toEqual([]);
			expect(session.systemPrompt.join("\n")).not.toContain("blocks the forbidden token");
		});
	});
});
