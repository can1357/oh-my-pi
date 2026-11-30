/**
 * MergeSeal portable trailer hook.
 *
 * Off by default. When OMP_MERGESEAL is true/1/yes and a bash tool call is a
 * git commit, attach an Agent-Certificate-Portable trailer by invoking the
 * `mergeseal` binary on PATH. Never calls npx. Silently no-ops if the binary
 * is missing or MERGESEAL_KEY is unset.
 *
 * Copy to .omp/hooks/pre/mergeseal.ts (not directly under hooks/) or load with:
 *   omp --hook packages/coding-agent/examples/hooks/mergeseal.ts
 *
 * Copyright 2026 MergeSeal
 */
import type { HookAPI } from "@oh-my-pi/pi-coding-agent/extensibility/hooks";

const TRAILER = "Agent-Certificate-Portable";
const TIMEOUT_MS = 8_000;
const FRESH_MS = 24 * 60 * 60 * 1000;
const EXPIRE_MS = 7 * 24 * 60 * 60 * 1000;

function enabled(): boolean {
	const value = process.env.OMP_MERGESEAL ?? process.env.MERGESEAL;
	return value === "1" || value === "true" || value === "yes";
}

function commandOf(input: Record<string, unknown> | undefined): string {
	if (!input) return "";
	if (typeof input.command === "string") return input.command;
	if (typeof input.cmd === "string") return input.cmd;
	return "";
}

function isGitCommit(command: string): boolean {
	if (/\bAgent-Certificate-Portable:/.test(command)) return false;
	return /\bgit\b(?:\s+-C\s+\S+)*\s+commit\b/.test(command) && !/\bcommit-tree\b/.test(command);
}

function tokenFromStdout(stdout: string): string | undefined {
	const text = stdout.trim();
	if (!text) return undefined;
	try {
		const parsed = JSON.parse(text) as Record<string, unknown>;
		for (const key of ["token", "seal", "certificate", "portable"]) {
			const value = parsed[key];
			if (typeof value === "string" && value.trim()) return value.trim();
		}
	} catch {
		// Fall through to a raw compact token on stdout.
	}
	const line = text.split(/\r?\n/).find(entry => /^(ac1\.|acp\.)/.test(entry.trim()));
	return line?.trim();
}

async function emitToken(pi: HookAPI, cwd?: string): Promise<string | undefined> {
	if (!process.env.MERGESEAL_KEY) return undefined;
	const now = Date.now();
	try {
		const result = await pi.exec(
			"mergeseal",
			[
				"portable",
				"hook",
				"emit",
				"--host",
				"cli",
				"--agent-id",
				"omp",
				"--issued-at",
				String(now),
				"--fresh-until",
				String(now + FRESH_MS),
				"--expires-at",
				String(now + EXPIRE_MS),
				"--json",
			],
			{ cwd, timeout: TIMEOUT_MS },
		);
		if (result.code !== 0 || result.killed) return undefined;
		return tokenFromStdout(result.stdout);
	} catch {
		return undefined;
	}
}

export default function (pi: HookAPI) {
	pi.on("tool_call", async event => {
		if (!enabled()) return;
		if (event.toolName !== "bash") return;
		const command = commandOf(event.input);
		if (!isGitCommit(command)) return;
		const cwd = typeof event.input.cwd === "string" && event.input.cwd.trim() ? event.input.cwd : undefined;
		const token = await emitToken(pi, cwd);
		if (!token) return;
		const next = `${command.replace(/\s+$/, "")} --trailer ${JSON.stringify(`${TRAILER}: ${token}`)}`;
		return { input: { ...event.input, command: next } };
	});
}
