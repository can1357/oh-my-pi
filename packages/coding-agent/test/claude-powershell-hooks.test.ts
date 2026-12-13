import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { loadExtensions } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { ToolCallEvent, ToolResultEvent } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";

const TEST_TIMEOUT_MS = 30_000;
const describeWindows = process.platform === "win32" ? describe : describe.skip;

interface EnvironmentRecord {
	v: 1;
	op: "set";
	name: string;
	value: string;
}

function powerShellSingleQuoted(value: string): string {
	return `'${value.replace(/'/g, "''")}'`;
}

function preToolCommand(invocationsFile: string): string {
	const invocationsPath = powerShellSingleQuoted(invocationsFile);
	return `
$payload = [Console]::In.ReadToEnd() | ConvertFrom-Json
[System.IO.File]::AppendAllText(${invocationsPath}, $payload.tool_name + '|' + $payload.tool_input.command + [Environment]::NewLine)
if ($payload.tool_input.command -eq 'blocked-by-exit') {
	[Console]::Error.Write('denied by exit hook')
	exit 2
}
if ($payload.tool_input.command -eq 'blocked-by-json') {
	[Console]::Out.Write('{"hookSpecificOutput":{"permissionDecision":"deny","permissionDecisionReason":"denied by json hook"}}')
	exit 0
}
exit 0
`;
}

function postToolCommand(observationsFile: string): string {
	const observationsPath = powerShellSingleQuoted(observationsFile);
	return `
$payload = [Console]::In.ReadToEnd() | ConvertFrom-Json
$observed = [ordered]@{
	hookEvent = $payload.hook_event_name
	toolName = $payload.tool_name
	toolUseId = $payload.tool_use_id
	command = $payload.tool_input.command
	responseText = $payload.tool_response[0].text
	sessionId = $payload.session_id
	cwd = $payload.cwd
}
[System.IO.File]::WriteAllText(${observationsPath}, ($observed | ConvertTo-Json -Compress -Depth 8))
exit 0
`;
}

function cancellablePreToolCommand(startedFile: string, heartbeatFile: string): string {
	const startedPath = powerShellSingleQuoted(startedFile);
	const heartbeatPath = powerShellSingleQuoted(heartbeatFile);
	const childCommand = `for ($i = 0; $i -lt 120; $i++) { [System.IO.File]::AppendAllText(${heartbeatPath}, 'x'); Start-Sleep -Milliseconds 100 }`;
	return `
$childCommand = ${powerShellSingleQuoted(childCommand)}
$encodedCommand = [Convert]::ToBase64String([System.Text.Encoding]::Unicode.GetBytes($childCommand))
$startInfo = [System.Diagnostics.ProcessStartInfo]::new('powershell.exe', "-NoProfile -EncodedCommand $encodedCommand")
$startInfo.UseShellExecute = $false
$startInfo.CreateNoWindow = $true
[void][System.Diagnostics.Process]::Start($startInfo)
[System.IO.File]::WriteAllText(${startedPath}, 'started')
Start-Sleep -Seconds 2
`;
}

function sessionStartCommand(observationsFile: string, invocationsFile: string): string {
	const observationsPath = powerShellSingleQuoted(observationsFile);
	const invocationsPath = powerShellSingleQuoted(invocationsFile);
	return `
$payload = [Console]::In.ReadToEnd() | ConvertFrom-Json
[System.IO.File]::AppendAllText(${invocationsPath}, 'x')
$quote = "'"
$literalLine = 'export OMP_HOOK_LITERAL=' + $quote + '$(Write-Output should-not-run)' + $quote
$plainLine = 'export OMP_HOOK_PLAIN=startup'
$lines = @($literalLine, $plainLine)
[System.IO.File]::WriteAllText($env:CLAUDE_ENV_FILE, ($lines -join [Environment]::NewLine))
$observed = [ordered]@{
	hookEvent = $payload.hook_event_name
	payloadSource = $payload.source
	sessionId = $payload.session_id
	cwd = $payload.cwd
	ompEnvFile = $env:OMP_ENV_FILE
	claudeEnvFile = $env:CLAUDE_ENV_FILE
	envFilesDistinct = ($env:OMP_ENV_FILE -ne $env:CLAUDE_ENV_FILE)
	claudeEnvFileExists = [bool](Test-Path -LiteralPath $env:CLAUDE_ENV_FILE)
}
[System.IO.File]::WriteAllText(${observationsPath}, ($observed | ConvertTo-Json -Compress -Depth 8))
exit 0
`;
}

function commandHook(command: string): { type: "command"; shell: "powershell"; command: string; timeout: number } {
	return { type: "command", shell: "powershell", command, timeout: 10 };
}

