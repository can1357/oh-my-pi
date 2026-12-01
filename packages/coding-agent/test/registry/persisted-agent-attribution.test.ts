import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { registerPersistedSubagents } from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { TempDir } from "@oh-my-pi/pi-utils";

const SONNET = { provider: "anthropic", model: "claude-sonnet-5" };
const SOL = { provider: "openai-codex", model: "gpt-5.6-sol" };
const T = "2026-08-07T11:00:00.000Z";
const text = (value: string) => [{ type: "text", text: value }];

function assistant(
	id: string,
	parentId: string,
	who: { provider: string; model: string },
	stopReason: string,
	content: readonly unknown[],
	cost = 0.5,
	usage: object = { input: 10, output: 20, totalTokens: 30 },
): string {
	const message = { role: "assistant", content, ...who, stopReason, usage: { ...usage, cost: { total: cost } } };
	return JSON.stringify({ type: "message", id, parentId, timestamp: T, message });
}

const modelChange = (id: string, parentId: string, model: string, role: string, isFallback: boolean) =>
	JSON.stringify({
		type: "model_change",
		id,
		parentId,
		timestamp: T,
		model,
		role,
		resolvedModelIsFallback: isFallback,
	});

/** Head every transcript shares: a session that started on sonnet under the `task` role. */
const HEAD = [
	JSON.stringify({ type: "session", id: "s0", parentId: null, timestamp: "2026-08-07T10:34:37.300Z" }),
	modelChange("m1", "s0", "anthropic/claude-sonnet-5", "task", false),
	JSON.stringify({ type: "session_init", id: "si", parentId: "m1", timestamp: T, agent: "task", task: "build" }),
];

/** Writes a worker transcript beside an empty root session and registers it; returns its restored history. */
async function historyFor(dir: string, id: string, records: string[]) {
	await Bun.write(path.join(dir, "main.jsonl"), "");
	await Bun.write(path.join(dir, "main", `${id}.jsonl`), `${[...HEAD, ...records].join("\n")}\n`);
	const registry = new AgentRegistry();
	await registerPersistedSubagents(registry, path.join(dir, "main.jsonl"));
	return { registry, history: registry.get(id)?.history };
}

