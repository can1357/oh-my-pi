import { expect, it } from "bun:test";
import { GuestClient } from "@oh-my-pi/collab-web/src/lib/client";
import { COLLAB_PROTO, encodeBase64Url } from "@oh-my-pi/collab-web/src/lib/link";
import type { SessionEntry, SessionState } from "@oh-my-pi/pi-wire";
import type { TabContext } from "../extension/messages";
import { describeStep, type StepDescription } from "../extension/panel/describe";
import { parseTime } from "../extension/panel/schedule";
import { composePrompt, parsePrompt, TAB_AUTHORIZATION, tabContextBlock } from "../extension/panel/tab-context";
import { buildCommitted, buildTimeline, liveVerb, workingLabel } from "../extension/panel/timeline";
import { assistant, entry } from "./helpers/Ubrowserrel1";

it("serializes escaped tab attachments for the agent and reads them back as chips", () => {
	const tab = {
		tabId: 1,
		windowId: 1,
		groupId: -1,
		targetId: "PAGEab12.1",
		url: "https://example.com/?a=1&b=2",
		title: 'Fix "relay" <reconnect>',
		viewport: { width: 1440, height: 900 },
	} satisfies TabContext;
	const other = { ...tab, tabId: 2, targetId: "PAGEab12.2", title: "omp", url: "https://omp.sh/" };
	const prompt = composePrompt([tabContextBlock(tab, tab.viewport), tabContextBlock(other, null)], "Compare these");
	expect(prompt.split("\n").slice(0, 2)).toEqual([
		'<chrome-tab target="PAGEab12.1" url="https://example.com/?a=1&amp;b=2" ' +
			'title="Fix &quot;relay&quot; &lt;reconnect&gt;" viewport="1440x900"/>',
		TAB_AUTHORIZATION,
	]);
	expect(parsePrompt(prompt)).toEqual({
		text: "Compare these",
		tabs: [
			{ target: tab.targetId, url: tab.url, title: tab.title, viewport: "1440x900" },
			{ target: other.targetId, url: other.url, title: other.title, viewport: "" },
		],
	});
	const text = `Why does it say "${TAB_AUTHORIZATION}"?`;
	expect(parsePrompt(text)).toEqual({ tabs: [], text });
});

it.each<[string, Partial<StepDescription>]>([
	['tab.click("text=Merge")', { done: "Clicked “Merge”" }],
	[`tab.fill('[placeholder="Search"]', 'relay')`, { live: "Typing in Search" }],
	['tab.press("Enter")', { done: "Pressed Enter" }],
	['browser.open({app: "relay", target: "PAGEx.1"}); await tab.observe()', { done: "Read page" }],
	['tab.waitFor("text=Complete"); await tab.screenshot()', { done: "Waited for “Complete”" }],
	['tab.observe(); await tab.goto("https://omp.sh/docs"); await tab.screenshot()', { done: "Went to omp.sh/docs" }],
	["data.select('a'); console.log(rows.text())", { icon: "terminal" }],
])("describes the visible operation in %s", (code, expected) => {
	expect(describeStep("eval", { language: "js", code: `await ${code}` }, undefined)).toMatchObject(expected);
});

it("keeps click and drag coordinates even when a custom title overrides the inferred label", () => {
	const label = (code: string, title?: string) => describeStep("eval", { language: "js", code, title }, undefined);
	expect(label("await tab.clickAt(203, 128)", "Clicked “Checks”")).toMatchObject({
		done: "Clicked “Checks”",
		point: { x: 203, y: 128 },
		motion: "click",
	});
	expect(label("await tab.drag({ x: 10, y: 20 }, { x: 300, y: 40 })").drag).toEqual({
		from: { x: 10, y: 20 },
		to: { x: 300, y: 40 },
	});
});

