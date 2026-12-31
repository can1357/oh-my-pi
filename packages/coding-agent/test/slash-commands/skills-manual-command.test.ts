import { describe, expect, it } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgSkillsManualSkills } from "@oh-my-pi/pi-coding-agent/extensibility/settings";
import { BUILTIN_SKILLS_SLASH_COMMANDS } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-skills";
import type { TuiSlashCommandRuntime } from "@oh-my-pi/pi-coding-agent/slash-commands/types";

describe("/skills manual command", () => {
	async function harness() {
		const settings = Settings.isolated({});
		const calls: string[] = [];
		const statuses: string[] = [];
		const session = {
			skills: [
				{ name: "alpha", hide: false },
				{ name: "beta", hide: false },
			],
			hiddenSkillNames: new Set<string>(),
			forceHeadFold: async () => {
				calls.push("forceHeadFold");
			},
		};
		const runtime = {
			draftDetached: true,
			ctx: {
				settings,
				session,
				sessionManager: { getCwd: () => process.cwd() },
				showStatus: (message: string) => statuses.push(message),
				showError: (message: string) => statuses.push(`ERROR: ${message}`),
				refreshSkillState: async () => {
					calls.push("refreshSkillState");
				},
			},
		} as unknown as TuiSlashCommandRuntime;
		const command = BUILTIN_SKILLS_SLASH_COMMANDS.find(spec => spec.name === "skills")!;
		const run = async (args: string) => {
			await command.handleTui!({ name: "skills", args, text: `/skills ${args}` }, runtime);
		};
		return { settings, calls, statuses, run };
	}

	it("persists '*' and folds the prompt head when turning on, and removes it on off", async () => {
		const { settings, calls, statuses, run } = await harness();

		await run("manual on");
		expect(cfgSkillsManualSkills.get(settings)).toEqual(["*"]);
		// The listing lives in the system prompt; refreshSkills alone holds the head fold while the
		// prompt cache is warm, so the fold must run right after redisovery in the same command.
		expect(calls).toEqual(["refreshSkillState", "forceHeadFold"]);
		expect(statuses.at(-1)).toContain("Manual-only skills: on");

		calls.length = 0;
		await run("manual off");
		expect(cfgSkillsManualSkills.get(settings)).toEqual([]);
		expect(calls).toEqual(["refreshSkillState", "forceHeadFold"]);
		expect(statuses.at(-1)).toContain("Manual-only skills: off");
	});

	it("keeps user-written manualSkills patterns and status does not mutate anything", async () => {
		const { settings, calls, statuses, run } = await harness();
		cfgSkillsManualSkills.set(settings, ["legacy-*"]);

		await run("manual status");
		expect(statuses.at(-1)).toContain("Manual-only skills: off");
		expect(calls).toEqual([]);
		expect(cfgSkillsManualSkills.get(settings)).toEqual(["legacy-*"]);

		await run("manual on");
		expect(cfgSkillsManualSkills.get(settings)).toEqual(["legacy-*", "*"]);
		await run("manual off");
		expect(cfgSkillsManualSkills.get(settings)).toEqual(["legacy-*"]);
	});
});
