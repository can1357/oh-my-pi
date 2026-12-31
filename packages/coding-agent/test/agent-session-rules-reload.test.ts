/**
 * `RULES.md` is a sticky always-apply rule rendered into the system prompt. Creating or editing it while omp
 * runs and then resetting the context (`/clear`) or starting a new session (`/new`) MUST make the next prompt
 * observe the current file, not the rule set frozen at session creation (issue #10940).
 */
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { getConfigRootDir, setAgentDir } from "@oh-my-pi/pi-utils";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

/** Kit whose sessions discover rules from disk (`rules` left unset). */
const newKit = () => new LeanSessionKit("pi-rules-reload-", { keys: ["openai"] });

/**
 * Points the process-global agent dir (where user-scope `RULES.md` resolves, not `agentDir`) at `dir` until
 * disposed. Disposal also releases the shared `<agent-dir>/models.db` handle opened under `dir`, so Windows can
 * delete it.
 */
function redirectAgentDir(dir: string): Disposable {
	const original = process.env.PI_CODING_AGENT_DIR;
	setAgentDir(dir);
	return {
		[Symbol.dispose]() {
			closeModelCache();
			setAgentDir(original || path.join(getConfigRootDir(), "agent"));
			if (!original) delete process.env.PI_CODING_AGENT_DIR;
		},
	};
}

describe("AgentSession sticky RULES.md reload on session reset", () => {
	it.each([
		["edited project", "resetSessionContext", "project", true],
		["edited project", "newSession", "project", true],
		["new project", "resetSessionContext", "project", false],
		["edited user", "resetSessionContext", "user", true],
		["new user", "resetSessionContext", "user", false],
	] as const)("picks up an %s RULES.md on %s()", async (_label, reset, scope, seedInitial) => {
		await using kit = newKit();
		// User scope: `<agentDir>/RULES.md`; project scope: nearest `.omp/RULES.md` walking up from cwd.
		using _agentDir = scope === "user" ? redirectAgentDir(kit.dir.path()) : undefined;
		const rulesMd = scope === "user" ? kit.dir.join("RULES.md") : kit.dir.join(".omp", "RULES.md");
		if (seedInitial) await Bun.write(rulesMd, "ORIGINAL_STICKY");
		const session = await kit.start();
		await session.proposeHeadRefresh();
		expect(session.systemPrompt.join("\n").includes("ORIGINAL_STICKY")).toBe(seedInitial);

		await Bun.write(rulesMd, "UPDATED_STICKY");
		expect(await session[reset]()).toBeTruthy();
		expect(session.systemPrompt.join("\n")).toContain("UPDATED_STICKY");
		expect(session.systemPrompt.join("\n")).not.toContain("ORIGINAL_STICKY");
	});
});

it("resolves rule://<name> for a rulebook rule created after startup once the context resets", async () => {
	await using kit = newKit();
	// Empty `.omp/rules/` keeps the project config scope present without any rulebook rule yet.
	const rulesDir = kit.dir.join(".omp", "rules");
	await fs.mkdir(rulesDir, { recursive: true });
	const session = await kit.start();
	const readRule = () =>
		session
			.getToolByName("read")!
			.execute("read-rule", { path: "rule://reload-book" }, new AbortController().signal)
			.then(result => JSON.stringify(result.content), String);
	await session.proposeHeadRefresh();
	expect(await readRule()).not.toContain("RULEBOOK_BODY");

	await Bun.write(
		path.join(rulesDir, "reload-book.md"),
		"---\ndescription: reloaded rulebook rule\n---\nRULEBOOK_BODY\n",
	);
	expect(await session.resetSessionContext()).toBeTruthy();
	// `toolSession.activeRules` reflects the new snapshot, so `rule://` resolves.
	expect(await readRule()).toContain("RULEBOOK_BODY");
});

it("re-arms once-mode TTSR rules for a new session but not when clearing the same session", async () => {
	await using kit = newKit();
	await Bun.write(
		kit.dir.join(".omp", "rules", "new-session-probe.md"),
		"---\ndescription: New session probe\ncondition: zzprobe\nscope: tool:read\ninterruptMode: never\n---\nReview the probe.\n",
	);
	await Bun.write(kit.dir.join("zzprobe.txt"), "Probe file");
	const session = await kit.start();
	session.agent.streamFn = createMockModel({
		handler: ({ messages }) => ({
			content:
				messages.at(-1)?.role === "user"
					? [{ type: "toolCall", name: "read", arguments: { path: "zzprobe.txt" } }]
					: ["Done"],
		}),
	}).stream;
	const triggered: string[] = [];
	session.subscribe(event => {
		if (event.type === "ttsr_triggered" && event.rules.some(rule => rule.name === "new-session-probe")) {
			triggered.push(session.sessionManager.getSessionId());
		}
	});
	const runProbe = async () => {
		await session.prompt("Read the probe file");
		await session.waitForIdle();
		expect(JSON.stringify(session.messages.findLast(message => message.role === "toolResult"))).toContain(
			"Probe file",
		);
	};

	const firstId = session.sessionManager.getSessionId();
	await runProbe();
	expect(triggered).toEqual([firstId]);

	await session.resetSessionContext();
	expect(session.sessionManager.getSessionId()).toBe(firstId);
	await runProbe();
	expect(triggered).toEqual([firstId]);

	expect(await session.newSession()).toBe(true);
	const newId = session.sessionManager.getSessionId();
	expect(newId).not.toBe(firstId);
	await runProbe();
	expect(triggered).toEqual([firstId, newId]);
});