function preHookSettings(command: string): unknown {
	return {
		hooks: {
			PreToolUse: [{ matcher: "Bash|PowerShell", hooks: [commandHook(command)] }],
		},
	};
}

function postHookSettings(command: string): unknown {
	return {
		hooks: {
			PostToolUse: [{ hooks: [commandHook(command)] }],
		},
	};
}

function sessionStartSettings(command: string): unknown {
	return {
		hooks: {
			SessionStart: [{ hooks: [commandHook(command)] }],
		},
	};
}

function createToolCall(toolName: string, command: string, toolCallId: string): ToolCallEvent {
	return {
		type: "tool_call",
		toolCallId,
		toolName,
		input: { command },
	};
}

function createToolResult(): ToolResultEvent {
	return {
		type: "tool_result",
		toolCallId: "call-post",
		toolName: "powershell",
		input: { command: "Write-Output allowed" },
		content: [{ type: "text", text: "post result body" }],
		isError: false,
		details: undefined,
	};
}

async function readJson(file: string): Promise<Record<string, unknown>> {
	const text = await Bun.file(file).text();
	return JSON.parse(text.replace(/^\uFEFF/, "")) as Record<string, unknown>;
}

async function readJsonLines<T>(file: string): Promise<T[]> {
	const text = await Bun.file(file).text();
	if (!text.trim()) return [];
	return text
		.trim()
		.split(/\r?\n/)
		.map(line => JSON.parse(line) as T);
}

async function waitForFile(file: string, timeoutMs = 5_000): Promise<void> {
	const deadline = performance.now() + timeoutMs;
	while (!(await Bun.file(file).exists())) {
		if (performance.now() >= deadline) throw new Error(`Timed out waiting for ${file}`);
		await Bun.sleep(25);
	}
}

