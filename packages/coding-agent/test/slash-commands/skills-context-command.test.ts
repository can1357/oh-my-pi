import { describe, expect, it } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgSkillsManualSkills } from "@oh-my-pi/pi-coding-agent/extensibility/settings";
import { BUILTIN_SKILLS_SLASH_COMMANDS } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-skills";
import type { TuiSlashCommandRuntime } from "@oh-my-pi/pi-coding-agent/slash-commands/types";

describe("/skills context command", () => {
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

	it("hides skills on 'off', lists them again on 'on', and persists '*'", async () => {
		const { settings, calls, statuses, run } = await harness();

		await run("context off");
		expect(cfgSkillsManualSkills.get(settings)).toEqual(["*"]);
		// The listing lives in the system prompt; refreshSkills alone holds the head fold while the
		// prompt cache is warm, so the fold must run right after redisovery in the same command.
		expect(calls).toEqual(["refreshSkillState", "forceHeadFold"]);
		expect(statuses.at(-1)).toContain("Skills in context: off");

		calls.length = 0;
		await run("context on");
		expect(cfgSkillsManualSkills.get(settings)).toEqual([]);
		expect(calls).toEqual(["refreshSkillState", "forceHeadFold"]);
		expect(statuses.at(-1)).toContain("Skills in context: on");
	});

	it("accepts hide/show aliases, keeps user-written patterns, and status mutates nothing", async () => {
		const { settings, calls, statuses, run } = await harness();
		cfgSkillsManualSkills.set(settings, ["legacy-*"]);

		await run("context status");
		expect(statuses.at(-1)).toContain("Skills in context: on");
		expect(calls).toEqual([]);
		expect(cfgSkillsManualSkills.get(settings)).toEqual(["legacy-*"]);

		await run("context hide");
		expect(cfgSkillsManualSkills.get(settings)).toEqual(["legacy-*", "*"]);
		await run("context show");
		expect(cfgSkillsManualSkills.get(settings)).toEqual(["legacy-*"]);
	});

	it("rejects unknown modes", async () => {
		const { statuses, run } = await harness();
		await run("context sideways");
		expect(statuses.at(-1)).toContain("Usage: /skills context [on|off|status]");
	});
});
