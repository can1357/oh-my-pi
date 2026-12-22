import { expect, it } from "bun:test";
import { TempDir } from "@oh-my-pi/pi-utils";
import { BlobStore } from "../../src/session/blob-store";
import { prepareEntryForPersistence, TRUNCATION_NOTICE } from "../../src/session/session-persistence";
import { assistantMsg } from "../utilities";
import type { ProgressiveShakeItem, ShakeRegion } from "@oh-my-pi/pi-agent-core/compaction";
import type { SessionEntry, SessionMessageEntry } from "../../src/session/session-entries";
import { projectShakeBranch, SHAKE_DELTA_TYPE, shakePlanDelta, type ShakeDelta } from "../../src/session/shake-delta";

const timestamp = new Date(0).toISOString();
const base = { entryIndex: 0, turnIndex: 1, inProtectTail: false, tokens: 100, label: "test" };
function plan(region: ShakeRegion, replacement: string): ProgressiveShakeItem {
	return { region, replacement, replacementTokens: 1, level: "elide", regionNumber: 1, score: 0 };
}
function event(id: string, parentId: string, data: ShakeDelta): SessionEntry {
	return { type: "custom", customType: SHAKE_DELTA_TYPE, id, parentId, timestamp, data };
}

it("replays splices from the end, then applies the next pass to its projected text", () => {
	const original = "abcd".repeat(9000);
	const entry: SessionMessageEntry = {
		type: "message",
		id: "u",
		parentId: null,
		timestamp,
		message: { role: "user", content: `begin/${original}/end`, timestamp: 1 },
	};
	const splice = (start: number, text: string, replacement: string) =>
		plan(
			{ ...base, kind: "block", entry, blockIndex: -1, start, end: start + text.length, originalText: text },
			replacement,
		);
	const first = shakePlanDelta([splice(6, original, "short"), splice(7 + original.length, "end", "END")]);
	const second = shakePlanDelta([splice(6, "short", "s")]);
	const branch = [entry, event("first", "u", first), event("second", "first", second)];
	const result = projectShakeBranch(branch);
	expect(result[0]).toMatchObject({ message: { content: "begin/s/END" } });
	expect(entry.message).toMatchObject({ content: `begin/${original}/end` });
	expect(JSON.stringify(first).length).toBeLessThan(800);
	expect(projectShakeBranch(result)).toBe(result);
	const sibling = [entry];
	expect(projectShakeBranch(sibling)).toBe(sibling);
});

it("retains image identity while replacing tool text, until a subsequent image edit", () => {
	const image = { type: "image" as const, data: "large".repeat(6000), mimeType: "image/png" };
	const entry: SessionMessageEntry = {
		type: "message",
		id: "r",
		parentId: null,
		timestamp,
		message: {
			role: "toolResult",
			toolName: "read",
			toolCallId: "c",
			isError: false,
			timestamp: 1,
			content: [{ type: "text", text: "first" }, image, { type: "text", text: "last" }],
		},
	};
	const data = shakePlanDelta([
		plan(
			{
				...base,
				kind: "toolResult",
				entry,
				toolCallId: "c",
				toolName: "read",
				toolArgsSummary: "",
				originalText: "first\nlast",
				isError: false,
				useless: false,
				superseded: false,
			},
			"trimmed",
		),
	]);
	const branch = [entry, event("trim", "r", data)];
	const [projected] = projectShakeBranch(branch);
	if (projected.type !== "message" || projected.message.role !== "toolResult") throw new Error("Expected tool result");
	expect(projected.message.content[1]).toBe(image);
	expect(projected.message.prunedAt).toBe(data.at);
	expect(JSON.stringify(data)).not.toContain(image.data);
	expect(
		projectShakeBranch([...branch, event("images", "trim", { at: 2, ops: [{ kind: "images", entryId: "r" }] })])[0],
	).toMatchObject({ message: { content: [{ type: "text", text: "trimmed" }] } });
	expect(entry.message).toMatchObject({
		content: [{ type: "text", text: "first" }, image, { type: "text", text: "last" }],
	});
	// Later destructive raw pruning wins; never reinsert an old retained excerpt over it.
	if (entry.message.role === "toolResult") entry.message.content = [{ type: "text", text: "pruned" }];
	expect(projectShakeBranch(branch)[0]).toBe(entry);
});