it.each([
	['@@:open "src/two words.ts"\n@@:find\nold\n@@:rep\n*** Edit File: phantom.ts', "Edited `two words.ts`"],
	["*** Edit File: src/legacy.ts all\n*** Find\nold\n*** Replace\nnew", "Edited `legacy.ts`"],
	["\\@@:open quoted.ts\n @@:open indented.ts\n@@:OPEN uppercase.ts", "Edited files"],
	['@@:open "a.ts"\n@@:find\nold\u2028@@:open not-a-row.ts\n@@:rep\nnew', "Edited `a.ts`"],
])("names only an edit target in the panel for %s", (input, caption) => {
	expect(describeStep("edit", { input }, undefined).done).toBe(caption);
});

it("uses the first shell line and intent summaries for generic step labels", () => {
	expect(describeStep("bash", { command: "bun test\necho done" }, undefined).done).toBe("Ran `bun test`");
	expect(describeStep("mystery_tool", {}, "Checking the queue").live).toBe("Checking the queue");
	expect(describeStep("mystery_tool", { i: "Checking the queue: How many jobs remain?" }, undefined)).toMatchObject({
		live: "Checking the queue",
		done: "Checking the queue",
	});
});

const call = (id: string) => ({ type: "toolCall" as const, id, name: "bash", arguments: { command: id } });
const result = (toolCallId: string) =>
	entry(`r-${toolCallId}`, {
		toolCallId,
		toolName: "bash",
		role: "toolResult",
		content: [],
		isError: false,
		timestamp: 0,
	});

function build(entries: SessionEntry[], extra: Partial<Parameters<typeof buildTimeline>[1]> = {}) {
	const snapshot = { entries, activeTools: new Map(), stream: null, streamDone: false, ...extra };
	return buildTimeline(buildCommitted(snapshot), snapshot);
}

it("reconstructs compaction dividers from stored facts and skips bookkeeping deltas", () => {
	const base = { parentId: null, timestamp: "2026-01-01T00:00:00Z" };
	const marker = { method: "spotlight", trigger: "cold-resume", tokensBefore: 800, tokensAfter: 500 };
	const rows = build([
		{ ...base, id: "ignored", type: "custom", customType: "shake-delta-v1", data: {} },
		{
			...base,
			id: "cold",
			type: "custom_message",
			customType: "idle-compaction-marker",
			content: "old marker text",
			details: marker,
			display: true,
		},
		{
			...base,
			id: "delta",
			type: "custom",
			customType: "shake-delta-v1",
			data: { marker: { method: "shake", trigger: "shake", tokensBefore: 600, tokensFreed: 200 } },
		},
		{
			...base,
			id: "summary",
			type: "compaction",
			method: "smolscan",
			summary: "Notes",
			firstKeptEntryId: "cold",
			tokensBefore: 900,
			tokensAfter: 300,
			warning: "retry needed",
		},
	]);
	expect(rows).toMatchObject([
		{ kind: "divider", label: "🔦 Spotlit ❄️ · 800 → 500 tokens" },
		{ kind: "divider", label: "🫨 Shaken · 200 tokens freed" },
		{ kind: "divider", label: "🤌 Smolscanned · 900 → 300 tokens · retry needed", detail: "Notes" },
	]);
});

it("groups steps across messages and thoughts, without duplicating a streamed step when it lands", () => {
	const entries = [
		entry("u", { role: "user", content: "go", timestamp: 0 }),
		entry("a1", assistant([{ type: "text", text: "Checking." }, call("c1")])),
		result("c1"),
		entry("a2", assistant([{ type: "thinking", thinking: "one more" }, call("c2")])),
		result("c2"),
	];
	const stream = assistant([call("c3")]);
	const activeTools = new Map([
		["c3", { toolCallId: "c3", toolName: "bash", args: { command: "bun test" }, startedAt: 1 }],
	]);
	const live = build(entries, { stream, activeTools });
	expect(live.map(item => item.kind)).toEqual(["user", "reply", "steps"]);
	expect(live[2]).toMatchObject({
		rows: [
			{ id: "c1", running: false },
			{ thought: "one more" },
			{ id: "c2", running: false },
			{ id: "c3", running: true },
		],
	});
	expect(liveVerb({ activeTools, awaitingWork: false, stream, streamDone: false, uiRequest: null })).toBe(
		"Running `bun test`",
	);

	const final = entry("a4", assistant([{ type: "text", text: "Done." }, call("c4")]));
	const landed = build([...entries, entry("a3", stream), result("c3"), final], { stream, streamDone: true });
	expect(landed.map(item => item.kind)).toEqual(["user", "reply", "steps", "reply", "steps"]);
	expect(landed[2]).toMatchObject({ stepCount: 3, running: false });
	expect(landed[4]).toMatchObject({ stepCount: 1 });
});

