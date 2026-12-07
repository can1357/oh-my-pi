import { afterEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import * as capabilities from "@oh-my-pi/pi-coding-agent/capability";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { buildSessionContextView } from "@oh-my-pi/pi-coding-agent/session/context-view";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as repoContext from "@oh-my-pi/pi-coding-agent/utils/active-repo-context";
import type { WorkspaceTree } from "@oh-my-pi/pi-coding-agent/workspace-tree";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

const promptText = (session: AgentSession) => session.systemPrompt.join("\n");

/** Edits AGENTS.md, runs `reset`, and expects both the prompt and its attribution to show the new file. */
async function expectContextReload(reset: (session: AgentSession) => Promise<unknown>): Promise<void> {
	await using kit = new LeanSessionKit("@pi-context-reload-", { keys: ["openai"] });
	await Bun.write(kit.dir.join("AGENTS.md"), "ORIGINAL_RULES");
	// `contextFiles` unset so discovery runs against disk.
	const session = await kit.start({ contextFiles: undefined });
	const instructionText = () =>
		buildSessionContextView(session)
			.categories.find(category => category.id === "instruction-files")!
			.entries.map(entry => entry.text)
			.join("\n");
	await session.refreshBaseSystemPrompt();
	expect(promptText(session)).toContain("ORIGINAL_RULES");
	expect(instructionText()).toContain("ORIGINAL_RULES");

	await Bun.write(kit.dir.join("AGENTS.md"), "UPDATED_RULES");
	expect(await reset(session)).toBeTruthy();
	for (const text of [promptText(session), instructionText()]) {
		expect(text).toContain("UPDATED_RULES");
		expect(text).not.toContain("ORIGINAL_RULES");
	}
}

describe("AgentSession context-file reload on session reset", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("re-reads AGENTS.md on resetSessionContext() after a failed discovery left the prompt untouched", async () => {
		await expectContextReload(async session => {
			const previousPrompt = [...session.systemPrompt];
			const loadCapability = capabilities.loadCapability;
			const discovery = vi.spyOn(capabilities, "loadCapability").mockImplementation(async (id, options) => {
				if (id === "rules") throw new Error("Rule discovery failed");
				return await loadCapability(id, options);
			});
			await expect(session.refreshBaseSystemPrompt()).rejects.toThrow("Rule discovery failed");
			expect(session.systemPrompt).toEqual(previousPrompt);
			discovery.mockRestore();
			return await session.resetSessionContext();
		});
	});

	it("re-reads AGENTS.md on newSession(), starting rule discovery before the repository lookup settles", async () => {
		await expectContextReload(async session => {
			let rulesStarted = false;
			const observedAtRepoCompletion: boolean[] = [];
			const loadCapability = capabilities.loadCapability;
			vi.spyOn(repoContext, "resolveActiveRepoContext").mockImplementation(async () => {
				// One microtask, not a wall-clock delay: independent discovery must already have started.
				await Promise.resolve();
				observedAtRepoCompletion.push(rulesStarted);
				return null;
			});
			vi.spyOn(capabilities, "loadCapability").mockImplementation(async (id, options) => {
				if (id === "rules") rulesStarted = true;
				return await loadCapability(id, options);
			});
			const reset = await session.newSession();
			expect(observedAtRepoCompletion[0]).toBe(true);
			return reset;
		});
	});

	// A repository lookup that never settles is a cwd beside a dead network mount. Costs one
	// startup deadline (5 s): the deadline is a constant inside createAgentSession.
	it("starts without a repo context when the repository lookup never settles, and newSession() does not retry it", async () => {
		const lookup = vi
			.spyOn(repoContext, "resolveActiveRepoContext")
			.mockImplementation(() => new Promise<never>(() => {}));
		await using kit = new LeanSessionKit("@pi-dead-mount-", { keys: ["openai"] });
		const session = await kit.start({ contextFiles: undefined });
		expect(lookup).toHaveBeenCalledTimes(1);
		const started = performance.now();
		expect(await session.newSession()).toBe(true);
		expect(performance.now() - started).toBeLessThan(2_000);
		expect(lookup).toHaveBeenCalledTimes(1);
	}, 20_000);
});

