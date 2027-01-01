import { expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { cfgWorkspaceAdditionalDirectories } from "@oh-my-pi/pi-coding-agent/session/context-settings";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";

registerMockApi();

// sessionManager state updates immediately (so `/dirs` reflects it), but the system prompt's
// <workspace-roots> block only changes on the next proposeHeadRefresh / settings watch rebuild.
it("lists /add-dir and live workspace.additionalDirectories roots in the system prompt", async () => {
	using dir = TempDir.createSync("ws-prompt-");
	const auth = await AuthStorage.create(path.join(dir.path(), "auth.db"));
	try {
		auth.keys.setRuntime("mock", "test-key");
		const [cliDir, addedDir, settingDir] = ["cli", "added", "setting"].map(name => path.join(dir.path(), name));
		for (const d of [cliDir, addedDir, settingDir]) fs.mkdirSync(d, { recursive: true });
		const model = createMockModel({ id: "text", handler: () => ({ content: ["ok"] }) });
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"todo.enabled": false,
			"retry.enabled": false,
		});
		const sessionManager = SessionManager.inMemory(dir.path());
		const { session } = await createAgentSession({
			cwd: dir.path(),
			agentDir: dir.path(),
			additionalDirectories: [cliDir],
			authStorage: auth,
			modelRegistry: new ModelRegistry(auth, path.join(dir.path(), "models.yml"), { settings: Settings.isolated() }),
			model,
			settings,
			sessionManager,
			disableExtensionDiscovery: true,
			enableMCP: false,
			enableLsp: false,
			skills: [],
			rules: [],
			contextFiles: [],
		});
		const lastSystemPrompt = async (): Promise<string> => {
			await session.prompt("noop");
			return (model.calls?.at(-1)?.context?.systemPrompt as string[] | undefined)?.join("\n") ?? "";
		};
		// Let the coalesced settings watch run, then drain the prompt rebuild it queued.
		const setSettingDirs = async (dirs: string[]): Promise<void> => {
			cfgWorkspaceAdditionalDirectories.set(settings, dirs);
			await Bun.sleep(0);
			await session.runToolRegistryMutation(async () => {});
		};
		try {
			await sessionManager.addWorkspaceDirectory(addedDir);
			await session.proposeHeadRefresh();
			expect(sessionManager.getAdditionalDirectories()).toEqual([cliDir, addedDir]);
			const added = await lastSystemPrompt();
			expect(added).toContain("<workspace-roots>");
			expect(added).toContain(cliDir);
			expect(added).toContain(addedDir);

			await setSettingDirs([settingDir]);
			expect(sessionManager.getAdditionalDirectories()).toEqual([cliDir, addedDir, settingDir]);
			expect(await lastSystemPrompt()).toContain(settingDir);

			await setSettingDirs([]);
			expect(sessionManager.getAdditionalDirectories()).toEqual([cliDir, addedDir]);
			const cleared = await lastSystemPrompt();
			expect(cleared).not.toContain(settingDir);
			expect(cleared).toContain(cliDir);
			expect(cleared).toContain(addedDir);
		} finally {
			await session.dispose();
		}
	} finally {
		auth.close();
	}
});