describe("persisted agent model attribution", () => {
	it("reports the model that produced output, not a fallback that never served", async () => {
		using tempDir = TempDir.createSync("@omp-attribution-incident-");
		// The incident: sonnet does the work, a chain candidate errors instantly.
		const { history } = await historyFor(tempDir.path(), "BuildThing", [
			assistant("a1", "si", SONNET, "toolUse", [{ type: "toolCall", id: "t1", name: "read" }]),
			assistant("e1", "a1", SONNET, "error", []),
			modelChange("m2", "e1", "openai-codex/gpt-5.6-sol", "fallback", true),
			assistant("e2", "m2", SOL, "error", []),
		]);

		expect(history?.resolvedModel).toBe("anthropic/claude-sonnet-5");
		expect(history?.resolvedModelIsFallback).toBe(false);
		// The role label survives the ephemeral fallback transition on top of it.
		expect(history?.modelRole).toBe("task");
		// Every assistant turn still counts toward the row's telemetry.
		expect(history?.metrics?.requests).toBe(3);
	});

	it.each([
		// A dropped stream finalized as `aborted` keeps its partial tool call: content alone proves nothing.
		{
			name: "a stall aborted mid-tool-call",
			stop: "aborted",
			content: [{ type: "toolCall", id: "t2", name: "read" }],
		},
		// Whitespace text and unsigned thinking: what the empty-stop retry exists to recover from.
		{
			name: "a substantively empty stop",
			stop: "stop",
			content: [{ type: "thinking", thinking: "   ", thinkingSignature: "" }, ...text("  ")],
		},
		// `length` is no "empty stop", but a budget spent on unsigned thinking produced nothing either.
		{
			name: "a budget-exhausted length stop",
			stop: "length",
			content: [{ type: "thinking", thinking: "x", thinkingSignature: "" }],
		},
		{
			name: "a turn whose only output is an image",
			stop: "stop",
			content: [{ type: "image", data: "aGk=", mimeType: "image/png" }],
			served: true,
		},
		{ name: "a tool call", stop: "toolUse", content: [{ type: "toolCall", id: "t1", name: "read" }], served: true },
		// Writers append an `@upstream` gateway route the raw message never carries.
		{
			name: "output through a gateway route",
			stop: "stop",
			content: text("served"),
			served: true,
			route: "@vercel-gw",
		},
	])("credits the fallback only when it served: $name", async ({ stop, content, served = false, route = "" }) => {
		using tempDir = TempDir.createSync("@omp-attribution-fallback-");
		const { history } = await historyFor(tempDir.path(), "Worker", [
			assistant("a1", "si", SONNET, "stop", text("sonnet did the work")),
			assistant("e1", "a1", SONNET, "error", []),
			modelChange("m2", "e1", `openai-codex/gpt-5.6-sol${route}`, "fallback", true),
			assistant("e2", "m2", SOL, stop, content),
		]);

		expect(history?.resolvedModel).toBe(served ? `openai-codex/gpt-5.6-sol${route}` : "anthropic/claude-sonnet-5");
		expect(history?.resolvedModelIsFallback).toBe(served);
	});

	it("summarizes a transcript carrying malformed content blocks", async () => {
		using tempDir = TempDir.createSync("@omp-attribution-malformed-");
		// A null block or one missing `text` must not blank the whole row.
		const { history } = await historyFor(tempDir.path(), "Legacy", [
			assistant("a1", "si", SONNET, "stop", [null, { type: "text" }]),
			assistant("a2", "a1", SONNET, "stop", text("recovered")),
		]);

		expect(history?.resolvedModel).toBe("anthropic/claude-sonnet-5");
		expect(history?.metrics?.requests).toBe(2);
	});

	it("reports occupied context tokens, not summed continuation billing, in restored metrics", async () => {
		using tempDir = TempDir.createSync("@omp-attribution-context-");
		// A segmented Gemini response sums `totalTokens` (275) across continuations; `contextTokens` is the window.
		const usage = { input: 120, output: 155, cacheRead: 0, cacheWrite: 0, totalTokens: 275, contextTokens: 165 };
		const { history } = await historyFor(tempDir.path(), "Segmented", [
			assistant("a1", "si", SONNET, "stop", text("done"), 0.5, usage),
		]);

		expect(history?.metrics?.contextTokens).toBe(165);
	});

	it("labels the row with the newest role a transition assigned, skipping fallback and temporary picks", async () => {
		using tempDir = TempDir.createSync("@omp-attribution-role-");
		const { history } = await historyFor(tempDir.path(), "Rerolled", [
			assistant("a1", "si", SONNET, "stop", text("first role")),
			modelChange("m2", "a1", "openai-codex/gpt-5.6-sol", "slow", false),
			assistant("a2", "m2", SOL, "stop", text("second role")),
			modelChange("m3", "a2", "openai-codex/gpt-5.6-sol", "fallback", true),
			modelChange("m4", "m3", "anthropic/claude-sonnet-5", "temporary", false),
		]);

		expect(history?.modelRole).toBe("slow");
	});

	it("keeps same-transcript direct cost monotonic when a delayed scan commits after park", async () => {
		using tempDir = TempDir.createSync("@omp-stale-cost-");
		const transcriptFile = path.join(tempDir.path(), "main", "BuildThing.jsonl");
		const { registry, history: staleScan } = await historyFor(tempDir.path(), "BuildThing", [
			assistant("a1", "si", SONNET, "stop", text("completed"), 0.6),
		]);
		expect(staleScan?.directCost).toBeCloseTo(0.6);
		const session = (cost: number, subagentCost = 0) =>
			({
				sessionManager: { getUsageStatistics: () => ({ cost, subagentCost }) },
				dispose: async () => {},
			}) as unknown as AgentSession;

		const ref = registry.get("BuildThing")!;
		expect(registry.attachSession("BuildThing", session(1.25, 0.25), transcriptFile, ref)).toBe(true);
		expect(registry.setStatus("BuildThing", "idle", ref)).toBe(true);
		const lifecycle = new AgentLifecycleManager(registry);
		lifecycle.adopt("BuildThing", { idleTtlMs: 0 }, ref);
		await lifecycle.park("BuildThing");

		expect(ref).toMatchObject({ status: "parked", session: null });
		expect(ref.history?.directCost).toBeCloseTo(1);
		expect(registry.setHistory("BuildThing", staleScan!, transcriptFile)).toBe(true);
		expect(ref.history?.directCost).toBeCloseTo(1);
		// The stale scan still supplies non-cost history; only its same-file cumulative direct cost is rejected.
		expect(ref.history?.metrics).toEqual(staleScan?.metrics);
		expect(ref.history?.metrics?.cost).toBeCloseTo(0.6);

		const replacementFile = path.join(tempDir.path(), "replacement.jsonl");
		expect(registry.attachSession("BuildThing", session(0.1), replacementFile, ref)).toBe(true);
		expect(ref.history?.directCost).toBeUndefined();
		expect(registry.setHistory("BuildThing", { directCost: 0.1 }, replacementFile)).toBe(true);
		// A late scan from the superseded transcript cannot update the new ref.
		expect(registry.setHistory("BuildThing", staleScan!, transcriptFile)).toBe(false);
		expect(ref.history?.directCost).toBeCloseTo(0.1);
		// Without a transcript identity token, setHistory keeps last-write semantics.
		expect(registry.setHistory("BuildThing", { directCost: 0.05 })).toBe(true);
		expect(ref.history?.directCost).toBeCloseTo(0.05);
	});

	it.each([
		{ activeLeafId: "active-leaf", metrics: { requests: 1, cost: 0.3 } },
		{ activeLeafId: null, metrics: undefined },
		// A leaf that is gone falls back to the newest real entry.
		{ activeLeafId: "rolled-back", metrics: { requests: 1, cost: 0.3 } },
	])(
		"scopes cold metrics to an off-branch usage record's active leaf ($activeLeafId)",
		async ({ activeLeafId, metrics }) => {
			using tempDir = TempDir.createSync("@omp-active-leaf-history-");
			const { history } = await historyFor(tempDir.path(), "Branching", [
				assistant("old-owner", "si", SONNET, "stop", text("older branch"), 0.2),
				modelChange("m2", "si", "openai-codex/gpt-5.6-sol", "task", false),
				assistant("active-leaf", "m2", SOL, "stop", text("active branch"), 0.3),
				JSON.stringify({
					type: "model_usage",
					id: "late-usage",
					parentId: "old-owner",
					timestamp: "2026-08-07T11:30:00.000Z",
					activeLeafId,
					purpose: "task-completion-probe",
					usage: { cost: { total: 0.1 } },
				}),
			]);

			expect(history?.directCost).toBeCloseTo(0.6);
			if (metrics) expect(history?.metrics).toMatchObject({ requests: 1, cost: expect.closeTo(metrics.cost) });
			else expect(history?.metrics).toBeUndefined();
		},
	);

	it("reads a transcript again only after it changed", async () => {
		using tempDir = TempDir.createSync("@omp-history-rescan-");
		const rootFile = path.join(tempDir.path(), "main.jsonl");
		const { registry } = await historyFor(tempDir.path(), "Worker", [
			assistant("a1", "si", SONNET, "stop", text("done"), 0.5),
		]);
		const ref = registry.get("Worker")!;
		const changed: string[] = [];
		registry.onChange(event => {
			if (event.type === "metadata_changed") changed.push(event.ref.id);
		});

		await registerPersistedSubagents(registry, rootFile);
		expect(changed).toEqual([]);

		const more = assistant("a2", "a1", SONNET, "stop", text("more"), 0.25);
		await fs.appendFile(path.join(tempDir.path(), "main", "Worker.jsonl"), `${more}\n`);
		await registerPersistedSubagents(registry, rootFile);
		expect(changed).toEqual(["Worker"]);
		expect(ref.history?.directCost).toBeCloseTo(0.75);
	});
});