it("replays compacted excerpts after journal reload without stamping full elision", () => {
	const entry: SessionMessageEntry = {
		type: "message",
		id: "result",
		parentId: null,
		timestamp,
		message: {
			role: "toolResult",
			toolCallId: "c",
			toolName: "read",
			timestamp: 1,
			isError: false,
			content: [{ type: "text", text: "first\nmiddle\nlast" }],
		},
	};
	const item = plan(
		{
			...base,
			kind: "toolResult",
			entry,
			toolCallId: "c",
			toolName: "read",
			toolArgsSummary: "",
			originalText: "first\nmiddle\nlast",
			isError: false,
			useless: false,
			superseded: false,
		},
		"first\n…\nlast",
	);
	item.level = "compact";
	const delta = shakePlanDelta([item]);
	const raw = [entry, event("mark", "result", delta)];
	const reloaded = projectShakeBranch(JSON.parse(JSON.stringify(raw)));
	expect(reloaded).toEqual(projectShakeBranch(raw));
	const projected = reloaded[0];
	if (projected.type !== "message" || projected.message.role !== "toolResult") throw new Error("Expected result");
	expect(projected.message.content).toEqual([{ type: "text", text: "first\n…\nlast" }]);
	expect(projected.message.prunedAt).toBeUndefined();
	expect(projected.message.compactedAt).toBe(delta.at);
});

it("replays live plans against the clipped bytes of a persisted result and text span", () => {
	using dir = TempDir.createSync("shake-delta-");
	const blobs = new BlobStore(dir.path());
	const text = "0123456789".repeat(90_000);
	const result: SessionMessageEntry = {
		type: "message",
		id: "result",
		parentId: null,
		timestamp,
		message: {
			role: "toolResult",
			toolCallId: "c",
			toolName: "read",
			timestamp: 1,
			isError: false,
			content: [{ type: "text", text }],
		},
	};
	const user: SessionMessageEntry = {
		type: "message",
		id: "user",
		parentId: "result",
		timestamp,
		message: { role: "user", content: text, timestamp: 2 },
	};
	const suffix: SessionMessageEntry = { ...user, id: "suffix", parentId: "user" };
	const compacted = `${text.slice(0, 300_000)}\n[compact]\n${text.slice(-260_000)}`;
	const resultItem = plan(
		{
			...base,
			kind: "toolResult",
			entry: result,
			toolCallId: "c",
			toolName: "read",
			toolArgsSummary: "",
			originalText: text,
			isError: false,
			useless: false,
			superseded: false,
		},
		compacted,
	);
	resultItem.level = "compact";
	const delta = shakePlanDelta([
		resultItem,
		plan(
			{ ...base, kind: "prose", entry: user, blockIndex: -1, start: 0, end: text.length, originalText: text },
			"brief",
		),
		plan(
			{
				...base,
				kind: "block",
				entry: suffix,
				blockIndex: -1,
				start: 6,
				end: text.length - 6,
				originalText: text.slice(6, -6),
			},
			"block",
		),
	]);
	const raw = [result, user, suffix, event("mark", "suffix", delta)];
	const disk: SessionEntry[] = raw.map(entry => JSON.parse(JSON.stringify(prepareEntryForPersistence(entry, blobs))));
	const persistedUser = disk[1];
	if (persistedUser.type !== "message" || persistedUser.message.role !== "user") throw new Error("Expected user");
	expect(persistedUser.message.content).toContain(TRUNCATION_NOTICE);
	const projected = projectShakeBranch(disk);
	expect(projected[0]).toMatchObject({ message: { content: [{ type: "text", text: compacted }] } });
	expect(projected[1]).toMatchObject({ message: { content: "brief" } });
	expect(projected[2]).toMatchObject({ message: { content: `012345block${TRUNCATION_NOTICE}` } });
});

it("never writes a legacy argument op's placeholder into a replayed tool call", () => {
	const input = "@@:open src/app.ts\n".repeat(200);
	const assistant: SessionMessageEntry = {
		type: "message",
		id: "a",
		parentId: null,
		timestamp,
		message: { ...assistantMsg(""), content: [{ type: "toolCall", id: "c", name: "edit", arguments: { input } }] },
	};
	const legacyOp = {
		kind: "toolCallArg",
		entryId: "a",
		blockIndex: 0,
		argKey: "input",
		toolCallId: "c",
		tokens: 1_000,
		digest: Bun.hash.wyhash(input, 0n).toString(16),
		replacement: "[shaken ~1000 tokens — recover: local://1.log (region 1)]",
		replacementTokens: 16,
		level: "elide",
	};
	const legacy: SessionEntry = {
		type: "custom",
		customType: SHAKE_DELTA_TYPE,
		id: "legacy",
		parentId: "a",
		timestamp,
		data: { at: 1, ops: [legacyOp] },
	};
	const [view] = projectShakeBranch([assistant, legacy]);
	expect(view).toMatchObject({ message: { content: [{ type: "toolCall", arguments: { input } }] } });
});

