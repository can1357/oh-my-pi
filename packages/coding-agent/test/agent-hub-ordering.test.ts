/**
 * Regression: the agent hub keeps its initial status/recency order while open,
 * regardless of heartbeats; newly spawned agents appear above existing rows.
 */
import { afterEach, describe, expect, it, setSystemTime, vi } from "bun:test";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { createAgentHubRuntime } from "@oh-my-pi/pi-coding-agent/modes/agent-hub-runtime";
import { type AgentRef, AgentRegistry, type RegisterInput } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import {
	type ObservableSession,
	SessionObserverRegistry,
} from "@oh-my-pi/pi-coding-agent/task/session-observer-registry";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { AgentActivityIndex, type AgentActivityRow } from "../src/activity";
import { agentColored, agentColorHex, agentPalette } from "../src/ui/tools/agent-identity";
import { localDateTime } from "../src/ui/overlays/pickers/agent-hub-model";
import { type HubProps, type MountedHub, mountAgentHub } from "./helpers/agent-hub";
import { paintedIn } from "./helpers/layer-terminal";

/** The terminal size the next hub mounts on. */
const size = { columns: 120, rows: 24 };
const mounted: MountedHub[] = [];

function setSize(columns: number, rows = 24): void {
	size.columns = columns;
	size.rows = rows;
}

function makeHub(agents: AgentRegistry, overrides: Partial<HubProps<AgentRef>> = {}): MountedHub {
	const hub = mountAgentHub(
		{
			...createAgentHubRuntime({ settings: Settings.isolated(), registry: agents }),
			observers: new SessionObserverRegistry(),
			onDone: () => {},
			registry: agents,
			irc: new IrcBus(agents),
			focusAgent: async () => {},
			manageActivityLive: !overrides.activity,
			...overrides,
		},
		{ ...size },
	);
	mounted.push(hub);
	return hub;
}

const live = (): AgentSession => ({}) as AgentSession;

/** Registers a `sub` agent named after its id, optionally at a fixed clock time. */
function reg(agents: AgentRegistry, id: string, input: Partial<RegisterInput> = {}, at?: number): AgentRef {
	if (at !== undefined) setSystemTime(at);
	return agents.register({ id, displayName: id, kind: "sub", session: null, ...input });
}

function observed(id: string, progress: object, extra: Partial<ObservableSession> = {}): ObservableSession {
	return {
		id,
		kind: "subagent",
		label: id,
		status: "active",
		lastUpdate: Date.now(),
		progress: progress as never,
		...extra,
	};
}

function observersWith(...sessions: ObservableSession[]): SessionObserverRegistry {
	const observers = new SessionObserverRegistry();
	vi.spyOn(observers, "getSessions").mockReturnValue(sessions);
	return observers;
}

function text(hub: MountedHub, width = 120): string {
	return Bun.stripANSI(hub.render(width).join("\n"));
}

const ROSTER_ENTRY_PATTERN = /^(❯| ) (?:(?:(?:│ {3}| {4})*)(?:├── |└── ))?(\S+) (\S+)/u;
function rosterEntryMatch(cell: string | undefined): RegExpExecArray | null {
	if (!cell) return null;
	const match = ROSTER_ENTRY_PATTERN.exec(cell);
	return match?.[2] === "│" ? null : match;
}

function rosterCell(raw: string): string | undefined {
	const line = Bun.stripANSI(raw);
	if (!line.startsWith("│ ")) return undefined;
	const divider = line.indexOf("│", Math.max(2, Math.floor(line.length / 3)));
	if (divider < 0) return undefined;
	return line.slice(2, Math.max(2, divider - 1));
}

function renderedAgentRows(hub: MountedHub, width = 120): { id: string; selected: boolean }[] {
	// `<cursor> <status-glyph> [tree-prefix] <id> …`; continuation rows may
	// carry `│` in the status column and are rejected by rosterEntryMatch.
	const rows: { id: string; selected: boolean }[] = [];
	for (const raw of hub.render(width)) {
		const match = rosterEntryMatch(rosterCell(raw));
		if (match) rows.push({ id: match[3]!, selected: match[1] === "❯" });
	}
	return rows;
}

function renderedAgentIds(hub: MountedHub): string[] {
	return renderedAgentRows(hub).map(row => row.id);
}

function selectedAgentId(hub: MountedHub): string | undefined {
	return renderedAgentRows(hub).find(row => row.selected)?.id;
}

function renderedRosterEntry(hub: MountedHub, id: string, width: number): string {
	const cells = hub.render(width).map(rosterCell);
	const start = cells.findIndex(cell => rosterEntryMatch(cell)?.[3] === id);
	expect(start).toBeGreaterThanOrEqual(0);
	const entry: string[] = [];
	for (let i = start; i < cells.length; i++) {
		const cell = cells[i];
		if (cell === undefined || cell.trim().length === 0) break;
		if (i > start && rosterEntryMatch(cell)) break;
		entry.push(cell.trimEnd());
	}
	return entry.join("\n");
}

function headerLine(hub: MountedHub, id: string, width = 120): string {
	const line = hub.render(width).find(raw => rosterEntryMatch(rosterCell(raw))?.[3] === id);
	if (!line) throw new Error(`No rendered roster header for ${id}`);
	return line;
}

