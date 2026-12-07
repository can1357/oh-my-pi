import { expect } from "bun:test";
import * as path from "node:path";
import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import type { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EditTool } from "@oh-my-pi/pi-coding-agent/edit";
import type { ClientBridge } from "@oh-my-pi/pi-coding-agent/session/client-bridge";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";

// Forty lines `line N: value_N`, so every row's content names its own number.
export const SOURCE = `${Array.from({ length: 40 }, (_, i) => `line ${i + 1}: value_${i + 1}`).join("\n")}\n`;

// A bash footer line: `[path#TAG] line(s) <ranges>`.
export const FOOTER = /^\[([^\]#]+)#([0-9A-F]{4})\] lines? (.+)$/gm;

export function textOutput(result: AgentToolResult<unknown>): string {
	return result.content
		.filter(c => c.type === "text")
		.map(c => c.text)
		.join("\n");
}

export function footers(text: string): { path: string; header: string; lines: string }[] {
	return [...text.matchAll(FOOTER)].map(match => ({
		path: match[1],
		header: `[${match[1]}#${match[2]}]`,
		lines: match[3],
	}));
}

export async function edit(session: ToolSession, input: string): Promise<string> {
	return textOutput(await new EditTool(session, "hashline").execute("edit", { input }));
}

/**
 * Takes a tag for `file` (relative to the session cwd) from a read of line 1 only, then expects an edit anchored on
 * `line` (not 1) to be rejected as never displayed, leaving the file unchanged.
 */
export async function expectLineUnseen(session: ToolSession, file: string, line: number): Promise<void> {
	const absolute = path.join(session.cwd, file);
	const before = await Bun.file(absolute).text();
	const read = textOutput(await new ReadTool(session).execute("read", { path: `${file}:1` }));
	const header = read.split("\n")[0];
	expect(header).toMatch(/^\[[^\]#]+#[0-9A-F]{4}\]$/);
	expect(await edit(session, `${header}\nPUT ${line}.=${line}:\n+changed\n`)).toContain("never displayed");
	expect(await Bun.file(absolute).text()).toBe(before);
}

export interface BashSeenLinesSessionOptions {
	/** Settings layered over the defaults: hashline edits, no async jobs, no auto-background, no interceptor. */
	settings?: Record<string, unknown>;
	asyncJobManager?: AsyncJobManager;
	clientBridge?: ClientBridge;
}

export function createSession(cwd: string, options: BashSeenLinesSessionOptions = {}): ToolSession {
	return {
		cwd,
		hasUI: false,
		skills: [],
		getSessionFile: () => path.join(cwd, "session.jsonl"),
		getSessionId: () => cwd,
		getSessionSpawns: () => "*",
		getArtifactsDir: () => path.join(cwd, "artifacts"),
		getClientBridge: () => options.clientBridge,
		asyncJobManager: options.asyncJobManager,
		settings: Settings.isolated({
			"edit.mode": "hashline",
			"async.enabled": false,
			"bash.autoBackground.enabled": false,
			"bashInterceptor.enabled": false,
			...options.settings,
		}),
	} as unknown as ToolSession;
}
