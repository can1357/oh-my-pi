import { expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { cfgWorkspaceAdditionalDirectories } from "@oh-my-pi/pi-coding-agent/session/context-settings";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { BUILTIN_LIFECYCLE_SLASH_COMMANDS } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-lifecycle";
import { parseSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/helpers/parse";
import * as capability from "../../src/capability";
import type { CapabilityResult } from "../../src/capability/types";
import { fakeSshTransport } from "../helpers/fake-ssh-transport";
import { resultText } from "../helpers/ucodingagen7";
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
		const restoredUri = "ssh://fixture/~/restored";
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"todo.enabled": false,
			"retry.enabled": false,
		});
		cfgWorkspaceAdditionalDirectories.set(settings, [restoredUri, cliDir, settingDir]);
		const sessionManager = SessionManager.inMemory(dir.path());
		await sessionManager.addWorkspaceDirectory(restoredUri);
		const { session } = await createAgentSession({
			cwd: dir.path(),
			agentDir: dir.path(),
			additionalDirectories: [cliDir],
			includeConfiguredWorkspaceDirectories: true,
			authStorage: auth,
			modelRegistry: new ModelRegistry(auth, path.join(dir.path(), "models.yml")),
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
			expect(sessionManager.getAdditionalDirectories()).toEqual([restoredUri, cliDir, settingDir]);
			await setSettingDirs([]);
			expect(sessionManager.getAdditionalDirectories()).toEqual([restoredUri, cliDir]);
			const startupCleared = await lastSystemPrompt();
			expect(startupCleared).toContain(restoredUri);
			expect(startupCleared).toContain(cliDir);
			expect(startupCleared).not.toContain(settingDir);
			await sessionManager.removeWorkspaceDirectory(restoredUri);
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

			const uri = "ssh://fixture/~/remote%20'space'";
			await setSettingDirs([`${uri}#invalid`]);
			expect(sessionManager.getAdditionalDirectories()).toEqual([cliDir, addedDir]);
			await setSettingDirs([`${uri}/`, addedDir]);
			expect(sessionManager.getAdditionalDirectories()).toEqual([cliDir, addedDir, uri]);
			expect(await lastSystemPrompt()).toContain(uri);
			await setSettingDirs([uri]);
			expect(sessionManager.getAdditionalDirectories()).toEqual([cliDir, addedDir, uri]);
			await setSettingDirs([]);
			expect(sessionManager.getAdditionalDirectories()).toEqual([cliDir, addedDir]);
			expect(await lastSystemPrompt()).not.toContain(uri);

			if (process.platform !== "win32") {
				const remote = path.join(dir.path(), "remote 'space'");
				await fs.promises.mkdir(remote);
				const capabilityResult: CapabilityResult<unknown> = { items: [], all: [], warnings: [], providers: [] };
				vi.spyOn(capability, "loadCapability").mockResolvedValue(capabilityResult);
				fakeSshTransport(() => dir.path());
				const output: string[] = [];
				const slash = async (text: string) => {
					const parsed = parseSlashCommand(text)!;
					return BUILTIN_LIFECYCLE_SLASH_COMMANDS.find(spec => spec.name === parsed.name)!.handle!(parsed, {
						session,
						sessionManager,
						settings,
						cwd: dir.path(),
						output: text => {
							output.push(text);
						},
						refreshCommands() {},
						async reloadPlugins() {},
					});
				};
				await slash(`/add-dir ${uri}/missing`);
				expect(output.at(-1)).toContain("Remote directory does not exist");
				await slash(`/add-dir ${uri}/`);
				await slash("/dirs");
				expect(output.at(-1)).toContain(uri);
				const mixedPrompt = await lastSystemPrompt();
				expect(mixedPrompt).toContain(addedDir);
				expect(mixedPrompt).toContain(uri);
				const write = session.getToolForEvalBridge("write")!;
				const read = session.getToolForEvalBridge("read")!;
				await write.execute("local-write", { path: "workspace.txt", content: "local data\n" });
				await write.execute("remote-write", { path: `${uri}/workspace.txt`, content: "remote data\n" });
				expect(resultText(await read.execute("local-read", { path: "workspace.txt" }))).toContain("local data");
				expect(resultText(await read.execute("remote-read", { path: `${uri}/workspace.txt` }))).toContain(
					"remote data",
				);
				await slash(`/remove-dir ${uri}`);
				expect(sessionManager.getAdditionalDirectories()).toEqual([cliDir, addedDir]);
			}
		} finally {
			vi.restoreAllMocks();
			await session.dispose();
		}
	} finally {
		auth.close();
	}
});
