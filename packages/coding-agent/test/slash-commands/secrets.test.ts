import { expect, it } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SessionSecrets } from "@oh-my-pi/pi-coding-agent/secrets/session-secrets";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { executeBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { createInteractiveModeContext } from "../helpers/interactive-mode-context";

it("/secrets rm #<n> stops protecting only that session-only secret", async () => {
	using dir = TempDir.createSync("omp-secrets-rm-");
	const settings = Settings.isolated({ "secrets.enabled": "auto" });
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Expected built-in model");
	const authStorage = createInMemoryAuthStorage();
	const session = new AgentSession({
		agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [] } }),
		sessionManager: SessionManager.create(dir.path(), dir.path()),
		settings,
		modelRegistry: new ModelRegistry(authStorage, dir.join("models.yml"), { cacheDbPath: ":memory:" }),
		secrets: new SessionSecrets(settings, dir.path(), () => dir.path(), dir.path()),
	});
	try {
		const first = "__builtin_ia32_pmovmskb128";
		const second = "Xk3pQ9aZ_m2Rt7Lw-8vNc4Hy";
		expect((await session.registerNamedSecret("e-first1", first, { ephemeral: true })).n).toBe(1);
		expect((await session.registerNamedSecret("e-secnd2", second, { ephemeral: true })).n).toBe(2);
		const ctx = createInteractiveModeContext({ session, settings });
		const outbound = () => session.obfuscator?.obfuscate(`${first} ${second}`) ?? "";

		await executeBuiltinSlashCommand("/secrets rm #3", { ctx });
		expect(ctx.showWarning).toHaveBeenLastCalledWith("Session-only secret #3 not found.");
		expect(session.obfuscator?.getNamedSecrets()).toHaveLength(2);

		await executeBuiltinSlashCommand("/secrets rm #1", { ctx });
		expect(session.obfuscator?.getNamedSecrets().map(({ n }) => n)).toEqual([2]);
		expect(outbound()).toContain(first);
		expect(outbound()).not.toContain(second);
	} finally {
		await session.dispose();
		authStorage.close();
	}
});