/** The foreground SGR of an agent's identity colour. */
function identitySgr(id: string): string {
	const colored = agentColored(currentTheme(), id, "");
	return colored.slice(0, colored.indexOf("\x1b[39m"));
}

describe("Agent hub row ordering", () => {
	afterEach(() => {
		for (const hub of mounted.splice(0)) hub.dispose();
		vi.useRealTimers();
		setSystemTime();
		vi.restoreAllMocks();
		setSize(120);
		AgentRegistry.resetGlobalForTests();
	});

	it("renders a useful empty state before any task agents exist", () => {
		const rendered = text(makeHub(new AgentRegistry()));
		expect(rendered).toContain("No agents in this session");
		expect(rendered).toContain("Finished, parked, and killed subagents remain with the session");
		expect(rendered).toContain("Resume that session with omp-dev --continue, or spawn a task here.");
	});

	it("captures initial ranking when agents load after empty construction", () => {
		vi.useFakeTimers();
		const agents = new AgentRegistry();
		const hub = makeHub(agents);
		expect(renderedAgentIds(hub)).toEqual([]);

		reg(agents, "Parked", { status: "parked" }, 3000);
		reg(agents, "Older", { session: live() }, 1000);
		reg(agents, "Newer", { session: live() }, 2000);
		vi.advanceTimersByTime(100);
		expect(renderedAgentIds(hub)).toEqual(["Newer", "Older", "Parked"]);
	});

	it("pins existing rows across activity changes and puts new agents at the top", () => {
		vi.useFakeTimers();
		const agents = new AgentRegistry();
		reg(agents, "A", { session: live() }, 1000);
		const sessionB = live();
		reg(agents, "B", { session: sessionB }, 2000);
		reg(agents, "C", { session: live() }, 3000);

		const hub = makeHub(agents);
		// Captured once on open: status then recency (most-recent first).
		expect(renderedAgentIds(hub)).toEqual(["C", "B", "A"]);
		hub.handleInput("j");
		expect(selectedAgentId(hub)).toBe("B");

		// A heartbeat and B's status change must not move existing rows.
		setSystemTime(4000);
		agents.setActivity("A", "still running");
		agents.setStatus("B", "idle");
		reg(agents, "D", { session: live(), status: "parked" }, 5000);
		reg(agents, "E", { session: live() }, 6000);
		// One coalesced refresh: new agents use the existing status/recency
		// ranking, but both precede the frozen roster.
		expect(renderedAgentIds(hub)).toEqual(["C", "B", "A"]);
		vi.advanceTimersByTime(100);
		expect(renderedAgentIds(hub)).toEqual(["E", "D", "C", "B", "A"]);
		expect(selectedAgentId(hub)).toBe("B");

		// Further tool activity cannot displace either newcomer.
		setSystemTime(7000);
		agents.setActivity("A", "active again");
		vi.advanceTimersByTime(100);
		expect(renderedAgentIds(hub)).toEqual(["E", "D", "C", "B", "A"]);
		expect(selectedAgentId(hub)).toBe("B");

		// Reusing an unregistered id creates a new generation at the top,
		// rather than reclaiming the previous generation's old rank.
		agents.unregister("B", sessionB);
		reg(agents, "B", { displayName: "Beta 2", session: live() });
		vi.advanceTimersByTime(100);
		expect(renderedAgentIds(hub)).toEqual(["B", "E", "D", "C", "A"]);
	});

	it("keeps rows still while saved agents load; found agents rank in place, new generations go on top", async () => {
		vi.useFakeTimers();
		const agents = new AgentRegistry();
		reg(agents, "A", { session: live() }, 1000);
		reg(agents, "B", { session: live() }, 2000);
		const killed = reg(agents, "Killed", { status: "aborted" });
		setSystemTime(3000);
		const load = Promise.withResolvers<void>();
		const hub = makeHub(agents, { sessionFile: "/tmp/hub/session.jsonl", loadPersisted: () => load.promise });
		expect(renderedAgentIds(hub)).toEqual(["B", "A", "Killed"]);
		hub.handleInput("j");
		expect(selectedAgentId(hub)).toBe("A");

		// A heartbeat during the scan must not move the rows.
		setSystemTime(4000);
		agents.setActivity("A", "still running");
		vi.advanceTimersByTime(100);
		expect(renderedAgentIds(hub)).toEqual(["B", "A", "Killed"]);
		expect(selectedAgentId(hub)).toBe("A");

		// An agent the scan finds takes its place in the ranking; a spawn, still without
		// its session, goes on top.
		reg(agents, "Saved", { status: "parked", lastActivity: 900 }, 5000);
		reg(agents, "Fresh", { status: "running" });
		vi.advanceTimersByTime(100);
		expect(renderedAgentIds(hub)).toEqual(["Fresh", "B", "A", "Saved", "Killed"]);
		expect(selectedAgentId(hub)).toBe("A");

		// A killed agent reopened during the scan is a new generation, not a saved one.
		expect(agents.reopen("Killed", killed)).toBeDefined();
		vi.advanceTimersByTime(100);
		expect(renderedAgentIds(hub)).toEqual(["Killed", "Fresh", "B", "A", "Saved"]);

		load.resolve();
		await hub.handle.persistedReady;
		expect(renderedAgentIds(hub)).toEqual(["Killed", "Fresh", "B", "A", "Saved"]);

		// Once the scan is over, a parked agent that appears is a spawn that already finished.
		reg(agents, "Late", { status: "parked" });
		vi.advanceTimersByTime(100);
		expect(renderedAgentIds(hub)).toEqual(["Late", "Killed", "Fresh", "B", "A", "Saved"]);
	});

	it("filters agents with a fuzzy query and clears on Escape", () => {
		vi.useFakeTimers();
		const agents = new AgentRegistry();
		reg(agents, "alpha-one", { displayName: "Alpha", session: live() });
		reg(agents, "beta-two", { displayName: "Beta", session: live() });
		const hub = makeHub(agents);
		expect(renderedAgentIds(hub)).toEqual(["alpha-one", "beta-two"]);
		for (const key of "/ap") hub.handleInput(key);
		expect(renderedAgentIds(hub)).toEqual(["alpha-one"]);
		hub.handleInput("\u001b");
		expect(renderedAgentIds(hub)).toEqual(["alpha-one", "beta-two"]);
	});

	it("filters agents by their displayed task rather than hidden assignment text", () => {
		const agents = new AgentRegistry();
		reg(agents, "Alpha", { session: live() });
		reg(agents, "Beta", { session: live() });
		const observers = observersWith(
			observed("Alpha", { assignment: "Complete assignment thoroughly: Check cache expiry" }),
			observed("Beta", { task: "Check cache expiry" }, { description: "Review startup time" }),
		);
		const hub = makeHub(agents, { observers });
		hub.handleInput("/cache expiry");
		expect(renderedAgentIds(hub)).toEqual(["Alpha"]);
		hub.press("escape");
		hub.handleInput("/thoroughly");
		expect(renderedAgentIds(hub)).toEqual([]);
	});

	it("bounds observer lookups and entry rendering to the viewport on large rosters", () => {
		setSize(120, 12);
		const agents = new AgentRegistry();
		for (let i = 0; i < 10_000; i++) reg(agents, `Agent-${i.toString().padStart(5, "0")}`, { status: "parked" });
		const observers = new SessionObserverRegistry();
		const getSessions = vi.spyOn(observers, "getSessions");
		const getSession = vi.spyOn(observers, "getSession");
		const hub = makeHub(agents, { observers });

		const expectViewportBounded = (move?: string) => {
			getSessions.mockClear();
			getSession.mockClear();
			if (move) hub.handleInput(move);
			const ids = renderedAgentIds(hub);
			expect(getSessions).not.toHaveBeenCalled();
			expect(getSession.mock.calls.length).toBeLessThanOrEqual(8);
			return ids;
		};
		// rows=12 → line budget 5; unknown usage is an explicit second line,
		// so two complete entries fit while rendering remains viewport-bounded.
		const visibleIds = expectViewportBounded();
		expect(visibleIds).toHaveLength(2);
		const rendered = text(hub);
		expect(rendered).toContain("10000 parked");
		expect(rendered).toMatch(/… \d+ more/);

		// Moving selection re-renders only the new viewport, not the whole roster.
		const afterMove = expectViewportBounded("j");
		expect(afterMove.length).toBeLessThanOrEqual(2);
		expect(afterMove).toContain(visibleIds[1]!);
	});

	it("sizes the lazy viewport by real entry height when rows have a task line", () => {
		setSize(120, 12);
		const agents = new AgentRegistry();
		for (let i = 0; i < 100; i++) reg(agents, `TaskAgent-${i.toString().padStart(3, "0")}`, { status: "parked" });
		const observers = new SessionObserverRegistry();
		// Force a second task line via observer metadata so entry height is 2.
		const getSession = vi
			.spyOn(observers, "getSession")
			.mockImplementation((id: string) => observed(id, {}, { progress: undefined, description: `task for ${id}` }));
		const hub = makeHub(agents, { observers });

		getSession.mockClear();
		const visibleIds = renderedAgentIds(hub);
		// Each entry is 2 lines; budget 5 → at most 2 full entries + probes.
		expect(visibleIds.length).toBeGreaterThan(0);
		expect(visibleIds.length).toBeLessThanOrEqual(3);
		expect(getSession.mock.calls.length).toBeLessThanOrEqual(6);
		expect(text(hub)).toContain("task for");
	});

	it("truncates lines and sanitizes newlines to prevent terminal wrapping", () => {
		setSize(80);
		const agents = new AgentRegistry();
		reg(agents, "RevAgentStream", { displayName: "Agent runtime + compaction reviewer\u0007", session: live() });
		const observers = observersWith(
			observed(
				"RevAgentStream",
				{ currentTool: "bash", currentToolArgs: "\x1b[2Jdangerous args" },
				{ description: "Complete the assignment below, thoroughly:\n- check performance\n- check leaks" },
			),
		);
		const hub = makeHub(agents, { observers });

		const lines = hub.render(80);
		expect(lines.join("\n")).not.toContain("\u0007");
		for (const line of lines) {
			expect(Bun.stripANSI(line)).not.toMatch(/[\r\n]/);
			expect(visibleWidth(line)).toBeLessThanOrEqual(80);
		}
		hub.handleInput("\t");
		const details = hub.render(80).join("\n");
		expect(details).not.toContain("\x1b[2J");
		expect(details).toContain("dangerous args");
	});

	it("fits the fullscreen table to short terminals and windows large registries", () => {
		setSize(80, 10);
		const agents = new AgentRegistry();
		for (let i = 0; i < 50; i++) reg(agents, `Agent${i}`, { session: live() });
		const observers = new SessionObserverRegistry();
		const sessions = vi.spyOn(observers, "getSessions").mockReturnValue([]);
		const lines = makeHub(agents, { observers }).render(80);
		expect(lines.length).toBe(10);
		expect(sessions.mock.calls.length).toBeLessThan(agents.list().length);
		expect(Bun.stripANSI(lines.join("\n"))).toContain("…");
	});

	it("matches fullscreen menu mouse selection, wheel, and activation", async () => {
		const agents = new AgentRegistry();
		reg(agents, "Alpha", { session: live() }, 1_000);
		reg(agents, "Beta", { session: live() }, 2_000);
		reg(agents, "Gamma", { session: live() }, 3_000);
		const focused: string[] = [];
		const done = vi.fn();
		const hub = makeHub(agents, { onDone: done, focusAgent: async id => void focused.push(id) });

		expect(selectedAgentId(hub)).toBe("Gamma");
		hub.handleInput("\x1b[<65;4;4M");
		expect(selectedAgentId(hub)).toBe("Beta");

		const alphaRow = hub.render(120).findIndex(line => /^│ {3}\S+ Alpha/u.test(Bun.stripANSI(line))) + 1;
		expect(alphaRow).toBeGreaterThan(0);
		// A click outside the roster column neither selects nor activates.
		hub.handleInput(`\x1b[<0;110;${alphaRow}M`);
		expect(selectedAgentId(hub)).toBe("Beta");
		expect(focused).toEqual([]);
		hub.handleInput(`\x1b[<0;4;${alphaRow}M`);
		await Promise.resolve();
		expect(selectedAgentId(hub)).toBe("Alpha");
		expect(focused).toEqual(["Alpha"]);
		expect(done).toHaveBeenCalledTimes(1);
	});

	it.each([
		// Observer-only (collab guest) rows have no live session: the badge comes from executor progress.
		{ name: "observer-only row", session: null, progressModel: "openai/gpt-4o", expected: "openai/gpt-4o" },
		// A served fallback reads off the session attribution even when nothing has served yet.
		{
			name: "armed fallback that has served nothing",
			session: {
				model: { id: "gpt-5.6-sol" },
				servingModel: { selector: "openai-codex/gpt-5.6-sol", isFallback: true },
			},
			expected: "openai-codex/gpt-5.6-sol",
		},
		// Fireworks Fast → base degrade arms no session retry state; progress carries the flag.
		{
			name: "live row without session retry state",
			session: { model: { id: "kimi-k2" }, servingModel: undefined },
			progressModel: "fireworks/kimi-k2",
			expected: "fireworks/kimi-k2",
		},
	])("flags a fallback badge for an $name", ({ session, progressModel, expected }) => {
		const agents = new AgentRegistry();
		reg(agents, "Agent", { session: session as unknown as AgentSession | null });
		const observers = new SessionObserverRegistry();
		if (progressModel) {
			vi.spyOn(observers, "getSession").mockReturnValue(
				observed("Agent", { resolvedModel: progressModel, resolvedModelIsFallback: true }),
			);
		}
		expect(text(makeHub(agents, { observers }))).toContain(`fallback → ${expected}`);
	});

	it("reads a live row's model off the session's served attribution, not its current pointer", () => {
		const agents = new AgentRegistry();
		// With a fallback armed but unproven, `model` already points at a candidate that has produced nothing.
		const session = {
			model: { id: "gpt-5.6-sol", thinking: true },
			thinkingLevel: "high",
			servingModel: { selector: "anthropic/claude-sonnet-5", isFallback: false },
		} as unknown as AgentSession;
		reg(agents, "MainAgent", { session });
		const rendered = text(makeHub(agents));
		expect(rendered).toContain("claude-sonnet-5");
		expect(rendered).not.toContain("gpt-5.6-sol");
		expect(rendered).not.toContain("fallback →");
	});

	it("names an explicit pick that has not answered yet, with the model that served before it", () => {
		const agents = new AgentRegistry();
		const session = {
			model: { id: "gpt-5.6-sol", thinking: true },
			thinkingLevel: "high",
			servingModel: {
				selector: "anthropic/claude-sonnet-5",
				isFallback: false,
				picked: { selector: "openai/gpt-5.6-sol" },
			},
		} as unknown as AgentSession;
		reg(agents, "MainAgent", { session });
		const rendered = text(makeHub(agents));
		expect(rendered).toContain("gpt-5.6-sol");
		expect(rendered).toContain("(was claude-sonnet-5)");
		expect(rendered).not.toContain("fallback →");
	});

	it("retains the live thinking level unless progress has an explicit suffix", () => {
		setSize(140);
		const agents = new AgentRegistry();
		for (const id of ["InheritedLevel", "ExplicitLevel"]) {
			reg(agents, id, { session: { thinkingLevel: ThinkingLevel.High } as unknown as AgentSession });
		}
		const observers = observersWith(
			observed("InheritedLevel", { resolvedModel: "openai/gpt-5.4" }),
			observed("ExplicitLevel", { resolvedModel: "openai/gpt-5.4:low" }),
		);
		const hub = makeHub(agents, { observers });
		const symbol = (level: string) => currentTheme().symbols.symbol(`thinking.${level}` as "thinking.high");

		const inherited = renderedRosterEntry(hub, "InheritedLevel", 140);
		expect(inherited).toContain("gpt-5.4");
		expect(inherited).toContain(symbol("high"));
		const explicit = renderedRosterEntry(hub, "ExplicitLevel", 140);
		expect(explicit).toContain("gpt-5.4");
		expect(explicit).toContain(symbol("low"));
		expect(explicit).not.toContain(symbol("high"));
	});

	it("renders aggregate usage and a selected-agent inspector without inventing change attribution", () => {
		setSize(140, 28);
		const createdAt = Date.parse("2026-08-09T20:15:00Z");
		const agents = new AgentRegistry();
		reg(agents, "Reviewer", {
			displayName: "Security Reviewer",
			parentId: "Main",
			history: {
				outputPath: "/tmp/Reviewer.md",
				patchPath: "/tmp/Reviewer.patch",
				branchName: "omp/task/Reviewer",
			},
			createdAt,
		});
		const observers = observersWith(
			observed("Reviewer", {
				status: "running",
				task: "Review the session lifecycle",
				currentTool: "read",
				currentToolArgs: "src/session/agent-session.ts",
				recentTools: [],
				recentOutput: [],
				toolCount: 27,
				requests: 12,
				tokens: 18_400,
				contextTokens: 31_000,
				contextWindow: 128_000,
				cost: 0.2134,
				durationMs: 134_000,
				resolvedModel: "openai/gpt-5.4:high",
			}),
		);
		const hub = makeHub(agents, { observers });

		const rendered = text(hub, 140);
		expect(rendered).toContain("1 running");
		expect(rendered).toContain("$0.213 · 2m14s active · 12 req · 27 tools · 18K tok");
		expect(rendered).toContain("read · src/session/agent-session.ts");
		expect(rendered).toContain("31K/128K 24%");
		// Registration time renders in local time with an explicit offset.
		const created = new Date(createdAt);
		const localDateTime = created.toLocaleString("sv-SE", {
			year: "numeric",
			month: "2-digit",
			day: "2-digit",
			hour: "2-digit",
			minute: "2-digit",
		});
		const offsetMinutes = -created.getTimezoneOffset();
		const abs = Math.abs(offsetMinutes);
		const pad = (n: number) => String(n).padStart(2, "0");
		const registeredLine = `Registered ${localDateTime} ${offsetMinutes >= 0 ? "+" : "-"}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
		expect(rendered).toContain(registeredLine);
		expect(text(hub, 96)).toContain(registeredLine);
		expect(rendered).toContain("Shared workspace · per-agent LoC not attributable");
		expect(rendered).toContain("Output /tmp/Reviewer.md");
		expect(rendered).toContain("Patch /tmp/Reviewer.patch");
		hub.handleInput("\x1b[6~");
		expect(text(hub, 140)).toContain("Worktree branch omp/task/Reviewer");
	});

	it("shows the host, ids and times an extension reports for an agent it runs elsewhere", () => {
		setSize(140, 32);
		const agents = new AgentRegistry();
		reg(agents, "Remote", { status: "running", runsElsewhere: true });
		const startedAt = Date.parse("2026-08-09T20:15:00Z");
		const finishedAt = startedAt + 300_000;
		const observers = observersWith(
			observed("Remote", {
				status: "running",
				recentTools: [],
				recentOutput: [],
				resolvedModel: "remote/served:high",
				execution: { host: "gpu-box", jobId: "job-7", sessionId: "s-7", startedAt, finishedAt },
			}),
		);

		const rendered = text(makeHub(agents, { observers }), 140);
		expect(rendered).toContain("Host gpu-box · Job job-7 · Session s-7");
		expect(rendered).toContain(`Started ${localDateTime(startedAt)}`);
		expect(rendered).toContain(`Finished ${localDateTime(finishedAt)}`);
	});

	it("labels a job and session reported without a host as such, not as the host", () => {
		setSize(140, 32);
		const agents = new AgentRegistry();
		reg(agents, "Queued", { status: "running", runsElsewhere: true });
		const observers = observersWith(
			observed("Queued", {
				status: "running",
				recentTools: [],
				recentOutput: [],
				execution: { jobId: "42", sessionId: "s-7" },
			}),
		);

		const rendered = text(makeHub(agents, { observers }), 140);
		expect(rendered).toContain("Job 42 · Session s-7");
		expect(rendered).not.toContain("Host");
	});

	it("shows dense measured usage for running and completed progress with aggregate coverage", () => {
		setSize(160, 32);
		const agents = new AgentRegistry();
		reg(agents, "Running", { status: "running" });
		reg(agents, "Completed", { status: "idle" });
		reg(agents, "Historical", { status: "parked", activity: "Restored task" });
		const usage = (
			status: string,
			toolCount: number,
			requests: number,
			tokens: number,
			cost: number,
			durationMs: number,
		) => ({
			status,
			task: "Run checks",
			recentTools: [],
			recentOutput: [],
			toolCount,
			requests,
			tokens,
			cost,
			durationMs,
		});
		const observers = observersWith(
			observed("Running", usage("running", 4, 3, 1_200, 0.1234, 6_500)),
			observed("Completed", usage("completed", 8, 5, 2_500, 0.4567, 125_000), { status: "completed" }),
		);
		const hub = makeHub(agents, { observers });

		const rendered = text(hub, 160);
		for (const part of ["2/3 measured", "$0.580", "3.7K tok", "8 req", "12 tools", "2m11s active agent time"]) {
			expect(rendered).toContain(part);
		}
		const expectEntry = (id: string, parts: string[]) => {
			const entry = renderedRosterEntry(hub, id, 160);
			for (const part of parts) expect(entry).toContain(part);
		};
		expectEntry("Running", ["$0.123", "6.5s", "3 req", "4 tools", "1.2K tok"]);
		expectEntry("Completed", ["$0.457", "2m5s", "5 req", "8 tools", "2.5K tok"]);
		const historical = renderedRosterEntry(hub, "Historical", 160);
		expect(historical).toContain("Restored task");
		expect(historical).toMatch(/usage\s+·/);
		expect(historical).not.toContain("$0.000");
	});

	it("treats incomplete and non-finite progress usage as unknown", () => {
		setSize(160);
		const agents = new AgentRegistry();
		const getSessionStats = vi.fn(() => ({
			sessionId: "incomplete",
			userMessages: 1,
			assistantMessages: 9,
			toolCalls: 4,
			toolResults: 4,
			totalMessages: 18,
			tokens: { input: 100, output: 50, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 150 },
			premiumRequests: 0,
			cost: 0.25,
		}));
		reg(agents, "Incomplete", { session: { getSessionStats } as unknown as AgentSession });
		reg(agents, "NonFinite");
		const observers = observersWith(
			observed("Incomplete", { tokens: 100, toolCount: 2, cost: 0.1, durationMs: 1_000 }),
			observed("NonFinite", { tokens: Number.NaN, requests: 2, toolCount: 2, cost: 0.1, durationMs: 1_000 }),
		);
		const hub = makeHub(agents, { observers });

		expect(text(hub, 160)).toContain("0/2 measured");
		expect(renderedRosterEntry(hub, "Incomplete", 160)).toMatch(/usage\s+·/);
		expect(renderedRosterEntry(hub, "NonFinite", 160)).toMatch(/usage\s+·/);
		// The live session is read for cumulative cost, but its stats must not
		// backfill usage for a row whose observer progress is incomplete.
		expect(getSessionStats).toHaveBeenCalled();
	});

	it("shows configured role text beside a resolved model but not for an explicit selector", () => {
		setSize(160);
		const agents = new AgentRegistry();
		reg(agents, "RoleAgent");
		reg(agents, "ExplicitAgent");
		const observers = observersWith(
			observed("RoleAgent", { status: "running", modelRole: "rapid", resolvedModel: "openai/gpt-4o" }),
			observed("ExplicitAgent", { status: "running", resolvedModel: "openai/gpt-4o" }),
		);
		const { getRoleInfo } = createAgentHubRuntime({
			settings: Settings.isolated({
				modelRoles: { rapid: "openai/gpt-4o" },
				modelTags: { rapid: { name: "Quick", color: "warning" } },
			}),
		});
		const hub = makeHub(agents, { observers, getRoleInfo });

		const roleBlock = renderedRosterEntry(hub, "RoleAgent", 160);
		expect(roleBlock.indexOf("Quick")).toBeGreaterThanOrEqual(0);
		expect(roleBlock.indexOf("Quick")).toBeLessThan(roleBlock.indexOf("gpt-4o"));
		const explicitBlock = renderedRosterEntry(hub, "ExplicitAgent", 160);
		expect(explicitBlock).toContain("gpt-4o");
		expect(explicitBlock).not.toContain("Quick");
	});

	it("switches between inline Flat and By parent projections with selection preserved", () => {
		vi.useFakeTimers();
		const agents = new AgentRegistry();
		reg(agents, "Parent", { parentId: "Main" }, 1_000);
		reg(agents, "Peer", { parentId: "Main" }, 2_000);
		reg(agents, "Child", { parentId: "Parent" }, 3_000);
		const hub = makeHub(agents);
		const selectedBg = currentTheme().bgSgr("selectedBg");

		expect(renderedAgentIds(hub)).toEqual(["Child", "Peer", "Parent"]);
		expect(selectedAgentId(hub)).toBe("Child");
		const flat = text(hub);
		expect(flat).toContain("Flat");
		expect(flat).toContain("By parent");

		// Hovering paints the row; toggling the projection drops the hover highlight.
		const childRow = hub.lines().findIndex(line => rosterEntryMatch(rosterCell(line))?.[3] === "Child");
		hub.handleInput(`\x1b[<35;4;${childRow + 1}M`);
		expect(headerLine(hub, "Child")).toContain(selectedBg);
		hub.handleInput("t");
		expect(renderedAgentIds(hub)).toEqual(["Parent", "Child", "Peer"]);
		expect(selectedAgentId(hub)).toBe("Child");
		expect(headerLine(hub, "Parent")).not.toContain(selectedBg);
		expect(headerLine(hub, "Child")).not.toContain(selectedBg);

		hub.handleInput("t");
		expect(renderedAgentIds(hub)).toEqual(["Child", "Peer", "Parent"]);
		expect(selectedAgentId(hub)).toBe("Child");
	});

	it("keeps existing tree groups in place when new roots and children arrive", () => {
		vi.useFakeTimers();
		setSize(120, 50);
		const agents = new AgentRegistry();
		reg(agents, "P1", { parentId: "Main" }, 1_000);
		reg(agents, "C0", { parentId: "P1" }, 1_100);
		reg(agents, "P2", { parentId: "Main" }, 2_000);
		const hub = makeHub(agents);
		hub.handleInput("t");
		expect(renderedAgentIds(hub)).toEqual(["P2", "P1", "C0"]);
		expect(selectedAgentId(hub)).toBe("P2");

		reg(agents, "C1", { parentId: "P1" }, 3_000);
		reg(agents, "N", { parentId: "Main" }, 4_000);
		vi.advanceTimersByTime(100);
		expect(renderedAgentIds(hub)).toEqual(["N", "P2", "P1", "C1", "C0"]);
		expect(selectedAgentId(hub)).toBe("P2");
		expect(Bun.stripANSI(headerLine(hub, "C1"))).toContain("├──");

		reg(agents, "M", { parentId: "Main" }, 5_000);
		vi.advanceTimersByTime(100);
		reg(agents, "NC", { parentId: "N" }, 6_000);
		vi.advanceTimersByTime(100);
		expect(renderedAgentIds(hub)).toEqual(["M", "N", "NC", "P2", "P1", "C1", "C0"]);
		expect(selectedAgentId(hub)).toBe("P2");

		hub.handleInput("t");
		expect(renderedAgentIds(hub)).toEqual(["NC", "M", "N", "C1", "P2", "C0", "P1"]);
	});

	it("renders parent lineage with bash-style tree connectors and continuous rails across detail rows", () => {
		// Equal activity timestamps keep the sibling order used by the rail assertions deterministic.
		setSystemTime(1_000);
		setSize(120, 32);
		const agents = new AgentRegistry();
		for (const [id, parentId] of [
			["Parent", "Main"],
			["First", "Parent"],
			["Grandchild", "First"],
			["Last", "Parent"],
		] as const) {
			reg(agents, id, { parentId });
			agents.setActivity(id, `${id} task`);
		}
		const hub = makeHub(agents);
		hub.handleInput("t");

		expect(Bun.stripANSI(headerLine(hub, "First"))).toContain("├── ⟳ First");
		expect(Bun.stripANSI(headerLine(hub, "Grandchild"))).toContain("│   └── ⟳ Grandchild");
		expect(Bun.stripANSI(headerLine(hub, "Last"))).toContain("└── ⟳ Last");

		const details = ["Parent", "First", "Grandchild", "Last"].map(id =>
			renderedRosterEntry(hub, id, 120).split("\n").slice(1),
		);
		for (const lines of details) expect(lines).toHaveLength(2);
		const [parent, first, grandchild, last] = details;
		expect(parent!.every(line => line.startsWith("  │ "))).toBe(true);
		expect(first!.every(line => line.startsWith("  │   │ "))).toBe(true);
		expect(grandchild!.every(line => line.startsWith("  │         "))).toBe(true);
		expect(last!.every(line => line.startsWith("        ") && !line.includes("│"))).toBe(true);
		const metadataOrigins = details.map(lines => lines[1]!.indexOf("usage"));
		expect(new Set(metadataOrigins)).toEqual(new Set([metadataOrigins[0]]));
		expect(metadataOrigins[0]).toBeGreaterThan(0);
	});

	it("draws each unselected agent's id in its identity colour and the selected one in accent", () => {
		const agents = new AgentRegistry();
		reg(agents, "Scout");
		reg(agents, "Scout.Probe", { displayName: "Probe", parentId: "Scout" });
		const hub = makeHub(agents);
		const selected = selectedAgentId(hub)!;
		const other = selected === "Scout" ? "Scout.Probe" : "Scout";
		expect(paintedIn(headerLine(hub, selected), currentTheme().fgSgr("accent"), selected)).toBe(true);
		expect(paintedIn(headerLine(hub, other), identitySgr(other), other)).toBe(true);
	});

	it("keeps each agent's arrival colour across re-renders and after an earlier agent ends", () => {
		vi.useFakeTimers();
		// Arrival slots are process-wide, so these ids appear in no other test.
		const [lead, tests, docs, bench] = ["ArrivalLead", "ArrivalTests", "ArrivalDocs", "ArrivalBench"] as const;
		const agents = new AgentRegistry();
		for (const id of [lead, tests, docs]) reg(agents, id);
		const palette = agentPalette(currentTheme()).subagents;
		const slotOf = (id: string) => palette.indexOf(agentColorHex(currentTheme(), id));
		const first = slotOf(lead);
		const slots = (n: number) => Array.from({ length: n }, (_, i) => (first + i + 1) % palette.length);
		expect([tests, docs].map(slotOf)).toEqual(slots(2));
		const hub = makeHub(agents);
		const drawnInOwnColour = (id: string) =>
			id === selectedAgentId(hub) || paintedIn(headerLine(hub, id), identitySgr(id), id);
		expect([tests, docs].every(drawnInOwnColour)).toBe(true);

		agents.unregister(lead);
		reg(agents, bench);
		vi.advanceTimersByTime(100);
		expect([tests, docs, bench].map(slotOf)).toEqual(slots(3));
		expect([tests, docs, bench].every(drawnInOwnColour)).toBe(true);
	});

	it("keeps cyclic parent links renderable in tree mode", () => {
		const agents = new AgentRegistry();
		reg(agents, "CycleA", { parentId: "CycleB" });
		reg(agents, "CycleB", { parentId: "CycleA" });
		const hub = makeHub(agents);
		hub.handleInput("t");
		const rendered = text(hub);
		expect(rendered).toContain("CycleA");
		expect(rendered).toContain("CycleB");
	});

	it("opens the selected-agent inspector as a narrow-terminal fallback", () => {
		setSize(80, 12);
		const agents = new AgentRegistry();
		reg(agents, "NarrowAgent");
		const observers = observersWith(
			observed("NarrowAgent", {
				status: "running",
				task: "Inspect responsive behavior",
				recentTools: [],
				recentOutput: [],
				toolCount: 3,
				requests: 2,
				tokens: 900,
				cost: 0,
				durationMs: 2_000,
			}),
		);
		const hub = makeHub(agents, { observers });
		expect(text(hub, 80)).not.toContain("Registered ");

		hub.handleInput("\t");
		const details = text(hub, 80);
		expect(details).toContain("Agent Hub · NarrowAgent");
		expect(details).toContain("$0.0000 · 2.0s active · 2 req · 3 tools · 900 tok");
		hub.handleInput("\x1b[6~");
		expect(text(hub, 80)).toContain("Changes");
		for (const line of hub.render(80)) expect(visibleWidth(line)).toBeLessThanOrEqual(80);
		hub.handleInput("\x1b");
		expect(text(hub, 80)).toContain("Roster");
	});

	it("renders and operates the unified Activity view with transcript deep-links", () => {
		setSize(120, 28);
		const agents = new AgentRegistry();
		reg(agents, "Worker", { parentId: "Main" });
		const openTranscript = vi.fn();
		const activity = new AgentActivityIndex();
		const row = { agentId: "Worker", source: "live" } as const;
		activity.setLive("Worker", [
			{
				...row,
				id: "tool-error",
				timestamp: 1_000,
				kind: "tool",
				title: "read",
				summary: "src/auth.ts",
				status: "error",
				toolName: "read",
			},
			{
				...row,
				id: "response",
				timestamp: 2_000,
				kind: "response",
				title: "Response",
				summary: "Reviewed the authentication boundary",
				status: "success",
				entryId: "entry-42",
				source: "transcript",
			},
		] satisfies AgentActivityRow[]);
		const hub = makeHub(agents, { openTranscript, activity, initialSection: "activity" });

		const initial = text(hub);
		expect(initial).toContain("2 Activity");
		expect(initial).toContain("src/auth.ts");
		expect(initial).toContain("Reviewed the authentication boundary");

		hub.handleInput("f");
		const errors = text(hub);
		expect(errors).toContain("errors");
		expect(errors).toContain("src/auth.ts");
		expect(errors).not.toContain("Reviewed the authentication boundary");

		hub.handleInput("f");
		for (const key of "/authentication\r") hub.handleInput(key);
		const searched = text(hub);
		expect(searched).toContain("responses");
		expect(searched).toContain("authentication");
		expect(searched).not.toContain("src/auth.ts");

		hub.handleInput("\r");
		expect(openTranscript).toHaveBeenCalledWith("Worker", "entry-42");
		hub.handleInput(" ");
		expect(text(hub)).toContain("paused");
		hub.handleInput("1");
		expect(text(hub)).toContain("Roster");
	});

	it("Home/End select the first and last roster row (#22675)", () => {
		const agents = new AgentRegistry();
		for (const id of ["Alpha", "Beta", "Gamma"]) reg(agents, id, { status: "running", runsElsewhere: true });
		const openTranscript = vi.fn();
		const hub = makeHub(agents, { openTranscript });

		hub.press("home", "enter");
		hub.press("down", "down", "enter");
		hub.press("home", "end", "enter");
		hub.press("end", "home", "enter");

		const [first, last, end, home] = openTranscript.mock.calls.map(([id]) => id);
		expect(first).not.toBe(last);
		expect([end, home]).toEqual([last, first]);
	});

	it("Home/End select the first and last activity row (#22675)", () => {
		const agents = new AgentRegistry();
		reg(agents, "Worker", { parentId: "Main" });
		const openTranscript = vi.fn();
		const activity = new AgentActivityIndex();
		const row = { agentId: "Worker", source: "live", kind: "tool", title: "read", status: "success" } as const;
		activity.setLive("Worker", [
			{ ...row, id: "first", timestamp: 1_000, summary: "first", entryId: "entry-1" },
			{ ...row, id: "middle", timestamp: 2_000, summary: "middle", entryId: "entry-2" },
			{ ...row, id: "last", timestamp: 3_000, summary: "last", entryId: "entry-3" },
		] satisfies AgentActivityRow[]);
		const hub = makeHub(agents, { openTranscript, activity, initialSection: "activity" });

		hub.press("home", "enter");
		hub.press("end", "enter");

		expect(openTranscript.mock.calls).toEqual([
			["Worker", "entry-1"],
			["Worker", "entry-3"],
		]);
	});
});