describe("workspace tree in the system prompt", () => {
	async function withTreeSession(
		run: (session: AgentSession, kit: LeanSessionKit) => Promise<void>,
		options: { persisted?: boolean; workspaceTree?: WorkspaceTree } = {},
	): Promise<void> {
		await using kit = new LeanSessionKit("@pi-workspace-tree-", { keys: ["openai"] });
		const cwd = kit.dir.join("project");
		await Bun.write(path.join(cwd, "original_entry.txt"), "x");
		const session = await kit.start({
			cwd,
			contextFiles: undefined,
			settings: Settings.isolated({ includeWorkspaceTree: true }),
			sessionManager: options.persisted ? SessionManager.create(cwd, kit.dir.join("sessions")) : undefined,
			workspaceTree: options.workspaceTree,
		});
		expect(promptText(session)).toContain(options.workspaceTree ? "supplied_entry.txt" : "original_entry.txt");
		await run(session, kit);
	}

	it("rescans for a new session but keeps each resumed or reloaded conversation on its own tree", async () => {
		await withTreeSession(
			async (session, kit) => {
				const earlier = SessionManager.create(session.sessionManager.getCwd(), kit.dir.join("sessions"));
				earlier.appendMessage({ role: "user", content: "earlier", timestamp: 1 });
				await earlier.ensureOnDisk();
				await earlier.flush();
				const earlierFile = earlier.getSessionFile()!;
				await earlier.close();
				await Bun.write(kit.dir.join("project", "checked_out_entry.txt"), "x");

				// The resumed conversation may still be cached under this prefix; so may a reloaded one.
				expect(await session.switchSession(earlierFile)).toBe(true);
				expect(promptText(session)).not.toContain("checked_out_entry.txt");
				const before = [...session.systemPrompt];
				await session.reload();
				expect(session.systemPrompt).toEqual(before);

				expect(await session.newSession()).toBe(true);
				expect(promptText(session)).toContain("checked_out_entry.txt");
				// The earlier conversation was sent the first scan; the new one's rescan must not leak into it.
				expect(await session.switchSession(earlierFile)).toBe(true);
				expect(promptText(session)).not.toContain("checked_out_entry.txt");
			},
			{ persisted: true },
		);
	});

	it("keeps the tree within a transcript and rescans it, with nested AGENTS.md, on reset and cwd moves", async () => {
		await withTreeSession(async (session, kit) => {
			await Bun.write(kit.dir.join("project", "old_pkg", "AGENTS.md"), "old");
			// Same transcript: the cached prefix must stay byte-stable.
			await session.refreshBaseSystemPrompt();
			expect(promptText(session)).not.toContain("old_pkg");
			expect(await session.resetSessionContext()).toBeTruthy();
			expect(promptText(session)).toContain("old_pkg/AGENTS.md");

			await Bun.write(kit.dir.join("moved", "moved_entry.txt"), "x");
			await Bun.write(kit.dir.join("moved", "new_pkg", "AGENTS.md"), "new");
			session.sessionManager.setCwdWithoutRelocation(kit.dir.join("moved"));
			await session.refreshBaseSystemPrompt();
			const prompt = promptText(session);
			expect(prompt).toContain("moved_entry.txt");
			expect(prompt).toContain("new_pkg/AGENTS.md");
			expect(prompt).not.toContain("original_entry.txt");
			expect(prompt).not.toContain("old_pkg/AGENTS.md");
		});
	});

	it("never replaces a caller-supplied tree with a scan", async () => {
		const workspaceTree: WorkspaceTree = {
			rootPath: "/synthetic",
			rendered: ".\n  - supplied_entry.txt",
			truncated: false,
			totalLines: 2,
			agentsMdFiles: [],
		};
		await withTreeSession(
			async (session, kit) => {
				expect(await session.resetSessionContext()).toBeTruthy();
				await Bun.write(kit.dir.join("moved", "moved_entry.txt"), "x");
				session.sessionManager.setCwdWithoutRelocation(kit.dir.join("moved"));
				await session.refreshBaseSystemPrompt();
				expect(promptText(session)).toContain("supplied_entry.txt");
				expect(promptText(session)).not.toContain("moved_entry.txt");
			},
			{ workspaceTree },
		);
	});
});