it("carries a shifted persistence cutoff into the next live plan", () => {
	using dir = TempDir.createSync("shake-delta-chain-");
	const blobs = new BlobStore(dir.path());
	const text = "1234567890".repeat(75_000);
	const entry: SessionMessageEntry = {
		type: "message",
		id: "u",
		parentId: null,
		timestamp,
		message: { role: "user", timestamp: 1, content: [{ type: "text", text }] },
	};
	const trim = shakePlanDelta([
		plan(
			{ ...base, kind: "block", entry, blockIndex: 0, start: 0, end: 320_000, originalText: text.slice(0, 320_000) },
			"x",
		),
	]);
	const raw = [entry, event("first", "u", trim)];
	const [view] = projectShakeBranch(raw);
	if (
		view.type !== "message" ||
		view.message.role !== "user" ||
		!Array.isArray(view.message.content) ||
		view.message.content[0]?.type !== "text"
	)
		throw new Error("Expected user text");
	const remainder = view.message.content[0].text;
	const final = shakePlanDelta([
		plan(
			{
				...base,
				kind: "prose",
				entry: view,
				blockIndex: 0,
				start: 0,
				end: remainder.length,
				originalText: remainder,
			},
			"summary",
		),
	]);
	const disk: SessionEntry[] = [...raw, event("last", "first", final)].map(e =>
		JSON.parse(JSON.stringify(prepareEntryForPersistence(e, blobs))),
	);
	expect(projectShakeBranch(disk)[0]).toMatchObject({ message: { content: [{ type: "text", text: "summary" }] } });
});

it("collapses paired exchanges together and never collapses a result without its call", () => {
	const usage = {
		input: 1,
		output: 1,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 2,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	const assistant: SessionMessageEntry = {
		type: "message",
		id: "a",
		parentId: null,
		timestamp,
		message: {
			role: "assistant",
			api: "anthropic-messages",
			provider: "anthropic",
			model: "test",
			stopReason: "toolUse",
			timestamp: 1,
			usage,
			content: [
				{ type: "text", text: "answer" },
				...["1", "2"].map(id => ({ type: "toolCall" as const, id, name: "read", arguments: { path: id } })),
			],
		},
	};
	const results: SessionMessageEntry[] = ["1", "2"].map(id => ({
		type: "message",
		id,
		parentId: id === "1" ? "a" : "1",
		timestamp,
		message: {
			role: "toolResult",
			toolCallId: id,
			toolName: "read",
			isError: false,
			timestamp: 2,
			content: [{ type: "text", text: "result" }],
		},
	}));
	const delta = shakePlanDelta(
		results.map(entry =>
			plan(
				{
					...base,
					kind: "toolExchange",
					entry,
					assistantEntry: assistant,
					assistantEntryIndex: 0,
					toolCallId: entry.id,
					toolName: "read",
					toolArgsSummary: "",
					callTokens: 20,
					resultTokens: 50,
					isError: false,
					useless: false,
					superseded: false,
					originalText: "result",
				},
				"placeholder — recover: local://1.log",
			),
		),
	);
	const mark = event("collapse", "2", delta);
	const view = projectShakeBranch([assistant, ...results, mark]);
	// Collapsed exchanges are stub pairs (#22412): calls keep their ids with elided
	// arguments, and each result carries the note instead of the assistant text.
	expect(view[0]).toMatchObject({
		message: {
			content: [
				{ type: "text", text: "answer" },
				{ type: "toolCall", id: "1", arguments: {} },
				{ type: "toolCall", id: "2", arguments: {} },
			],
			elidedOutputTokens: 16,
		},
	});
	for (const result of view.slice(1, 3)) {
		expect(result).toMatchObject({
			message: {
				collapsedStub: true,
				content: [{ type: "text", text: "[collapsed 1 tool call (read) — recover: local://1.log]" }],
			},
		});
		expect(result).not.toHaveProperty("message.collapsedAt");
	}
	expect(projectShakeBranch([...results, mark])[0]).toBe(results[0]);
	expect(assistant.message).toMatchObject({ content: [{ type: "text", text: "answer" }, { id: "1" }, { id: "2" }] });
});
