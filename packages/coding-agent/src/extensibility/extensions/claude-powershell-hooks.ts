import * as fs from "node:fs/promises";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import {
	CLAUDE_HOOK_SETTINGS_MAX_UTF8_BYTES,
	type ClaudePowerShellCommandHook,
	type ClaudePowerShellHookEvent,
	type ClaudePowerShellHookMatcher,
	parseClaudePowerShellHooks,
} from "../../discovery/claude-command-hooks";
import type { ExecResult } from "../../exec/exec";
import { parseClaudeEnvironmentFile, serializePowerShellEnvironmentJsonl } from "../../exec/powershell-environment";
import { execPowerShellHook } from "../../exec/powershell-hook-command";
import type { ToolCallEventResult } from "../shared-events";
import type { ExtensionContext, ExtensionFactory } from "./types";

const MAX_EVENT_BYTES = 1024 * 1024;
const MAX_ENV_BYTES = 256 * 1024;

async function readBoundedText(file: string, maxBytes: number): Promise<string> {
	const bytes = await Bun.file(file)
		.slice(0, maxBytes + 1)
		.arrayBuffer();
	if (bytes.byteLength > maxBytes) throw new Error(`PowerShell hook file exceeds ${maxBytes} bytes`);
	return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

function toolNameForHook(name: string): string {
	if (name === "powershell") return "PowerShell";
	return name.slice(0, 1).toUpperCase() + name.slice(1);
}

function matches(matcher: ClaudePowerShellHookMatcher | undefined, ...values: string[]): boolean {
	if (!matcher) return true;
	return values.some(value =>
		matcher.kind === "literal" ? matcher.values.includes(value) : matcher.regex.test(value),
	);
}

function denialReason(result: ExecResult): string | undefined {
	if (result.code === 2) return result.stderr.trim().slice(0, 4096) || "PowerShell PreToolUse hook blocked this call";
	if (result.code !== 0 || Buffer.byteLength(result.stdout) > MAX_EVENT_BYTES) return undefined;
	try {
		const value = JSON.parse(result.stdout) as {
			decision?: unknown;
			reason?: unknown;
			hookSpecificOutput?: { permissionDecision?: unknown; permissionDecisionReason?: unknown };
		} | null;
		const hook = value?.hookSpecificOutput;
		if (hook?.permissionDecision !== "deny" && value?.decision !== "block") return undefined;
		const reason = hook?.permissionDecisionReason ?? value?.reason;
		return typeof reason === "string" && reason.trim()
			? reason.trim().slice(0, 4096)
			: "PowerShell PreToolUse hook blocked this call";
	} catch {
		return undefined;
	}
}

async function runHook(
	hook: ClaudePowerShellCommandHook,
	payload: string,
	cwd: string,
	environmentFile?: string,
	signal?: AbortSignal,
): Promise<ExecResult> {
	const env = Object.fromEntries(
		Object.entries(Bun.env).filter(([name]) => !["CLAUDE_ENV_FILE", "OMP_ENV_FILE"].includes(name.toUpperCase())),
	);
	env.CLAUDE_PROJECT_DIR = cwd;
	if (!environmentFile) return execPowerShellHook(hook.command, payload, cwd, hook.timeout * 1000, signal, env);

	await using temp = await TempDir.create("omp-powershell-hook-env-");
	const claudeFile = temp.join("environment");
	await Bun.write(claudeFile, "\uFEFF");
	const result = await execPowerShellHook(hook.command, payload, cwd, hook.timeout * 1000, signal, {
		...env,
		OMP_ENV_FILE: environmentFile,
		CLAUDE_ENV_FILE: claudeFile,
	});
	try {
		const text = await readBoundedText(claudeFile, MAX_ENV_BYTES);
		const records = serializePowerShellEnvironmentJsonl(parseClaudeEnvironmentFile(text));
		if (records) await fs.appendFile(environmentFile, `\n${records}`);
	} catch {
		logger.warn("Ignored unreadable or invalid PowerShell SessionStart environment assignments");
	}
	return result;
}

export async function loadClaudePowerShellHooks(file: string): Promise<ExtensionFactory> {
	if (process.platform !== "win32") throw new Error("PowerShell hook settings require Windows");
	const input: unknown = JSON.parse(await readBoundedText(file, CLAUDE_HOOK_SETTINGS_MAX_UTF8_BYTES));
	const declarations = parseClaudePowerShellHooks(input);
	if (!declarations.length) throw new Error("No supported PowerShell command hooks in settings");

	return pi => {
		let startedSession: string | undefined;
		async function dispatch(
			event: ClaudePowerShellHookEvent,
			ctx: ExtensionContext,
			matchValues: string[],
			fields: Record<string, unknown>,
			environmentFile?: string,
		): Promise<ToolCallEventResult | undefined> {
			for (const declaration of declarations) {
				if (declaration.event !== event || !matches(declaration.matcher, ...matchValues)) continue;
				for (const hook of declaration.hooks) {
					if (ctx.signal?.aborted) return undefined;
					try {
						const payload = JSON.stringify({
							hook_event_name: event,
							session_id: ctx.sessionManager.getSessionId(),
							cwd: ctx.cwd,
							...fields,
						});
						if (Buffer.byteLength(payload) > MAX_EVENT_BYTES)
							throw new Error("PowerShell hook event is too large");
						const result = await runHook(hook, payload, ctx.cwd, environmentFile, ctx.signal);
						const reason = event === "PreToolUse" ? denialReason(result) : undefined;
						if (reason) return { block: true, reason };
						if (result.killed) throw new Error("PowerShell hook timed out or was cancelled");
						if (result.code !== 0) throw new Error(`PowerShell hook exited with code ${result.code}`);
					} catch (error) {
						const message = error instanceof Error ? error.message : String(error);
						logger.warn("PowerShell command hook failed", { event, file, message });
						if (event === "PreToolUse" && hook.onFailure === "block") {
							return { block: true, reason: message.slice(0, 4096) };
						}
					}
				}
			}
		}

		pi.on("session_start", async (event, ctx) => {
			const session = ctx.sessionManager.getSessionId();
			if (startedSession === session) return;
			startedSession = session;
			await dispatch("SessionStart", ctx, ["startup"], { source: "startup" }, event.powerShellEnvironmentFile);
		});
		pi.on("tool_call", (event, ctx) => {
			const name = toolNameForHook(event.toolName);
			return dispatch("PreToolUse", ctx, [name, event.toolName], {
				tool_name: name,
				tool_input: event.input,
				tool_use_id: event.toolCallId,
			});
		});
		pi.on("tool_result", async (event, ctx) => {
			const name = toolNameForHook(event.toolName);
			await dispatch("PostToolUse", ctx, [name, event.toolName], {
				tool_name: name,
				tool_input: event.input,
				tool_use_id: event.toolCallId,
				tool_response: event.content,
			});
		});
	};
}
