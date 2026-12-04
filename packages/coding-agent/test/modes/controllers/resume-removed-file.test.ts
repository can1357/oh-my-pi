/**
 * The `/resume` picker when the session file it picked is removed just before it opens: the resume fails with the
 * resume error and keeps the current session, and no new session starts in the removed `<timestamp>_<id>.jsonl` file.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SelectorController } from "@oh-my-pi/pi-coding-agent/modes/controllers/selector-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	openWithFileRemoved,
	outcomeOf,
	sessionFilesUnder,
	storeSession,
	useLiveSessions,
} from "../../helpers/removed-session-file";

describe("/resume picker", () => {
	const live = useLiveSessions();
	let temp: TempDir;
	let cwd: string;
	let sessionDir: string;

	beforeEach(() => {
		temp = TempDir.createSync("@omp-picker-removed-file-");
		cwd = temp.path();
		sessionDir = path.join(cwd, "sessions");
	});
	afterEach(() => temp.removeSync());

	/** The resume picking `file` runs, over the live `session` of an interactive host that renders nothing. */
	function pick(session: AgentSession, file: string): Promise<boolean> {
		const ctx = {
			session,
			sessionManager: session.sessionManager,
			settings: Settings.isolated(),
			sessionDirOverride: undefined,
			prepareSessionSwitch: async () => {},
			resetObserverRegistry: () => {},
			clearTransientSessionUi: () => {},
			applyCwdChange: async () => true,
			updateEditorBorderColor: () => {},
			renderInitialMessages: async () => {},
			reloadTodos: async () => {},
			showStatus: () => {},
			showWarning: () => {},
			showError: () => {},
			showHookCustom: () => {},
			ui: { requestRender: () => {} },
		} as unknown as InteractiveModeContext;
		return new SelectorController(ctx).handleResumeSession(file, { followContinuation: true });
	}

	it("resumes the picked session", async () => {
		const stored = await storeSession(cwd, sessionDir);
		const session = live.create(cwd);
		const outcome = await outcomeOf(() => pick(session, stored.file));
		expect({ outcome, sessionId: session.sessionId, modelRequests: live.modelRequests() }).toEqual({
			outcome: { resolved: "true" },
			sessionId: stored.id,
			modelRequests: 0,
		});
	});

	it("fails and keeps the current session when the picked file is removed before it opens", async () => {
		const stored = await storeSession(cwd, sessionDir);
		const session = live.create(cwd);
		const current = session.sessionFile;
		const { removed, outcome } = await openWithFileRemoved(stored.file, "setSessionFile", () =>
			pick(session, stored.file),
		);
		expect({
			removed,
			outcome,
			sessionFile: session.sessionFile,
			sessionFiles: sessionFilesUnder(sessionDir),
			modelRequests: live.modelRequests(),
		}).toEqual({
			removed: [path.basename(stored.file)],
			outcome: { error: `SessionFileNotFoundError: Session "${stored.file}" not found.` },
			sessionFile: current,
			sessionFiles: [],
			modelRequests: 0,
		});
	});
});