// If this regresses, a running subagent keeps the rules, skills or context files of its spawn after `/reload tree`.
it("/reload tree hands live subagents their parent's current rules, skills and context files", async () => {
	await using kit = newKit();
	const write = async (version: string) => {
		await Bun.write(kit.dir.join(".omp", "RULES.md"), `RULE_${version}`);
		await Bun.write(
			kit.dir.join(".omp", "skills", "probe", "SKILL.md"),
			`---\nname: probe\ndescription: SKILL_${version}\n---\nBody\n`,
		);
	};
	const contextFiles = (version: string) => [
		{ path: kit.dir.join("AGENTS.md"), content: `AGENTS_${version}` },
		{ path: kit.dir.join("CLAUDE.md"), content: `CONTEXT_${version}` },
	];
	await write("v1");
	const agentRegistry = new AgentRegistry();
	let mainContext = contextFiles("v1");
	const main = await kit.start({ agentRegistry, agentId: "Main", skills: undefined });
	const current = main.inheritableContext.bind(main);
	// The kit's sessions discover no context files, so main's are supplied here.
	main.inheritableContext = async () => ({ ...(await current()), contextFiles: mainContext });
	await main.foldHead();
	const sub = async (agentId: string, parent: AgentSession, parentAgentId: string, inherits = true) =>
		kit.start({
			agentRegistry,
			agentId,
			parentAgentId,
			parentTaskPrefix: agentId,
			taskDepth: 1,
			excludeAgentsMd: true,
			...(await parent.inheritableContext()),
			inheritContext: inherits ? context => context : undefined,
		});
	// Registered before its parent, so only the walk's order serves the parent first.
	const grandchild = await sub("0-Child-0-Grand", main, "0-Child");
	const child = await sub("0-Child", main, "Main");
	const pinned = await sub("1-Pinned", main, "Main", false);
	const seen = (session: AgentSession) => {
		const prompt = session.systemPrompt.join("\n");
		return {
			markers: [...new Set(prompt.match(/\b(?:RULE|CONTEXT|AGENTS)_v\d/g))].sort(),
			skill: session.skills.find(skill => skill.name === "probe")?.description,
		};
	};
	const v1 = { markers: ["CONTEXT_v1", "RULE_v1"], skill: "SKILL_v1" };
	for (const session of [child, grandchild, pinned]) {
		await session.foldHead();
		expect(seen(session)).toEqual(v1);
	}

	await write("v2");
	mainContext = contextFiles("v2");
	await main.reloadContext();
	expect(await main.reloadSubagents()).toEqual({ reloaded: 3, changed: 2, failed: [] });

	const v2 = { markers: ["CONTEXT_v2", "RULE_v2"], skill: "SKILL_v2" };
	expect(seen(child)).toEqual(v2);
	expect(seen(grandchild)).toEqual(v2);
	// Lists another caller fixed stay fixed.
	expect(seen(pinned)).toEqual(v1);

	// `/reload tree` in the child's own view.
	await write("v3");
	mainContext = contextFiles("v3");
	await main.reloadContext();
	await child.reloadContext();
	await child.reloadSubagents();
	const v3 = { markers: ["CONTEXT_v3", "RULE_v3"], skill: "SKILL_v3" };
	expect(seen(child)).toEqual(v3);
	expect(seen(grandchild)).toEqual(v3);

	// A parent that cannot answer leaves the child on what it has.
	main.inheritableContext = async () => {
		throw new Error("parent is gone");
	};
	expect((await main.reloadSubagents()).failed).toEqual([]);
	expect(seen(child)).toEqual(v3);
});

it("keeps a Settings-only extension rule across rebuilds only in the session that enables it", async () => {
	await using disabledKit = newKit();
	await using enabledKit = newKit();
	// The package is named only by the merged `Settings` (as a PI_CONFIG_FILES overlay would), never by an
	// on-disk config.yml the scopeless discovery fallback could read.
	const pkgDir = disabledKit.dir.join("kept");
	await Bun.write(
		path.join(pkgDir, "rules", "overlay.md"),
		"---\ndescription: overlay rule\nalwaysApply: true\n---\nOVERLAY_EXT_RULE\n",
	);
	const disabled = await disabledKit.start({
		settings: Settings.isolated({ extensions: [pkgDir], disabledExtensions: ["rule:overlay"] }),
		disableExtensionDiscovery: false,
	});
	const enabled = await enabledKit.start({
		settings: Settings.isolated({ extensions: [pkgDir] }),
		disableExtensionDiscovery: false,
	});

	await enabled.proposeHeadRefresh();
	expect(enabled.systemPrompt.join("\n")).toContain("OVERLAY_EXT_RULE");
	expect(await enabled.resetSessionContext()).toBeTruthy();
	expect(enabled.systemPrompt.join("\n")).toContain("OVERLAY_EXT_RULE");

	// The newer, enabled session still owns the process binding.
	await disabled.proposeHeadRefresh();
	expect(disabled.systemPrompt.join("\n")).not.toContain("OVERLAY_EXT_RULE");
});
