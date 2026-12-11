import type { Settings } from "../config/settings";
import type { AgentSession } from "../session/agent-session";
import type { SessionManager } from "../session/session-manager";
import { localBackend } from "./local-backend";
import { offBackend } from "./off-backend";
import type { MemoryBackend } from "./types";

import { cfgMemoryBackend } from "./settings";

/** Combine a backend's developer instructions and active recall block for `/memory view` or advisors. */
export async function buildMemoryPromptPayload(
	backend: MemoryBackend,
	agentDir: string,
	cwd: string,
	settings: Settings,
	session?: AgentSession,
	taskDepth?: number,
	sessionManager?: SessionManager,
): Promise<string | undefined> {
	const instructions = await backend.buildDeveloperInstructions(
		agentDir,
		cwd,
		settings,
		session,
		taskDepth,
		sessionManager,
	);
	const recall = backend.buildRecallPromptBlock?.(settings, session, taskDepth);
	return [instructions, recall].filter(Boolean).join("\n\n") || undefined;
}

/**
 * Pick the active memory backend for a Settings instance.
 *
 * Selection rules (single source of truth — every memory consumer routes
 * through this):
 *   - `memory.backend === "hindsight"`  → Hindsight remote memory
 *   - `memory.backend === "mnemopi"`  → local Mnemopi SQLite memory
 *   - `memory.backend === "sharpshooter"` → friction-gated project decision memory
 *   - `memory.backend === "local"`      → local rollout summary pipeline
 *   - everything else                   → no-op
 *
 * `memories.enabled` remains accepted only as a legacy migration input. Once
 * a config is loaded, `memory.backend` is the sole runtime selector.
 */
export async function resolveMemoryBackend(settings: Settings): Promise<MemoryBackend> {
	const id = cfgMemoryBackend.get(settings);
	if (id === "hindsight") return (await import("../hindsight/backend")).hindsightBackend;
	if (id === "mnemopi") return (await import("../mnemopi/backend")).mnemopiBackend;
	if (id === "sharpshooter") return (await import("../sharpshooter/backend")).sharpshooterBackend;
	if (id === "local") return localBackend;
	return offBackend;
}
