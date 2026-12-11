import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { getEditStore } from "@oh-my-pi/pi-coding-agent/edit/store";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { EditStore, hashlineFileHash } from "@oh-my-pi/pi-natives";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

const ADVISOR_MODEL = "anthropic/claude-sonnet-4-5";
const ADVISOR_ROSTER = [{ name: "reviewer", model: ADVISOR_MODEL }];

/** The tool session a tool runs against: the sdk-built host context, not the AgentSession's own lazy field. */
const toolSessionOf = (tool: object | undefined): ToolSession => Reflect.get(tool ?? {}, "session");
const advisorRead = (session: AgentSession) =>
	session.getAdvisorAgent()?.state.tools.find(tool => tool.name === "read");

describe("sdk edit-store session reset", () => {
	let kit: LeanSessionKit;
	let file: string;
	beforeEach(() => {
		kit = new LeanSessionKit("omp-edit-store-reset-", { keys: ["anthropic"] });
		file = kit.dir.join("a.rs");
	});
	afterEach(() => kit[Symbol.asyncDispose](), 60_000);

	function createSession(): Promise<AgentSession> {
		const dir = kit.dir.path();
		const settings = Settings.isolated({
			"edit.mode": "hashline",
			"browser.enabled": false,
			"computer.enabled": false,
			"compaction.enabled": false,
			"todo.enabled": false,
		});
		settings.setModelRole("default", ADVISOR_MODEL);
		return kit.start({
			sessionManager: SessionManager.create(dir, dir),
			agentRegistry: new AgentRegistry(),
			settings,
			model: getBundledModel("anthropic", "claude-sonnet-4-5"),
			workspaceTree: { rootPath: dir, rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
			skipPythonPreflight: undefined,
		});
	}

	/** Starts the session's default advisor and returns the edit store its `read` records into. */
	function startAdvisor(session: AgentSession) {
		session.settings.setModelRole("advisor", ADVISOR_MODEL);
		expect(session.setAdvisorEnabled(true)).toBe(true);
		const toolSession = toolSessionOf(advisorRead(session));
		return { toolSession, store: getEditStore(toolSession) };
	}

	/** A closed store hands a late call its tag back but keeps nothing. */
	function expectClosed(store: EditStore) {
		expect(store.headText(file)).toBeNull();
		expect(store.recordSnapshot(file, "recorded late\n", undefined)).toBe(hashlineFileHash("recorded late\n"));
		expect(store.headText(file)).toBeNull();
	}

	it("clears and closes the tool-side and advisor hashline stores on /new so stale tags stop resolving (#13370)", async () => {
		const session = await createSession();
		const toolSession = toolSessionOf(session.getToolByName("read"));
		const toolStore = getEditStore(toolSession);
		const tag = toolStore.recordSnapshot(file, "alpha\nbeta\n", undefined);
		expect(toolStore.byHashText(file, tag)).toBe("alpha\nbeta\n");
		const advisorStore = startAdvisor(session).store;
		advisorStore.recordSnapshot(file, "read by the advisor\n", undefined);
		expect(advisorStore.headText(file)).toBe("read by the advisor\n");

		await session.newSession();

		// The tool session starts a fresh conversation state: the stale tag can't be "issued in this session".
		expect(getEditStore(toolSession).byHashText(file, tag)).toBeNull();
		// The replaced stores are emptied and closed, or they keep snapshots until a collection their small JS wrappers
		// never trigger, and a tool call in flight at /new records into them afterwards.
		expectClosed(toolStore);
		expectClosed(advisorStore);
	}, 30_000);

	it("an advisor rebuild closes the old advisor's edit store and leaves the rebuilt one's open", async () => {
		const session = await createSession();
		await Bun.write(file, "read by the rebuilt advisor\n");
		const old = startAdvisor(session);
		old.store.recordSnapshot(file, "read by the old advisor\n", undefined);

		// A WATCHDOG.yml edit rebuilds the roster, as do role changes, context reloads and toggles.
		session.applyAdvisorConfigs(ADVISOR_ROSTER, undefined);

		expect(toolSessionOf(advisorRead(session))).not.toBe(old.toolSession);
		// The rebuild aborted the old advisor's turn; a read still in flight records through its own tool session.
		expectClosed(getEditStore(old.toolSession));
		await advisorRead(session)!.execute("rebuilt-advisor-read", { path: file });
		expect(getEditStore(toolSessionOf(advisorRead(session))).headText(file)).toBe("read by the rebuilt advisor\n");
	}, 30_000);

	it("dispose clears and closes a session's edit stores", async () => {
		// Regression: a parked subagent's disposed session kept its edit stores full (up to 64 MiB of native snapshots
		// each) and a tool call in flight at dispose filled them again. The read tool snapshots into the tool session's
		// store, and so do `@file` mentions in an sdk-built session; one built without a tool session keeps mentions in
		// its own. Each store either holds a snapshot at dispose, or no call made it yet, and then the store a late
		// call's getter finds must not be an open one.
		const late = "recorded by a late call\n";
		const seen: Record<string, Record<string, string | null>> = {};
		for (const recordedBeforeDispose of [true, false]) {
			const session = await createSession();
			await Bun.write(file, "on disk\n");
			const toolSession = toolSessionOf(session.getToolByName("read"));
			const stores: Array<[string, () => EditStore]> = [
				["tool session's store", () => getEditStore(toolSession)],
				["session's own store", () => (session.editStore ??= new EditStore())],
			];
			if (recordedBeforeDispose) {
				for (const [, store] of stores) store().recordSnapshot(file, "recorded before dispose\n", undefined);
			} else {
				expect(toolSession.state?.editStore).toBeUndefined();
				expect(session.editStore).toBeUndefined();
			}

			await session.dispose();

			for (const [name, store] of stores) {
				const released = store();
				const row: Record<string, string | null> = {};
				if (recordedBeforeDispose) row.keptAtDispose = released.headText(file);
				row.lateTag = released.recordSnapshot(file, late, undefined);
				row.keptLate = released.headText(file);
				row.lateFileTag = released.recordSnapshotFile(file);
				seen[`${name}, ${recordedBeforeDispose ? "recorded before dispose" : "not made before dispose"}`] = row;
			}
		}
		// One assertion, so a failure shows every row.
		const closed = { lateTag: hashlineFileHash(late), keptLate: null, lateFileTag: null };
		expect(seen).toEqual({
			"tool session's store, recorded before dispose": { keptAtDispose: null, ...closed },
			"session's own store, recorded before dispose": { keptAtDispose: null, ...closed },
			"tool session's store, not made before dispose": closed,
			"session's own store, not made before dispose": closed,
		});
	}, 60_000);
});
