import { describe, expect, it, spyOn } from "bun:test";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AsyncJobSnapshot } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import type { JobWidgetEntry, JobWidgetView } from "@oh-my-pi/pi-coding-agent/tools/details/job-widget";
import { createRoot, resolveChildren } from "@oh-my-pi/pi-tui";
import { staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { describeTree } from "@oh-my-pi/pi-tui/testing/corpus";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { HudPills, type HudPillsModel } from "../src/ui/dock";
import { useModeHarness } from "./helpers/tcodingagen19";

/** A node as the native backend describes it. */
interface Described {
	readonly k: string;
	readonly key?: string;
	readonly p?: Readonly<Record<string, unknown>>;
	readonly c?: readonly Described[];
}

function nodes(root: Described | undefined): Described[] {
	return root ? [root, ...(root.c ?? []).flatMap(nodes)] : [];
}

function prop(node: Described | undefined, name: string): unknown {
	return node?.p?.[name];
}

/** The HUD pills row over `model`, as the native backend describes it. */
function describePills(model: HudPillsModel): Described {
	return createRoot(dispose => {
		try {
			const [root] = resolveChildren(HudPills({ model }))();
			if (!root) throw new Error("the pills built nothing");
			return describeTree(root, staticEnvironment(currentTheme()), 120) as Described;
		} finally {
			dispose();
		}
	});
}

/** A job snapshot running background jobs `ids`. */
function running(...ids: string[]): AsyncJobSnapshot {
	return snapshot(ids.map((id, index) => ({ id, type: "bash", status: "running", label: id, startTime: index })));
}

function snapshot(items: AsyncJobSnapshot["running"]): AsyncJobSnapshot {
	return { running: items, recent: [], delivery: { queued: 0, delivering: false, pendingJobIds: [] } };
}

const decode: JobWidgetView = {
	title: "loadtest · decode",
	headline: { text: "186 tok/s", label: "decode", trend: { text: "▲ 15%", tone: "success" } },
	blocks: [
		{
			kind: "spark",
			label: "tok/s",
			values: Array.from({ length: 24 }, (_, i) => 150 + i),
			min: 0,
			max: 220,
			last: "186 tok/s",
		},
	],
	state: "live",
	updatedAt: 2_000,
};
const evalRun: JobWidgetView = {
	title: "eval · per model",
	blocks: [{ kind: "meter", label: "trials", value: 7 / 9, text: "7/9 trials" }],
	state: "live",
	updatedAt: 1_000,
};

describe("InteractiveMode HUD pills", () => {
	const h = useModeHarness({}, "all");

	/** The jobs segment after the mode re-reads the session's jobs (as a job widget change makes it). */
	const jobsSegment = (): Described | undefined => {
		h.mode.applyPinnedAgentsSetting();
		return nodes(describePills(h.mode.hud.pills)).find(
			node => node.key === "jobs" && prop(node, "role") === "omp.hud.seg",
		);
	};

	it("shows the freshest headline and a mini spark, lists every widget in the title and stacks them in a hover card", () => {
		spyOn(h.session, "getAsyncJobSnapshot").mockReturnValue(running("bg_1", "bg_2"));
		spyOn(h.session, "getRunningJobWidgets").mockReturnValue([
			{ id: "bg_1", type: "bash", view: evalRun },
			{ id: "bg_2", type: "bash", view: decode },
		]);

		const segment = jobsSegment()!;
		const glance = nodes(segment).find(node => prop(node, "role") === "omp.hud.glance");
		expect(prop(glance, "spans")).toEqual([
			{ t: "186 tok/s", s: "num strong" },
			{ t: " ▲ 15%", s: "success" },
		]);
		const spark = nodes(segment).find(node => node.k === "chart");
		expect(spark?.p).toMatchObject({ kind: "spark", min: 0, max: 220 });
		expect(prop(spark, "series")).toHaveLength(16);
		expect(prop(segment, "title")).toBe(
			"2 jobs running  /jobs\nbg_1  eval · per model — trials 7/9 trials\nbg_2  loadtest · decode — decode 186 tok/s ▲ 15%",
		);
		const card = prop(segment, "hovercard") as Described;
		expect(card).toMatchObject({ k: "col", p: { role: "omp.jobs.hovercard" } });
		expect(card.c?.map(child => prop(child, "role"))).toEqual(["omp.job.tiles"]);
		expect(card.c?.[0]?.c?.map(child => prop(child, "role"))).toEqual(["omp.job.tile", "omp.job.tile"]);
	});

	// A refresh recomputes the view from the wall clock (rate decay) even when no data moved:
	// updatedAt and state stand still while the view object is swapped for a fresh one.
	it("re-describes the segment when a refresh swaps the view object without moving updatedAt or state", () => {
		let entries: JobWidgetEntry[] = [{ id: "bg_1", type: "bash", view: decode }];
		spyOn(h.session, "getAsyncJobSnapshot").mockReturnValue(running("bg_1"));
		spyOn(h.session, "getRunningJobWidgets").mockImplementation(() => entries);

		const segment = jobsSegment()!;
		expect(prop(segment, "title")).toContain("bg_1  loadtest · decode — decode 186 tok/s ▲ 15%");

		entries = [{ id: "bg_1", type: "bash", view: { ...decode, headline: { text: "171 tok/s" } } }];

		const next = jobsSegment()!;
		const glance = nodes(next).find(node => prop(node, "role") === "omp.hud.glance");
		expect(prop(glance, "spans")).toEqual([{ t: "171 tok/s", s: "num strong" }]);
		expect(prop(next, "title")).toBe("1 job running  /jobs\nbg_1  loadtest · decode — 171 tok/s");
	});

	it("keeps the bare count segment while no running job draws a widget", () => {
		spyOn(h.session, "getAsyncJobSnapshot").mockReturnValue(running("bg_1"));
		spyOn(h.session, "getRunningJobWidgets").mockReturnValue([]);
		const segment = jobsSegment()!;
		expect(prop(segment, "hovercard")).toBeUndefined();
		expect(prop(segment, "title")).toBe("1 job running  /jobs");
	});

	// An agent's task job draws a widget too; it belongs to the agents segment, so it neither makes nor grows the jobs segment.
	it("counts and lists background jobs only, never a job that runs an agent", () => {
		const registry = AgentRegistry.global();
		try {
			registry.register({ id: "Scout", displayName: "Scout", kind: "sub", session: null, status: "running" });
			h.mode.syncRunningSubagentBadge();
			spyOn(h.session, "getAsyncJobSnapshot").mockReturnValue(
				snapshot([
					{ id: "bg_1", type: "bash", status: "running", label: "loadtest", startTime: 1 },
					{ id: "Scout", type: "task", status: "running", label: "scout", startTime: 2, agentId: "Scout" },
				]),
			);
			spyOn(h.session, "getRunningJobWidgets").mockReturnValue([
				{ id: "bg_1", type: "bash", view: decode },
				{ id: "Scout", type: "task", view: evalRun },
			]);
			const segment = jobsSegment()!;
			expect(prop(segment, "title")).toBe("1 job running  /jobs\nbg_1  loadtest · decode — decode 186 tok/s ▲ 15%");
			const card = prop(segment, "hovercard") as Described;
			expect(card.c?.[0]?.c).toHaveLength(1);

			spyOn(h.session, "getAsyncJobSnapshot").mockReturnValue(
				snapshot([
					{ id: "Scout", type: "task", status: "running", label: "scout", startTime: 2, agentId: "Scout" },
				]),
			);
			spyOn(h.session, "getRunningJobWidgets").mockReturnValue([{ id: "Scout", type: "task", view: evalRun }]);
			expect(jobsSegment()).toBeUndefined();
		} finally {
			registry.unregister("Scout");
			h.mode.syncRunningSubagentBadge();
		}
	});

	// The agents segment shows no running agent for it, so the jobs segment counts it, as the status line does.
	it("counts a task job queued before its agent runs as a background job", () => {
		h.mode.syncRunningSubagentBadge();
		spyOn(h.session, "getAsyncJobSnapshot").mockReturnValue(
			snapshot([{ id: "Scout", type: "task", status: "running", label: "scout", startTime: 2, agentId: "Scout" }]),
		);
		spyOn(h.session, "getRunningJobWidgets").mockReturnValue([]);
		expect(prop(jobsSegment(), "title")).toBe("1 job running  /jobs");
	});

	it("keeps a clickable idle agents segment after the last subagent finishes, and drops it once none remain", () => {
		const registry = AgentRegistry.global();
		const id = "hud-finished-sub";
		const agentsSegment = (): Described | undefined => {
			h.mode.syncRunningSubagentBadge();
			return nodes(describePills(h.mode.hud.pills)).find(
				node => node.key === "agents" && prop(node, "role") === "omp.hud.seg",
			);
		};
		try {
			registry.register({ id, displayName: id, kind: "sub", session: null, status: "running" });
			expect(prop(agentsSegment(), "title")).toStartWith("1 agent running");

			registry.setStatus(id, "idle");
			const idle = agentsSegment();
			expect(prop(idle, "actions")).toEqual({ click: "agents.open" });
			expect(prop(idle, "title")).toStartWith("No agents running · 1 in this session");

			registry.unregister(id);
			expect(agentsSegment()).toBeUndefined();
		} finally {
			registry.unregister(id);
		}
	});
});
