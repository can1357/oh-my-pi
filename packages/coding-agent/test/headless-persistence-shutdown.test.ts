import type { BunFile } from "bun";
import { expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { clearOmpExtensionCliRoots } from "@oh-my-pi/pi-coding-agent/discovery/omp-extension-roots";
import { runRootCommand } from "@oh-my-pi/pi-coding-agent/main";
import type { CreateAgentSessionResult } from "@oh-my-pi/pi-coding-agent/sdk";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { TempDir, postmortem } from "@oh-my-pi/pi-utils";
import type { AgentSession } from "../src/session/agent-session";
import { SessionManager } from "../src/session/session-manager";

const RAW_FATAL_DUMP_RE = /(?:^|\n)\s+at [^\n]*:\d+:\d+/;

function failWrites(): () => void {
	const failure = (): never => {
		throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
	};
	const file = Bun.file.bind(Bun) as (...args: unknown[]) => BunFile;
	const spies = [
		spyOn(fs, "writeSync").mockImplementation(failure),
		spyOn(fs, "writeFileSync").mockImplementation(failure),
		spyOn(fs.promises, "writeFile").mockImplementation(failure as never),
		// Async rewrites (the first materialization included) stream through a Bun file sink.
		spyOn(Bun, "file").mockImplementation(((...args: unknown[]) =>
			Object.assign(file(...args), { writer: failure })) as typeof Bun.file),
	];
	return () => {
		for (const spy of spies) spy.mockRestore();
	};
}

// #11493: the first failed write predates print mode's persistence subscription.
it("reports a first-write persistence failure and exits nonzero without a raw fatal dump", async () => {
	using dir = TempDir.createSync("pi-headless-shutdown-");
	const auth = await AuthStorage.create(":memory:");
	const settings = Settings.isolated({ "marketplace.autoUpdate": "off" });
	const manager = SessionManager.create(dir.path(), dir.join("sessions"));
	let disposal: Promise<void> | undefined;
	const session = {
		extensionRunner: undefined,
		model: { provider: "anthropic", id: "test-model" },
		settings: Settings.isolated(),
		sessionManager: manager,
		subscribe: () => {},
		addDisposer: () => {},
		setScopedModelsRefresher: () => {},
		getAllToolNames: () => [],
		validateRetryFallbackChains: () => {},
		getLastAssistantMessage: () => undefined,
		disableStopTimeTodoReminders: () => {},
		restorePrePlanServiceTiers: () => {},
		waitForRunEnd: async () => {},
		prepareForHeadlessAdvisorDrain: () => {},
		waitForIdle: async () => {},
		setTextOutput: () => {},
		waitForAdvisorCatchup: async () => true,
		prompt: async () => {
			manager.appendMessage({ role: "user", content: "hello", timestamp: Date.now() });
		},
		dispose: () => (disposal ??= manager.close()),
	} as unknown as AgentSession;

	const raw = ["--print", "hello", "--no-extensions", "--no-skills", "--no-rules", "--no-tools", "--no-lsp"];
	const parsed = parseArgs(raw);
	parsed.sessionDir = dir.path();
	let restoreWrites: (() => void) | undefined;
	const latched: Error[] = [];
	const codes: number[] = [];
	let stderr = "";
	const output = spyOn(process.stderr, "write").mockImplementation(chunk => {
		stderr += String(chunk);
		return true;
	});
	const quit = spyOn(postmortem, "quit").mockImplementation(async code => {
		codes.push(code ?? 0);
	});
	try {
		await runRootCommand(parsed, raw, {
			discoverAuthStorage: async () => auth,
			settings,
			createAgentSession: async () => {
				// Fail from the session's first write on; startup's draft claim is not under test.
				restoreWrites = failWrites();
				await manager.ensureOnDisk().catch(() => undefined);
				manager.onPersistenceError(error => latched.push(error))();
				return { session } as unknown as CreateAgentSessionResult;
			},
		});
	} finally {
		output.mockRestore();
		quit.mockRestore();
		restoreWrites?.();
		clearOmpExtensionCliRoots();
		auth.close();
		await manager.close().catch(() => undefined);
	}
	expect(stderr).not.toMatch(RAW_FATAL_DUMP_RE);
	expect(stderr).toContain("Session persistence failed: ");
	expect(stderr).toContain("ENOSPC");
	expect(codes).toEqual([1]);
	expect(latched).toHaveLength(1);
	expect(latched[0]?.message).toContain("ENOSPC");
	const sessionFile = manager.getSessionFile();
	if (!sessionFile) throw new Error("expected session file target");
	expect(await Bun.file(sessionFile).exists()).toBe(false);
}, 15_000);
