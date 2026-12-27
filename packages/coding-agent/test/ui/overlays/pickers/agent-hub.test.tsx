/** @jsxImportSource @oh-my-pi/pi-tui */
import { expect, test } from "bun:test";
import type { TspPickerProps } from "@oh-my-pi/pi-wire";
import { nativeShell } from "../../../helpers/native-shell";
import { CORPUS_NOW } from "@oh-my-pi/pi-tui/testing/corpus";
import type { AgentActivityRow } from "../../../../src/modes/view-model/overlays/agent-activity";
import type { AgentRecordLike } from "../../../../src/registry/agent-hub-types";
import { AgentHub } from "../../../../src/ui/overlays/pickers/agent-hub";

const NOW = CORPUS_NOW;

function agent(id: string, extra: Partial<AgentRecordLike> = {}): AgentRecordLike {
	return {
		id,
		displayName: id,
		kind: "sub",
		status: "idle",
		session: null,
		sessionFile: null,
		createdAt: NOW - 3_600_000,
		lastActivity: NOW - 42_000,
		...extra,
	};
}

function roster(): AgentRecordLike[] {
	return [
		agent("Main", { kind: "main" }),
		agent("Alpha", {
			status: "running",
			lastActivity: NOW - 1_000,
			activity: "Reading src/index.ts",
			history: {
				modelRole: "smol",
				resolvedModel: "anthropic/claude-haiku",
				metrics: {
					tokens: 12_345,
					requests: 4,
					tools: 9,
					cost: 0.0421,
					durationMs: 65_000,
					contextTokens: 40_000,
					contextWindow: 200_000,
				},
			},
		}),
		agent("Beta", {
			parentId: "Alpha",
			status: "parked",
			displayName: "Beta the builder 日本語",
			lastActivity: NOW - 600_000,
			history: {
				outputPath: "/tmp/out/beta.md",
				patchPath: "/tmp/out/beta.patch",
				nestedPatchPaths: ["/tmp/out/n1.patch"],
				branchName: "omp/beta",
				resolvedModel: "openai/gpt-5",
				resolvedModelIsFallback: true,
			},
		}),
		agent("Gamma", { parentId: "Beta", status: "aborted", lastActivity: NOW - 7_200_000 }),
		agent("Main/advisor", {
			kind: "advisor",
			parentId: "Main",
			status: "parked",
			displayName: "advisor",
			history: { readOnly: true },
		}),
		agent("Delta-with-a-very-long-identifier-that-overflows", {
			parentId: "Alpha",
			status: "running",
			lastActivity: NOW - 5_000,
			activity: "Searching\nfor things\twith tabs",
		}),
	];
}

/** The capture's activity rows; `message` is not an activity kind the hub knows. */
function activityRows(): AgentActivityRow[] {
	return Array.from({ length: 14 }, (_, i) => ({
		id: `act-${i}`,
		agentId: ["Alpha", "Beta", "Delta-with-a-very-long-identifier-that-overflows"][i % 3]!,
		timestamp: NOW - (14 - i) * 60_000,
		kind: (["tool", "response", "message", "tool"] as const)[i % 4] as AgentActivityRow["kind"],
		title: i % 4 === 0 ? "read" : `Title ${i}`,
		toolName: i % 4 === 0 ? "read" : undefined,
		summary: `summary ${i} ${"x".repeat(i * 3)}`,
		status: i === 5 ? "error" : i === 7 ? "aborted" : i === 13 ? "pending" : "success",
		entryId: `e${i}`,
		source: "transcript",
	}));
}

function hub(agents: AgentRecordLike[], activity: AgentActivityRow[]) {
	return (
		<AgentHub
			registry={{ list: () => agents, get: id => agents.find(agent => agent.id === id), onChange: () => () => {} }}
			observers={{ getSessions: () => [], getSession: () => undefined, onChange: () => () => {} }}
			activity={{
				setLive: () => {},
				sync: async () => {},
				query: ({ search }) => activity.filter(row => !search || row.title.includes(search)),
				recent: () => [],
			}}
			irc={{ unreadCount: () => 0 }}
			lifecycle={() => ({ ensureLive: async () => {}, release: async () => false })}
			loadPersisted={async () => {}}
			hubKeys={[]}
			rows={() => 30}
			onDone={() => {}}
		/>
	);
}

test("Clear search restores the roster and activity results on their respective tabs", async () => {
	await using ui = await nativeShell();
	const agents = roster();
	const activity = activityRows();
	ui.shell.overlays.show(() => hub(agents, activity));
	const picker = ui.node("picker");
	const shown = (): TspPickerProps => ui.node("picker").p;
	for (const tab of ["agents", "activity"]) {
		ui.send({ ev: "action", sf: ui.sf, id: picker.id, act: "tab", value: tab });
		const initial = shown().items!.map(item => item.id);
		expect(initial.length).toBeGreaterThan(0);
		const filter = shown().actions!.find(action => action.keys?.includes("/"))!;
		ui.send({ ev: "action", sf: ui.sf, id: picker.id, act: filter.id });
		ui.type("zzzz");
		expect(shown().items).toEqual([]);
		ui.send({ ev: "action", sf: ui.sf, id: picker.id, act: "clear" });
		expect(shown().items!.map(item => item.id)).toEqual(initial);
	}
});

test("The agents filter takes 1 and 2 as text, and they switch sections again once it closes", async () => {
	await using ui = await nativeShell();
	const agents = ["Worker-10", "Worker-20", "Worker-12"].map(id => agent(id));
	ui.shell.overlays.show(() => hub(agents, []));
	const shown = (): TspPickerProps => ui.node("picker").p;
	ui.type("/");
	for (const char of "Worker-12") ui.type(char);
	expect(shown().tab).toBe("agents");
	expect(shown().query).toBe("Worker-12");
	expect(shown().items!.map(item => item.id)).toEqual(["Worker-12"]);
	ui.type("\r");
	ui.type("2");
	expect(shown().tab).toBe("activity");
});
