import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { getManagedSkillsDir, getProjectManagedSkillsDir } from "@oh-my-pi/pi-coding-agent/autolearn/managed-skills";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { resetActiveSkillsForTests, type Skill, setActiveSkills } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import type { HindsightSessionState } from "@oh-my-pi/pi-coding-agent/hindsight/state";
import type { MnemopiSessionState } from "@oh-my-pi/pi-coding-agent/mnemopi/state";
import { createTools, type ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { LearnTool } from "@oh-my-pi/pi-coding-agent/tools/learn";
import { ManageSkillTool } from "@oh-my-pi/pi-coding-agent/tools/manage-skill";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils/dirs";

function makeSession(settingsOverrides: Record<string, unknown> = {}, extra: Partial<ToolSession> = {}): ToolSession {
	return {
		cwd: "/tmp/test",
		hasUI: false,
		skipPythonPreflight: true,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated(settingsOverrides),
		...extra,
	};
}

describe("autolearn tool gating", () => {
	const autolearnTools = new Set(["learn", "manage_skill"]);
	const both = ["learn", "manage_skill"];
	const cases: { name: string; memory?: string; depth?: number; names?: string[]; expected: string[] }[] = [
		{ name: "disabled", expected: [] },
		{ name: "no memory", memory: "off", expected: ["manage_skill"] },
		{ name: "mnemopi", memory: "mnemopi", expected: both },
		{ name: "local", memory: "local", expected: both },
		{ name: "narrow main session", memory: "mnemopi", names: ["read"], expected: both },
		{ name: "narrow without memory", memory: "off", names: ["read"], expected: ["manage_skill"] },
		{ name: "narrow with local memory", memory: "local", names: ["read"], expected: both },
		{ name: "subagent discovery", memory: "mnemopi", depth: 1, expected: [] },
		{ name: "subagent whitelist", memory: "mnemopi", depth: 1, names: ["read"], expected: [] },
		{ name: "explicit subagent tools", memory: "mnemopi", depth: 1, names: both, expected: both },
	];
	it.each(cases)("offers the right tools for $name", async ({ memory, names, depth, expected }) => {
		const settings = memory ? { "autolearn.enabled": true, "memory.backend": memory } : {};
		const tools = await createTools(makeSession(settings, { taskDepth: depth }), names);
		const available = tools
			.filter(tool => autolearnTools.has(tool.name))
			.sort((a, b) => a.name.localeCompare(b.name));
		expect(available.map(tool => tool.name)).toEqual(expected);
		for (const tool of available) expect(tool.loadMode).toBe("essential");
	});
});

function withManagedSkills(resetSkills = false): () => string {
	let home: string;
	let originalAgentDir: string;
	beforeEach(async () => {
		originalAgentDir = getAgentDir();
		home = await fs.mkdtemp(path.join(os.tmpdir(), "omp-autolearn-"));
		spyOn(os, "homedir").mockReturnValue(home);
		setAgentDir(path.join(home, ".omp", "agent"));
	});
	afterEach(async () => {
		spyOn(os, "homedir").mockRestore();
		setAgentDir(originalAgentDir);
		if (resetSkills) resetActiveSkillsForTests();
		await removeWithRetries(home);
	});
	return () => home;
}

describe("manage_skill execute", () => {
	const home = withManagedSkills(true);

	const tool = () => ManageSkillTool.createIf(makeSession({ "autolearn.enabled": true }))!;

	it("create writes the managed SKILL.md; delete removes it", async () => {
		const file = path.join(getManagedSkillsDir(), "demo", "SKILL.md");
		await tool().execute("1", { action: "create", name: "demo", description: "When to demo.", body: "# Demo" });
		expect(await Bun.file(file).exists()).toBe(true);

		await tool().execute("2", { action: "delete", name: "demo" });
		expect(await Bun.file(file).exists()).toBe(false);
	});

	it("rejects create without a body and delete of a missing skill", async () => {
		await expect(tool().execute("3", { action: "create", name: "nobody", description: "d" })).rejects.toThrow(
			/requires/,
		);
		await expect(tool().execute("4", { action: "delete", name: "absent" })).rejects.toThrow(/does not exist/);
	});

	it("schema rejects create/update without description+body but allows delete", () => {
		const schema = tool().parameters;
		expect(schema({ action: "create", name: "x" }) instanceof type.errors).toBe(true);
		expect(schema({ action: "update", name: "x", description: "d" }) instanceof type.errors).toBe(true);
		expect(schema({ action: "create", name: "x", description: "d", body: "b" }) instanceof type.errors).toBe(false);
		expect(schema({ action: "delete", name: "x" }) instanceof type.errors).toBe(false);
	});

	it("refuses to create a managed skill an authored skill of the same name would shadow", async () => {
		const authored: Skill = {
			name: "demo",
			description: "An authored demo skill.",
			filePath: path.join(home(), "authored", "demo", "SKILL.md"),
			baseDir: path.join(home(), "authored", "demo"),
			source: "native:user",
			_source: {
				provider: "native",
				providerName: "Pi",
				path: path.join(home(), "authored", "demo", "SKILL.md"),
				level: "user",
			},
		};
		setActiveSkills([authored]);

		const result = await tool().execute("c", {
			action: "create",
			name: "demo",
			description: "When to demo.",
			body: "# Demo",
		});

		// Reported as an error, not a false "Created".
		expect(result.isError).toBe(true);
		const text = result.content.map(part => (part.type === "text" ? part.text : "")).join("");
		expect(text).toMatch(/authored skill/i);
		expect(text).not.toContain("Created");
		// Nothing was written, so the managed skill can never surface.
		expect(await Bun.file(path.join(getManagedSkillsDir(), "demo", "SKILL.md")).exists()).toBe(false);

		// An authored skill can also shadow a managed copy that already existed.
		const hidden = path.join(getManagedSkillsDir(), "demo", "SKILL.md");
		await Bun.write(hidden, "---\ndescription: Hidden copy.\n---\nManaged content.");
		const fixed = new ManageSkillTool(makeSession({}, { skills: [authored] }));
		await expect(fixed.execute("d", { action: "delete", name: "demo" })).rejects.toThrow(/visible skill/i);
		expect(await Bun.file(hidden).text()).toContain("Managed content.");
	});

	it("scope project writes the session project's store and leaves the global store alone", async () => {
		const cwd = path.join(home(), "work");
		await fs.mkdir(cwd, { recursive: true });
		const projectTool = ManageSkillTool.createIf(makeSession({ "autolearn.enabled": true }, { cwd }))!;
		await projectTool.execute("p1", {
			action: "create",
			name: "local",
			scope: "project",
			description: "Repo-only procedure.",
			body: "# Local",
		});
		expect(await Bun.file(path.join(getProjectManagedSkillsDir(cwd), "local", "SKILL.md")).exists()).toBe(true);
		expect(await Bun.file(path.join(getManagedSkillsDir(), "local", "SKILL.md")).exists()).toBe(false);
		// Explicit scope acts only on that store.
		await expect(projectTool.execute("p2", { action: "delete", name: "local", scope: "global" })).rejects.toThrow(
			/does not exist in the global scope/,
		);
	});

	it("unscoped update/delete target the visible project copy, never a hidden global twin", async () => {
		const cwd = path.join(home(), "work");
		await fs.mkdir(cwd, { recursive: true });
		const t = ManageSkillTool.createIf(makeSession({ "autolearn.enabled": true }, { cwd }))!;
		const globalFile = path.join(getManagedSkillsDir(), "dup", "SKILL.md");
		const projectFile = path.join(getProjectManagedSkillsDir(cwd), "dup", "SKILL.md");
		await t.execute("g", { action: "create", name: "dup", description: "Global.", body: "# global" });
		await t.execute("p", { action: "create", name: "dup", scope: "project", description: "Proj.", body: "# p" });

		await t.execute("u", { action: "update", name: "dup", description: "Proj v2.", body: "# edited" });
		expect(await Bun.file(projectFile).text()).toContain("# edited");
		expect(await Bun.file(globalFile).text()).not.toContain("# edited");

		await t.execute("d", { action: "delete", name: "dup" });
		expect(await Bun.file(projectFile).exists()).toBe(false);
		expect(await Bun.file(globalFile).exists()).toBe(true);
		// With no project copy left, an unscoped update reaches the global skill.
		await t.execute("u2", { action: "update", name: "dup", description: "Global v2.", body: "# global2" });
		expect(await Bun.file(globalFile).text()).toContain("# global2");
	});

	it("refuses unscoped edits to an ignored skill but lets a manual skill remain addressable", async () => {
		const session = makeSession(
			{ "skills.ignoredSkills": ["private-*"], "skills.manualSkills": ["manual-*"] },
			{ cwd: home(), skillRediscoveryHost: () => ({ skills: [], refreshSkills: async () => [] }) },
		);
		const t = new ManageSkillTool(session);
		for (const name of ["private-recipe", "manual-recipe"]) {
			await t.execute("c", { action: "create", scope: "global", name, description: "Recipe.", body: "original" });
		}
		await expect(t.execute("d", { action: "delete", name: "private-recipe" })).rejects.toThrow(
			/visible managed skill/i,
		);
		const ignoredFile = Bun.file(path.join(getManagedSkillsDir(), "private-recipe", "SKILL.md"));
		expect(await ignoredFile.text()).toContain("original");
		await t.execute("u", { action: "update", name: "manual-recipe", description: "Manual.", body: "updated" });
		expect(await Bun.file(path.join(getManagedSkillsDir(), "manual-recipe", "SKILL.md")).text()).toContain("updated");
		// An embedder's fixed list is authoritative even when the on-disk skill matches default settings.
		const fixed = new ManageSkillTool(makeSession({}, { cwd: home(), skills: [] }));
		await expect(fixed.execute("d", { action: "delete", name: "manual-recipe" })).rejects.toThrow(
			/visible managed skill/i,
		);
	});

	it("does not let a later explicit global delete overtake an unscoped update", async () => {
		const t = tool();
		await t.execute("c", { action: "create", name: "ordered", description: "Original.", body: "old" });
		const [updated, deleted] = await Promise.all([
			t.execute("u", { action: "update", name: "ordered", description: "Updated.", body: "new" }),
			t.execute("d", { action: "delete", name: "ordered", scope: "global" }),
		]);
		expect(updated.details).toMatchObject({ action: "update", scope: "global" });
		expect(deleted.details).toMatchObject({ action: "delete", scope: "global" });
		expect(await Bun.file(path.join(getManagedSkillsDir(), "ordered", "SKILL.md")).exists()).toBe(false);
	});

	it("an unscoped update ignores a project directory that holds no SKILL.md", async () => {
		const cwd = path.join(home(), "work");
		const t = ManageSkillTool.createIf(makeSession({ "autolearn.enabled": true }, { cwd }))!;
		await t.execute("g", { action: "create", name: "stray", description: "Global.", body: "# global" });
		// e.g. an interrupted project create left an empty directory behind.
		await fs.mkdir(path.join(getProjectManagedSkillsDir(cwd), "stray"), { recursive: true });
		await t.execute("u", { action: "update", name: "stray", description: "Global v2.", body: "# global2" });
		expect(await Bun.file(path.join(getManagedSkillsDir(), "stray", "SKILL.md")).text()).toContain("# global2");
	});
});

describe("learn execute", () => {
	const home = withManagedSkills();
	let remembered: string[];
	beforeEach(() => {
		remembered = [];
	});

	function learnSession(
		onRemember = (memory: string) => {
			remembered.push(memory);
			return "mem-id";
		},
		cwd = "/tmp/test",
	): ToolSession {
		const fakeState = {
			sessionId: "sess-1",
			session: { sessionManager: { getCwd: () => "/tmp/work" } },
			rememberScoped: onRemember,
		};
		return makeSession(
			{ "autolearn.enabled": true, "memory.backend": "mnemopi" },
			{ cwd, getMnemopiSessionState: () => fakeState as unknown as MnemopiSessionState },
		);
	}

	const skill = { action: "create", name: "worker-host", description: "Debug stderr", body: "# Host" } as const;
	const lesson = { memory: "Inspect stderr on the host.", skill };
	const skillFile = (name: string) => Bun.file(path.join(getManagedSkillsDir(), name, "SKILL.md"));

	it("stores a lesson to memory without writing a skill when no skill payload", async () => {
		await new LearnTool(learnSession()).execute("1", { memory: "Prefer Bun.file over readFileSync." });
		expect(remembered).toEqual(["Prefer Bun.file over readFileSync."]);
		// No managed skills written.
		expect(await fs.readdir(getManagedSkillsDir()).catch(() => [])).toHaveLength(0);
	});

	it("also mints a managed skill when skill payload is supplied", async () => {
		const result = await new LearnTool(learnSession()).execute("l2", lesson);
		expect(remembered).toEqual([lesson.memory]);
		expect(await skillFile(skill.name).exists()).toBe(true);
		expect(result.details).toEqual({ skill: skill.name, action: "create", scope: "global" });
	});

	it("reports both committed writes when refreshing session skills fails", async () => {
		const session = learnSession();
		session.refreshSkills = async () => {
			throw new Error("prompt rebuild failed");
		};
		await expect(new LearnTool(session).execute("l-refresh-err", lesson)).rejects.toThrow(
			/Lesson stored\. Created global managed skill "worker-host", but refreshing session skills failed: prompt rebuild failed/,
		);
		expect(remembered).toEqual([lesson.memory]);
		expect(await skillFile(skill.name).exists()).toBe(true);
	});

	it("mints a skill.scope project skill into the session project's store", async () => {
		const cwd = path.join(home(), "work");
		await fs.mkdir(cwd, { recursive: true });
		await new LearnTool(learnSession(undefined, cwd)).execute("2p", {
			memory: "Deploy through the staging gate.",
			skill: {
				action: "create",
				name: "staging-gate",
				scope: "project",
				description: "Deploy via staging.",
				body: "# Staging",
			},
		});
		expect(await Bun.file(path.join(getProjectManagedSkillsDir(cwd), "staging-gate", "SKILL.md")).exists()).toBe(
			true,
		);
		expect(await Bun.file(path.join(getManagedSkillsDir(), "staging-gate", "SKILL.md")).exists()).toBe(false);
	});

	it("reports the stored lesson when resolving an unscoped skill update fails", async () => {
		const cwd = path.join(home(), "work");
		await fs.mkdir(cwd, { recursive: true });
		const store = getProjectManagedSkillsDir(cwd);
		await fs.mkdir(store, { recursive: true });
		await fs.chmod(store, 0o000); // lstat inside the store fails with EACCES
		try {
			await expect(
				new LearnTool(learnSession(undefined, cwd)).execute("3r", {
					memory: "lesson",
					skill: { action: "update", name: "demo", description: "d", body: "b" },
				}),
			).rejects.toThrow(/Lesson stored, but the managed skill could not be written/);
			expect(remembered).toHaveLength(1);
		} finally {
			await fs.chmod(store, 0o755);
		}
	});

	type QueuedItem = { content: string; context?: string };
	function hindsightSession(queued: QueuedItem[]): ToolSession {
		const state = {
			enqueueRetain: async (_id: string, items: QueuedItem[]) => {
				queued.push(...items);
			},
		};
		return makeSession(
			{ "autolearn.enabled": true, "memory.backend": "hindsight" },
			{
				getHindsightSessionState: () => state as unknown as HindsightSessionState,
			},
		);
	}

	it("reports Hindsight lessons as queued rather than stored", async () => {
		const queued: QueuedItem[] = [];
		const result = await new LearnTool(hindsightSession(queued)).execute("hindsight-1", {
			memory: "Queue this lesson.",
			context: "from review",
		});
		expect(queued.map(({ content, context }) => ({ content, context }))).toEqual([
			{ content: "Queue this lesson.", context: "from review" },
		]);
		expect(result.content[0]).toEqual({ type: "text", text: "Lesson queued for retention." });
	});

	it.each(["mnemopi", "hindsight"])(
		"reports the committed %s memory when the skill name is invalid",
		async backend => {
			const queued: QueuedItem[] = [];
			const tool = new LearnTool(backend === "hindsight" ? hindsightSession(queued) : learnSession());
			const outcome = backend === "hindsight" ? "queued for retention" : "stored";
			await expect(
				tool.execute("partial", { memory: "lesson", skill: { ...skill, name: "../evil" } }),
			).rejects.toThrow(`Lesson ${outcome}, but the managed skill could not be written`);
			expect(backend === "hindsight" ? queued.map(item => item.content) : remembered).toEqual(["lesson"]);
		},
	);

	it("fails the lesson with the write error and skips the skill when the mnemopi write fails", async () => {
		const session = learnSession(() => {
			throw new Error("database or disk is full");
		});
		await expect(
			new LearnTool(session).execute("5", {
				memory: "lesson",
				skill: { action: "create", name: "should-not-exist", description: "d", body: "b" },
			}),
		).rejects.toThrow("Mnemopi did not store the lesson: database or disk is full");
		// A failed lesson must not leave a minted skill behind.
		expect(await Bun.file(path.join(getManagedSkillsDir(), "should-not-exist", "SKILL.md")).exists()).toBe(false);
	});
});
