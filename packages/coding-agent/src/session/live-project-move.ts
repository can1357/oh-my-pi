import { agentPauseGate } from "@oh-my-pi/pi-agent-core";
import { getProjectDir, logger, setProjectDir } from "@oh-my-pi/pi-utils";
import { localAgentSessions } from "../thread/session-directory";
import type { Settings } from "../config/settings";
import { AgentRegistry } from "../registry/agent-registry";
import type { AgentSession } from "./agent-session";
import type { ArtifactManagerApi } from "./artifacts";
import { rescopeSessionToCwd } from "./cwd-rescope";
import { type MoveControl, remapMovePath } from "./move-control";
import { SessionManager } from "./session-manager";

type MovableArtifacts = Required<Pick<ArtifactManagerApi, "projectMoveWriter" | "adoptProjectPaths">>;

interface FrozenRealm {
	token: string;
	projectDir: string;
	releasePause: () => void;
	journals: Set<SessionManager>;
	artifacts: Set<MovableArtifacts>;
	sessions: Set<AgentSession>;
	settings: Set<Settings>;
	/** Resources already rebound by a (possibly only partially successful) moved delivery. */
	rebound: Set<object>;
	rescoped: Set<AgentSession>;
	committed: boolean;
	adopted: boolean;
}

let realm: FrozenRealm | undefined;
let controlTail = Promise.resolve();

/** Control notifications are ordered, independent of chat, and acknowledged only after the operation settles. */
export function applyMoveControl(control: MoveControl): Promise<void> {
	const result = controlTail.then(() => apply(control));
	controlTail = result.catch(() => {});
	return result;
}

async function apply(control: MoveControl): Promise<void> {
	if (realm && realm.token !== control.token) throw new Error("This runtime is still frozen for a different move");
	if (control.phase === "freeze") {
		if (realm?.committed) throw new Error("Cannot add writers to a committed move");
		const journals = new Set(SessionManager.projectMoveManagers(new Set(control.ids)));
		const files = new Set(Array.from(journals, journal => journal.getSessionFile()));
		const roots = new Set(Array.from(journals, journal => journal.getArtifactsDir()));
		const sessions: AgentSession[] = [];
		for (const session of localAgentSessions()) {
			const journal = session.sessionManager;
			if (session.isDisposed) {
				if (journals.has(journal)) throw new Error(`Cannot freeze session ${session.sessionId} during disposal`);
				continue;
			}
			const parent = journal.getHeader()?.parentSession;
			const root = journal.getArtifactsDir();
			if (journals.has(journal) || (parent && files.has(parent)) || (root && roots.has(root))) {
				journals.add(journal);
				sessions.push(session);
			}
		}

		const transaction = (realm ??= {
			token: control.token,
			projectDir: getProjectDir(),
			releasePause: agentPauseGate.hold(),
			journals: new Set(),
			artifacts: new Set(),
			sessions: new Set(),
			settings: new Set(),
			rebound: new Set(),
			rescoped: new Set(),
			committed: false,
			adopted: false,
		});
		for (const session of sessions) {
			if (transaction.sessions.has(session)) continue;
			session.holdProjectMoveInput();
			transaction.sessions.add(session);
		}
		// Check each runtime after all loops have been told to park. No descriptor is taken away
		// from a tool or provider still finishing its current call.
		const cancel = new AbortController();
		const signal = AbortSignal.any([cancel.signal, AbortSignal.timeout(20_000)]);
		try {
			await Promise.all(sessions.map(session => session.awaitProjectMoveSafePoint(signal)));
		} finally {
			cancel.abort();
		}
		for (const session of sessions) {
			if (transaction.settings.has(session.settings)) continue;
			await session.settings.freezeProjectWrites();
			transaction.settings.add(session.settings);
		}
		for (const journal of journals) {
			if (transaction.journals.has(journal)) continue;
			const artifacts = journal.getArtifactManager();
			if (!artifacts.projectMoveWriter || !artifacts.adoptProjectPaths) {
				throw new Error(`Session ${journal.getSessionId()} has an uncooperative artifact writer`);
			}
			const movable = artifacts as MovableArtifacts;
			if (!transaction.artifacts.has(movable)) {
				movable.projectMoveWriter.freeze();
				transaction.artifacts.add(movable);
			}
			await journal.freezeProjectJournal();
			transaction.journals.add(journal);
		}
		return;
	}

	if (!realm) {
		if (control.phase === "thaw") return; // Freeze was refused before any hold was acquired.
		throw new Error("Cannot adopt moved paths without frozen writers");
	}
	if (control.phase === "moved") {
		if (realm.adopted) return;
		realm.committed = true;
		// Validate all persisted journals before changing a single manager's expectation or reopening anything.
		for (const journal of realm.journals)
			journal.verifyProjectJournal(realm.rebound.has(journal) ? [] : control.paths);
		for (const artifacts of realm.artifacts) {
			if (realm.rebound.has(artifacts)) continue;
			artifacts.adoptProjectPaths(control.paths);
			realm.rebound.add(artifacts);
		}
		for (const journal of realm.journals) {
			if (realm.rebound.has(journal)) continue;
			journal.adoptProjectJournal(control.paths);
			realm.rebound.add(journal);
		}
		AgentRegistry.global().adoptProjectPaths(control.token, control.paths);
		const project = remapMovePath(realm.projectDir, control.paths);
		if (project !== realm.projectDir) setProjectDir(project);
		for (const session of realm.sessions) {
			if (realm.rescoped.has(session)) continue;
			if (!realm.rebound.has(session)) {
				session.adoptProjectReferences(control.paths);
				realm.rebound.add(session);
			}
			const cwd = session.sessionManager.getCwd();
			const warning = await rescopeSessionToCwd(session, session.settings, cwd);
			if (warning) logger.warn(warning, { cwd, session: session.sessionId });
			realm.rescoped.add(session);
		}
		realm.adopted = true;
		return;
	}

	if (realm.committed && !realm.adopted) throw new Error("Committed paths were not adopted; writers remain frozen");
	for (const journal of realm.journals) journal.verifyProjectJournal([], !realm.committed);
	for (const journal of realm.journals) journal.thawProjectJournal();
	for (const artifacts of realm.artifacts) artifacts.projectMoveWriter.thaw();
	for (const settings of realm.settings) settings.thawProjectWrites();
	for (const session of realm.sessions) session.releaseProjectMoveInput();
	realm.releasePause();
	realm = undefined;
}