describeWindows("claude PowerShell hooks", () => {
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let tempDir: TempDir;

	beforeAll(async () => {
		authStorage = await AuthStorage.create(":memory:");
		modelRegistry = new ModelRegistry(authStorage);
	});

	afterAll(() => authStorage.close());

	beforeEach(async () => {
		tempDir = TempDir.createSync("omp-claude-powershell-hooks-");
		resetSettingsForTest();
		await Settings.init({ inMemory: true, cwd: tempDir.path() });
	});

	afterEach(() => {
		resetSettingsForTest();
		tempDir.removeSync();
	});

	async function createRunner(settings: unknown): Promise<{ runner: ExtensionRunner; session: SessionManager }> {
		const extensionPath = tempDir.join("claude-hooks.json");
		await Bun.write(extensionPath, JSON.stringify(settings));
		const loaded = await loadExtensions([extensionPath], tempDir.path());
		expect(loaded.errors).toEqual([]);
		expect(loaded.extensions).toHaveLength(1);

		const session = SessionManager.inMemory(tempDir.path());
		const runner = new ExtensionRunner(
			loaded.extensions,
			loaded.runtime,
			tempDir.path(),
			session,
			modelRegistry,
			undefined,
			undefined,
			undefined,
			undefined,
		);
		return { runner, session };
	}

	it(
		"blocks a matching PreToolUse call with exit 2 and allows another matching command",
		async () => {
			const invocationsFile = tempDir.join("pre-invocations.txt");
			const { runner } = await createRunner(preHookSettings(preToolCommand(invocationsFile)));

			const blocked = await runner.emitToolCall(createToolCall("bash", "blocked-by-exit", "call-blocked"));
			expect(blocked?.block).toBe(true);
			expect(blocked?.reason).toContain("denied by exit hook");

			const allowed = await runner.emitToolCall(createToolCall("powershell", "allowed-command", "call-allowed"));
			expect(allowed).toBeUndefined();

			const invocations = (await Bun.file(invocationsFile).text()).split(/\r?\n/).filter(Boolean);
			expect(invocations).toEqual(["Bash|blocked-by-exit", "PowerShell|allowed-command"]);
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"blocks a matching PreToolUse call with a structured JSON denial",
		async () => {
			const invocationsFile = tempDir.join("pre-json-invocations.txt");
			const { runner } = await createRunner(preHookSettings(preToolCommand(invocationsFile)));

			const blocked = await runner.emitToolCall(
				createToolCall("powershell", "blocked-by-json", "call-json-blocked"),
			);
			expect(blocked?.block).toBe(true);
			expect(blocked?.reason).toBe("denied by json hook");
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"does not run the PreToolUse hook for a nonmatching tool",
		async () => {
			const invocationsFile = tempDir.join("nonmatching-invocations.txt");
			const { runner } = await createRunner(preHookSettings(preToolCommand(invocationsFile)));

			const result = await runner.emitToolCall(createToolCall("read", "blocked-by-exit", "call-nonmatching"));
			expect(result).toBeUndefined();
			expect(await Bun.file(invocationsFile).exists()).toBe(false);
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"cancels the running PowerShell hook tree and skips later hooks",
		async () => {
			const startedFile = tempDir.join("cancel-hook-started.txt");
			const heartbeatFile = tempDir.join("cancel-hook-heartbeat.txt");
			const secondFile = tempDir.join("cancel-second-hook.txt");
			const secondHookCommand = `
[System.IO.File]::WriteAllText(${powerShellSingleQuoted(secondFile)}, 'second')
exit 0
`;
			const { runner } = await createRunner({
				hooks: {
					PreToolUse: [
						{
							matcher: "PowerShell",
							hooks: [
								commandHook(cancellablePreToolCommand(startedFile, heartbeatFile)),
								commandHook(secondHookCommand),
							],
						},
					],
				},
			});
			const controller = new AbortController();

			const pending = runner.emitToolCall(
				createToolCall("powershell", "cancel-me", "call-cancel"),
				controller.signal,
			);
			await waitForFile(startedFile);
			await waitForFile(heartbeatFile);
			controller.abort();
			const result = await pending;

			expect(result?.block).toBe(true);
			expect(result?.reason).toContain("cancelled");
			await Bun.sleep(2_500);
			expect(await Bun.file(secondFile).exists()).toBe(false);
			const heartbeat = await Bun.file(heartbeatFile).text();
			expect(heartbeat.length).toBeGreaterThan(0);
			const stableUntil = performance.now() + 700;
			while (performance.now() < stableUntil) {
				await Bun.sleep(100);
				expect(await Bun.file(heartbeatFile).text()).toBe(heartbeat);
			}
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"runs a real PowerShell PostToolUse hook that observes the JSON tool result",
		async () => {
			const observationsFile = tempDir.join("post-observation.json");
			const { runner, session } = await createRunner(postHookSettings(postToolCommand(observationsFile)));

			await runner.emitToolResult(createToolResult());

			expect(await readJson(observationsFile)).toMatchObject({
				hookEvent: "PostToolUse",
				toolName: "PowerShell",
				toolUseId: "call-post",
				command: "Write-Output allowed",
				responseText: "post result body",
				sessionId: session.getSessionId(),
				cwd: tempDir.path(),
			});
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"passes OMP_ENV_FILE and CLAUDE_ENV_FILE to SessionStart and appends literal environment records",
		async () => {
			const observationsFile = tempDir.join("session-observation.json");
			const invocationsFile = tempDir.join("session-invocations.txt");
			const environmentFile = tempDir.join("session-environment.jsonl");
			const { runner, session } = await createRunner(
				sessionStartSettings(sessionStartCommand(observationsFile, invocationsFile)),
			);

			await runner.emit({ type: "session_start", powerShellEnvironmentFile: environmentFile });

			const observed = await readJson(observationsFile);
			expect(observed).toMatchObject({
				hookEvent: "SessionStart",
				payloadSource: "startup",
				sessionId: session.getSessionId(),
				cwd: tempDir.path(),
				ompEnvFile: environmentFile,
				envFilesDistinct: true,
				claudeEnvFileExists: true,
			});
			expect(typeof observed.claudeEnvFile).toBe("string");
			expect((observed.claudeEnvFile as string).length).toBeGreaterThan(0);

			expect(await readJsonLines<EnvironmentRecord>(environmentFile)).toEqual([
				{ v: 1, op: "set", name: "OMP_HOOK_LITERAL", value: "$(Write-Output should-not-run)" },
				{ v: 1, op: "set", name: "OMP_HOOK_PLAIN", value: "startup" },
			]);
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"runs SessionStart hooks only once for the same session",
		async () => {
			const observationsFile = tempDir.join("session-once-observation.json");
			const invocationsFile = tempDir.join("session-once-invocations.txt");
			const environmentFile = tempDir.join("session-once-environment.jsonl");
			const { runner } = await createRunner(
				sessionStartSettings(sessionStartCommand(observationsFile, invocationsFile)),
			);

			await runner.emit({ type: "session_start", powerShellEnvironmentFile: environmentFile });
			await runner.emit({ type: "session_start", powerShellEnvironmentFile: environmentFile });

			expect(await Bun.file(invocationsFile).text()).toBe("x");
			expect(await readJsonLines<EnvironmentRecord>(environmentFile)).toHaveLength(2);
		},
		TEST_TIMEOUT_MS,
	);
});