it("leaves the working row unlabeled while a running step already names the work", () => {
	const activeTools = new Map([
		["c2", { toolCallId: "c2", toolName: "bash", args: { command: "bun test" }, startedAt: 1 }],
	]);
	const running = { activeTools, awaitingWork: false, stream: null, streamDone: false, uiRequest: null };
	const entries = [
		entry("u", { role: "user", content: "go", timestamp: 0 }),
		entry("a1", assistant([call("c1")])),
		result("c1"),
		entry("a2", assistant([call("c2")])),
	];
	expect(workingLabel(build(entries, running), running)).toBeNull();

	// Between steps, nothing in the transcript says what the model is doing.
	const idle = { activeTools: new Map(), awaitingWork: false, stream: null, streamDone: false, uiRequest: null };
	expect(workingLabel(build([...entries, result("c2")], idle), idle)).toBe("Thinking");
});

it("names the wait for background work only while no turn runs or is about to", () => {
	const streaming: SessionState = {
		isStreaming: true,
		queuedMessageCount: 0,
		cwd: "/work",
		participants: [],
		runStartedAt: 1,
	};
	const waiting = { ...streaming, isStreaming: false };
	const client = new GuestClient(`roomroomroom1234#${encodeBase64Url(new Uint8Array(32))}`, "tester");
	/** The labels of the working row and of the page tag. */
	const labels = () => {
		const snapshot = client.getSnapshot();
		return [workingLabel(build([...snapshot.entries], snapshot), snapshot), liveVerb(snapshot)];
	};
	try {
		client.applyFrameForTest({
			t: "welcome",
			proto: COLLAB_PROTO,
			header: { type: "session", id: "s1", timestamp: "2026-01-01T00:00:00Z", cwd: "/work" },
			state: streaming,
			agents: [],
			entryCount: 0,
		});
		const reply = entry("a1", assistant([{ type: "text", text: "Started the build." }], "stop"));
		client.applyFrameForTest({ t: "entry", entry: reply });
		// The host may go straight on to its next turn: only its state tells that it waits.
		client.applyFrameForTest({ t: "event", event: { type: "agent_end", isTerminal: false } });
		expect(labels()).toEqual(["Thinking", "Thinking"]);
		client.applyFrameForTest({ t: "state", state: waiting });
		expect(labels()).toEqual(["Waiting for background work", "Waiting for background work"]);
		client.applyFrameForTest({ t: "event", event: { type: "agent_start" } });
		expect(labels()).toEqual(["Thinking", "Thinking"]);
		client.applyFrameForTest({ t: "event", event: { type: "agent_end", isTerminal: false } });
		for (const busy of [{ isRetrying: true }, { isCompacting: true }]) {
			client.applyFrameForTest({ t: "state", state: { ...waiting, ...busy } });
			expect(labels()).toEqual(["Thinking", "Thinking"]);
		}
	} finally {
		client.close();
	}
});

it.each([
	["9", "09:00"],
	["9:30 pm", "21:30"],
	["12am", "00:00"],
	["2115", "21:15"],
	["25:00", null],
	["13pm", null],
	["soon", null],
])("normalizes time entry %s to %s", (raw, time) => {
	expect(parseTime(raw)).toBe(time);
});
