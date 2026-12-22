import { vi } from "bun:test";
import * as path from "node:path";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { resultText as textOutput, toolSession } from "./ucodingagen7";

export { textOutput };

export function fileToolSession(cwd: string, overrides: Partial<ToolSession> = {}): ToolSession {
	return toolSession(cwd, {
		getSessionFile: () => path.join(cwd, "session.jsonl"),
		getSessionSpawns: () => "*",
		getArtifactsDir: () => path.join(cwd, "artifacts"),
		allocateOutputArtifact: async () => ({ id: "artifact-1", path: path.join(cwd, "artifact-1.log") }),
		enableLsp: false,
		...overrides,
	});
}

export function dictationEditor() {
	return {
		insertText: vi.fn(),
		setVolatileText: vi.fn(),
		clearVolatileText: vi.fn(),
		commitVolatileText: vi.fn(),
		submit: vi.fn(),
		deleteBeforeCursor: vi.fn(),
	};
}

export function dictationOptions() {
	return { showWarning: vi.fn(), showStatus: vi.fn(), clearStatus: vi.fn(), onStateChange: vi.fn() };
}
