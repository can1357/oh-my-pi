import { describe, expect, it } from "bun:test";
import * as AIError from "@oh-my-pi/pi-ai/error";
import {
	ledgerDevelopers,
	ledgerEntries,
	planTurn,
	replayPrompt,
	toolResultDelivery,
	transcriptDigest,
} from "@oh-my-pi/pi-ai/providers/antigravity-cli/reconcile";
import type { DeveloperMessage, ImageContent, Message, TextContent, UserMessage } from "@oh-my-pi/pi-ai/types";
import { kTransientControl } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { compactShakeText, shakeCompactFooter } from "@oh-my-pi/pi-utils/shake-text";
import { assistantMessage, toolResultMessage } from "./helpers/uai2";

function user(content: string | (TextContent | ImageContent)[]): UserMessage {
	return { role: "user", content, timestamp: 0 };
}

function img(data: string): ImageContent {
	return { type: "image", data, mimeType: "image/png" };
}

/** A finished agy turn: read a file, then answer. */
function turn(): Message[] {
	return [
		user("check foo"),
		assistantMessage([{ type: "toolCall", id: "agy_1", name: "read", arguments: { path: "foo" } }]),
		toolResultMessage("agy_1", "x".repeat(200)),
		assistantMessage([{ type: "text", text: "done" }], { stopReason: "stop" }),
	];
}

function recordCheckpoint(messages: Message[], conversationId: string) {
	const answer = assistantMessage([{ type: "text", text: conversationId }], { stopReason: "stop" });
	messages.push(answer);
	const payload = {
		type: "antigravityCli" as const,
		conversationId,
		digest: transcriptDigest(messages),
		checkpoint: { steps: messages.length, generations: messages.length, executions: messages.length },
	};
	answer.providerPayload = payload;
	return payload;
}

describe("antigravity-cli planTurn", () => {
	it("restores the newest unchanged prefix and replays only the edited suffix", () => {
		const messages: Message[] = [user("café\n表")];
		const first = recordCheckpoint(messages, "first");
		// Persisted SHA-256 of the two canonical UTF-8 JSON lines, including the final newline.
		expect(first.digest).toBe("695142fa13ecd30653c462dc58c9913ba0b16683398bb7734ea4a385a30bbf59");
		messages.push(user([img("YQ==")]), ...turn().slice(1, 3));
		const second = recordCheckpoint(messages, "second");
		const split = messages.length;
		messages.push(user("original"));
		const third = recordCheckpoint(messages, "third");
		expect(planTurn(messages, undefined)).toEqual({
			kind: "restore",
			conversationId: third.conversationId,
			digest: third.digest,
			checkpoint: third.checkpoint,
			replay: [],
		});

		messages[split] = user("edited");
		const pending = assistantMessage([{ type: "toolCall", id: "agy_2", name: "read", arguments: { path: "bar" } }]);
		messages.push(pending);
		pending.providerPayload = {
			type: "antigravityCli",
			conversationId: "pending",
			digest: transcriptDigest(messages),
		};
		expect(planTurn(messages, undefined)).toEqual({
			kind: "restore",
			conversationId: second.conversationId,
			digest: second.digest,
			checkpoint: second.checkpoint,
			replay: messages.slice(split),
		});
		messages[2] = user([img("Yg==")]);
		expect(planTurn(messages, undefined)).toMatchObject({
			kind: "restore",
			digest: first.digest,
			replay: messages.slice(2),
		});
	});

	it("reads shared tool arguments once across stale checkpoints and skips uncheckpointed input", () => {
		let reads = 0;
		const args = {
			get path() {
				reads++;
				return "foo";
			},
		};
		const call = assistantMessage([{ type: "toolCall", id: "agy_1", name: "read", arguments: args }]);
		const messages: Message[] = [user("original"), call, toolResultMessage("agy_1")];
		expect(planTurn(messages, undefined).kind).toBe("fresh");
		expect(reads).toBe(0);
		recordCheckpoint(messages, "first");
		messages.push(user("next"));
		recordCheckpoint(messages, "second");
		messages.push(user("again"), call);
		messages[0] = user("edited");
		reads = 0;
		const plan = planTurn(messages, undefined);
		expect(reads).toBe(1);
		expect(plan).toEqual({ kind: "fresh", replay: messages });
	});

	it("resumes the live conversation after omp prunes a tool result agy already received", () => {
		const messages = turn();
		const ledger = { entries: ledgerEntries(messages), developers: ledgerDevelopers(messages) };
		messages[2] = toolResultMessage("agy_1", "[Uneventful result elided]", { prunedAt: 1 });
		const next = user("commit and push the changes");

		expect(planTurn([...messages, next], ledger)).toEqual({ kind: "resume", toolResult: undefined, input: [next] });
	});

	it("reseeds when a tool result changes without being pruned or a pruned result belongs to another call", () => {
		const rewritten = turn();
		const ledger = { entries: ledgerEntries(rewritten), developers: ledgerDevelopers(rewritten) };
		rewritten[2] = toolResultMessage("agy_1", "different output");
		expect(planTurn([...rewritten, user("next")], ledger).kind).toBe("fresh");

		const foreign = turn();
		foreign[2] = toolResultMessage("agy_2", "[Uneventful result elided]", { prunedAt: 1 });
		expect(planTurn([...foreign, user("next")], ledger).kind).toBe("fresh");
	});

	it("resumes after a tool result is compacted", () => {
		const compacted = turn();
		const compactedLedger = { entries: ledgerEntries(compacted), developers: ledgerDevelopers(compacted) };
		compacted[2] = toolResultMessage("agy_1", "head\n[… 40 lines compacted (~400 tokens)]", { compactedAt: 1 });
		const next = user("continue");
		expect(planTurn([...compacted, next], compactedLedger)).toEqual({
			kind: "resume",
			toolResult: undefined,
			input: [next],
		});

		const withImage = [
			user("read screenshot"),
			assistantMessage([{ type: "toolCall", id: "agy_img", name: "read", arguments: { path: "shot.png" } }]),
			toolResultMessage("agy_img", "", {
				content: [{ type: "text", text: "x".repeat(200) }, img("SHOT")],
			}),
			assistantMessage([{ type: "text", text: "seen" }], { stopReason: "stop" }),
		];
		const imageLedger = { entries: ledgerEntries(withImage), developers: ledgerDevelopers(withImage) };
		withImage[2] = toolResultMessage("agy_img", "", {
			content: [{ type: "text", text: "head\n[… 10 lines compacted (~80 tokens)]" }, img("SHOT")],
			compactedAt: 2,
		});
		expect(planTurn([...withImage, next], imageLedger)).toEqual({
			kind: "resume",
			toolResult: undefined,
			input: [next],
		});
	});

	it("reseeds on unannotated compaction or mismatched compact metadata", () => {
		const base = turn();
		const ledger = { entries: ledgerEntries(base), developers: ledgerDevelopers(base) };
		const next = user("next");

		const unannotatedCompact = [...base];
		unannotatedCompact[2] = toolResultMessage("agy_1", "head\n[… 40 lines compacted (~400 tokens)]");
		expect(planTurn([...unannotatedCompact, next], ledger).kind).toBe("fresh");

		const renamedCompact = [...base];
		renamedCompact[2] = toolResultMessage("agy_1", "head\n[… 40 lines compacted (~400 tokens)]", {
			toolName: "bash",
			compactedAt: 1,
		});
		expect(planTurn([...renamedCompact, next], ledger).kind).toBe("fresh");

		const erroredCompact = [...base];
		erroredCompact[2] = toolResultMessage("agy_1", "head\n[… 40 lines compacted (~400 tokens)]", {
			isError: true,
			compactedAt: 1,
		});
		expect(planTurn([...erroredCompact, next], ledger).kind).toBe("fresh");

		const foreignCompact = [...base];
		foreignCompact[2] = toolResultMessage("agy_2", "head\n[… 40 lines compacted (~400 tokens)]", { compactedAt: 1 });
		expect(planTurn([...foreignCompact, next], ledger).kind).toBe("fresh");
	});

	it("resumes after shaking assistant text and thinking while clamping a user image", () => {
		const fence = "```ts\nconst oldSource = true;\n```";
		const answer = assistantMessage(
			[
				{ type: "thinking", thinking: "old reasoning" },
				{ type: "text", text: `Original answer\n${fence}\nKeep this` },
			],
			{ stopReason: "stop" },
		);
		const messages = [user([{ type: "text", text: `Analyze\n${fence}` }, img("A")]), answer];
		const ledger = { entries: ledgerEntries(messages), developers: ledgerDevelopers(messages) };
		const next = user("latest request");
		const reduced = user([
			{ type: "text", text: "Analyze\n[shaken ~10 tokens]" },
			{ type: "text", text: "[1 image omitted: provider image limit]" },
		]);
		const shaken = assistantMessage([{ type: "text", text: "Original answer\n[shaken ~10 tokens]\nKeep this" }]);
		expect(planTurn([reduced, shaken, next], ledger)).toEqual({
			kind: "resume",
			toolResult: undefined,
			input: [next],
		});
	});

	it("reseeds if a shake placeholder conceals an edit to non-eligible text", () => {
		const messages = [user("Please keep this instruction"), ...turn().slice(1)];
		const ledger = { entries: ledgerEntries(messages), developers: ledgerDevelopers(messages) };
		messages[0] = user("[shaken ~20 tokens]");
		expect(planTurn([...messages, user("next")], ledger).kind).toBe("fresh");

		messages[0] = user("[shaken ~600 tokens]");
		expect(planTurn([...messages, user("next")], ledger).kind).toBe("fresh");
	});

	it("resumes after shake shortens or elides a whole prose reply, but not after an edit to it", () => {
		const prose = Array.from(
			{ length: 60 },
			(_, i) => `Line ${i}: notes on legacy parser internals and tradeoffs.`,
		).join("\n");
		const compacted = compactShakeText(prose, { footer: omitted => shakeCompactFooter(omitted, 900, 1, "4") })!;
		const reply = (text: string) => assistantMessage([{ type: "text", text }], { stopReason: "stop" });
		const next = user("continue");
		const ledger = {
			entries: ledgerEntries([user("start"), reply(prose)]),
			developers: ledgerDevelopers([user("start"), reply(prose)]),
		};
		const planFor = (text: string) => planTurn([user("start"), reply(text), next], ledger);

		const resumed = { kind: "resume" as const, toolResult: undefined, input: [next] };
		expect(planFor(compacted)).toEqual(resumed);
		expect(planFor("[shaken ~900 tokens — recover: local://4.log (region 1)]")).toEqual(resumed);
		expect(planFor(compacted.replace("Line 0", "Edited 0")).kind).toBe("fresh");
	});

	it("keeps durable @file developers in identity: OLD to NEW reseeds instead of restoring", () => {
		const oldFile: DeveloperMessage = { role: "developer", content: "@file OLD", timestamp: 0, attribution: "user" };
		const answer = assistantMessage([{ type: "text", text: "done" }], { stopReason: "stop" });
		const base = [user("check"), oldFile, answer];
		answer.providerPayload = {
			type: "antigravityCli",
			conversationId: "original",
			digest: transcriptDigest(base),
			checkpoint: { steps: 1, generations: 1, executions: 1 },
		};
		const branched: Message[] = [user("check"), { ...oldFile, content: "@file NEW" }, answer, user("next")];
		expect(planTurn(branched, undefined).kind).toBe("fresh");
		// Unchanged durable rows still restore.
		expect(planTurn([...base, user("next")], undefined).kind).toBe("restore");
	});

	it("resumes when a transient-marked row was recorded then dropped from the rebuilt transcript", () => {
		const control: DeveloperMessage = {
			role: "developer",
			content: "delegate",
			timestamp: 0,
			[kTransientControl]: "continuation",
		};
		const messages = turn();
		const withControl = [messages[0]!, control, ...messages.slice(1)];
		const ledger = { entries: ledgerEntries(withControl), developers: ledgerDevelopers(withControl) };
		const next = user("next");
		expect(planTurn([...messages, next], ledger)).toEqual({ kind: "resume", toolResult: undefined, input: [next] });
		// Present in both: still resumes past it without re-sending.
		expect(planTurn([...withControl, next], ledger)).toEqual({
			kind: "resume",
			toolResult: undefined,
			input: [next],
		});
	});

	it("reseeds fresh (never restoring) when a dropped recorded plan directive held a checkpoint", () => {
		const control: DeveloperMessage = {
			role: "developer",
			content: "plan mode directive",
			timestamp: 0,
			[kTransientControl]: "plan",
		};
		const answer = assistantMessage([{ type: "text", text: "done" }], { stopReason: "stop" });
		const held: Message[] = [user("check"), control, answer];
		answer.providerPayload = {
			type: "antigravityCli",
			conversationId: "original",
			digest: transcriptDigest(held),
			checkpoint: { steps: 1, generations: 1, executions: 1 },
		};
		const ledger = { entries: ledgerEntries(held), developers: ledgerDevelopers(held) };
		const rebuilt: Message[] = [user("check"), answer, user("next")];
		// Without a ledger (session reload) the dropped directive no longer validates the
		// checkpoint: mode rows count in the digest, so the rebuilt slice hashes differently.
		expect(planTurn(rebuilt, undefined).kind).toBe("fresh");
		// Unchanged transcript still restores.
		expect(planTurn([...held, user("next")], undefined).kind).toBe("restore");
		const plan = planTurn(rebuilt, ledger);
		expect(plan.kind).toBe("fresh");
		expect(plan).toEqual({ kind: "fresh", replay: rebuilt });
	});

	it("reseeds fresh (never restoring) when a dropped recorded vibe directive held a checkpoint", () => {
		const control: DeveloperMessage = {
			role: "developer",
			content: "vibe mode directive",
			timestamp: 0,
			[kTransientControl]: "vibe",
		};
		const answer = assistantMessage([{ type: "text", text: "done" }], { stopReason: "stop" });
		const held: Message[] = [user("check"), control, answer];
		answer.providerPayload = {
			type: "antigravityCli",
			conversationId: "original",
			digest: transcriptDigest(held),
			checkpoint: { steps: 1, generations: 1, executions: 1 },
		};
		const ledger = { entries: ledgerEntries(held), developers: ledgerDevelopers(held) };
		const rebuilt: Message[] = [user("check"), answer, user("next")];
		expect(planTurn(rebuilt, undefined).kind).toBe("fresh");
		// Unchanged transcript still restores.
		expect(planTurn([...held, user("next")], undefined).kind).toBe("restore");
		const plan = planTurn(rebuilt, ledger);
		expect(plan.kind).toBe("fresh");
		if (plan.kind !== "fresh") throw new Error("expected a fresh plan");
		expect(plan).toEqual({ kind: "fresh", replay: rebuilt });
	});

	it("restores a clean pre-vibe checkpoint after the mode exits, replaying only the suffix", () => {
		const vibe: DeveloperMessage = {
			role: "developer",
			content: "vibe mode directive",
			timestamp: 0,
			[kTransientControl]: "vibe",
		};
		// A long history checkpointed just before Vibe was entered; replaying it whole would exceed the replay limit.
		const history: Message[] = [user("x".repeat(200_000))];
		const checkpoint = recordCheckpoint(history, "pre-vibe");
		// The Vibe row and the director turn were recorded after the checkpoint, then dropped on exit.
		const during: Message[] = [...history, vibe, user("director")];
		const ledger = { entries: ledgerEntries(during), developers: ledgerDevelopers(during) };
		const rebuilt: Message[] = [...history, user("next")];
		const plan = planTurn(rebuilt, ledger);
		expect(plan).toEqual({
			kind: "restore",
			conversationId: checkpoint.conversationId,
			digest: checkpoint.digest,
			checkpoint: checkpoint.checkpoint,
			replay: [rebuilt[rebuilt.length - 1]!],
		});
		if (plan.kind !== "restore") throw new Error("expected a restore plan");
		expect(() => replayPrompt(plan.replay)).not.toThrow();
	});

	it("reseeds fresh when another transient row replaces a recorded plan directive mid-prefix", () => {
		const plan: DeveloperMessage = {
			role: "developer",
			content: "plan mode directive",
			timestamp: 0,
			[kTransientControl]: "plan",
		};
		const vibe: DeveloperMessage = {
			role: "developer",
			content: "vibe mode directive",
			timestamp: 0,
			[kTransientControl]: "vibe",
		};
		const answer = assistantMessage([{ type: "text", text: "done" }], { stopReason: "stop" });
		const held: Message[] = [user("check"), plan, answer];
		answer.providerPayload = {
			type: "antigravityCli",
			conversationId: "original",
			digest: transcriptDigest(held),
			checkpoint: { steps: 1, generations: 1, executions: 1 },
		};
		const ledger = { entries: ledgerEntries(held), developers: ledgerDevelopers(held) };
		const rebuilt: Message[] = [user("check"), vibe, answer, user("next")];
		// The matcher drops the old Plan row while trying to match Vibe; that dropped-mode
		// detection must win over the resulting mismatch, never restore or resume.
		const planResult = planTurn(rebuilt, ledger);
		expect(planResult.kind).toBe("fresh");
		expect(planResult).toEqual({ kind: "fresh", replay: rebuilt });
		// With no ledger the swapped directive also fails the checkpoint digest.
		expect(planTurn(rebuilt, undefined).kind).toBe("fresh");
	});

	it("reseeds on a changed or inserted durable developer mid-prefix", () => {
		const durable: DeveloperMessage = { role: "developer", content: "@file A", timestamp: 0, attribution: "user" };
		const messages = turn();
		const withDurable = [messages[0]!, durable, ...messages.slice(1)];
		const ledger = { entries: ledgerEntries(withDurable), developers: ledgerDevelopers(withDurable) };
		expect(ledger.entries).toHaveLength(messages.length + 1);
		const changed = [messages[0]!, { ...durable, content: "@file B" }, ...messages.slice(1), user("next")];
		expect(planTurn(changed, ledger).kind).toBe("fresh");
		const inserted = [messages[0]!, durable, { ...durable, content: "@file B" }, ...messages.slice(1), user("next")];
		expect(planTurn(inserted, ledger).kind).toBe("fresh");
	});

	it("reseeds when durable developers are reordered mid-prefix", () => {
		const d1: DeveloperMessage = { role: "developer", content: "one", timestamp: 0, attribution: "agent" };
		const d2: DeveloperMessage = { role: "developer", content: "two", timestamp: 0, attribution: "agent" };
		const messages = turn();
		const held = [messages[0]!, d1, d2, ...messages.slice(1)];
		const ledger = { entries: ledgerEntries(held), developers: ledgerDevelopers(held) };
		const reordered = [messages[0]!, d2, d1, ...messages.slice(1), user("next")];
		expect(planTurn(reordered, ledger).kind).toBe("fresh");
	});

	it("resumes with a transient developer-only tail when the ledger holds a durable developer", () => {
		const durable: DeveloperMessage = { role: "developer", content: "@file OLD", timestamp: 0, attribution: "user" };
		const messages: Message[] = [
			user("check"),
			durable,
			assistantMessage([{ type: "text", text: "done" }], { stopReason: "stop" }),
		];
		const ledger = { entries: ledgerEntries(messages), developers: ledgerDevelopers(messages) };
		const tail: DeveloperMessage = {
			role: "developer",
			content: "length stop reminder",
			timestamp: 0,
			attribution: "agent",
			[kTransientControl]: "continuation",
		};
		expect(planTurn([...messages, tail], ledger)).toEqual({ kind: "resume", toolResult: undefined, input: [tail] });
	});

	it("excludes a transient-marked continuation sibling from checkpoint identity", () => {
		const transient: DeveloperMessage = {
			role: "developer",
			content: "continue",
			timestamp: 0,
			attribution: "agent",
			[kTransientControl]: "continuation",
		};
		const answer = assistantMessage([{ type: "text", text: "done" }], { stopReason: "stop" });
		const base: Message[] = [user("check"), answer];
		answer.providerPayload = {
			type: "antigravityCli",
			conversationId: "original",
			digest: transcriptDigest(base),
			checkpoint: { steps: 1, generations: 1, executions: 1 },
		};
		const withTransient: Message[] = [base[0]!, transient, answer, user("next")];
		expect(planTurn(withTransient, undefined).kind).toBe("restore");
		expect(transcriptDigest(withTransient.slice(0, 3))).toBe(transcriptDigest(base));
	});

	it("resumes with a developer-only tail after a complete transcript", () => {
		const messages = turn();
		const ledger = { entries: ledgerEntries(messages), developers: ledgerDevelopers(messages) };
		const tail: DeveloperMessage = { role: "developer", content: "new note", timestamp: 0, attribution: "agent" };
		expect(planTurn([...messages, tail], ledger)).toEqual({ kind: "resume", toolResult: undefined, input: [tail] });
	});

	it("does not restore when a durable developer is inserted before the checkpoint assistant", () => {
		const answer = assistantMessage([{ type: "text", text: "done" }], { stopReason: "stop" });
		const base = [user("check"), answer];
		answer.providerPayload = {
			type: "antigravityCli",
			conversationId: "original",
			digest: transcriptDigest(base),
			checkpoint: { steps: 1, generations: 1, executions: 1 },
		};
		const inserted: DeveloperMessage = { role: "developer", content: "@file NEW", timestamp: 0, attribution: "user" };
		const branched: Message[] = [user("check"), inserted, answer, user("next")];
		expect(planTurn(branched, undefined).kind).toBe("fresh");
	});

	it("reseeds when dropping thinking also changes a tool call", () => {
		const call = { type: "toolCall" as const, id: "agy_1", name: "read", arguments: { path: "foo" } };
		const messages = [user("check foo"), assistantMessage([{ type: "thinking", thinking: "old" }, call])];
		const ledger = {
			entries: ledgerEntries(messages),
			developers: ledgerDevelopers(messages),
			pendingToolCallId: call.id,
		};
		const result = toolResultMessage(call.id);
		const edited = assistantMessage([{ ...call, arguments: { path: "bar" } }]);
		expect(planTurn([messages[0], edited, result], ledger).kind).toBe("fresh");
	});

	it("resumes across multi-step, reminder-prefixed image-only, and stacked count+byte clamps", () => {
		const reminder = { type: "text" as const, text: "<system-reminder>Today: 2026-12-05</system-reminder>" };
		const messages: Message[] = [
			user([reminder, img("D")]),
			assistantMessage([{ type: "text", text: "ok0" }], { stopReason: "stop" }),
			user([{ type: "text", text: "compare" }, img("A"), img("B"), img("C")]),
			assistantMessage([{ type: "text", text: "ok" }], { stopReason: "stop" }),
		];
		const ledger1 = { entries: ledgerEntries(messages), developers: ledgerDevelopers(messages) };
		messages[0] = user([reminder, { type: "text", text: "[image omitted: provider image limit]" }]);
		messages[2] = user([
			{ type: "text", text: "compare" },
			img("C"),
			{ type: "text", text: "[1 image omitted: provider image limit]" },
			{ type: "text", text: "[1 image omitted: provider image limit]" },
		]);
		const next1 = user("step 1");
		expect(planTurn([...messages, next1], ledger1)).toEqual({
			kind: "resume",
			toolResult: undefined,
			input: [next1],
		});

		const ledger2 = {
			entries: ledgerEntries([...messages, next1]),
			developers: ledgerDevelopers([...messages, next1]),
		};
		messages[2] = user([
			{ type: "text", text: "compare" },
			{ type: "text", text: "[3 images omitted: provider image limit]" },
		]);
		const next2 = user("step 2");
		expect(planTurn([...messages, next1, next2], ledger2)).toEqual({
			kind: "resume",
			toolResult: undefined,
			input: [next2],
		});
	});

	it.each<[string, (TextContent | ImageContent)[]]>([
		[
			"text changed",
			[
				{ type: "text", text: "edited" },
				img("A"),
				{ type: "text", text: "after" },
				{ type: "text", text: "[1 image omitted: provider image limit]" },
			],
		],
		[
			"image swapped",
			[
				{ type: "text", text: "before" },
				img("OTHER"),
				{ type: "text", text: "after" },
				{ type: "text", text: "[1 image omitted: provider image limit]" },
			],
		],
		[
			"image moved across text",
			[
				{ type: "text", text: "before" },
				img("B"),
				{ type: "text", text: "after" },
				{ type: "text", text: "[1 image omitted: provider image limit]" },
			],
		],
		["unlabelled drop", [{ type: "text", text: "before" }, img("A"), { type: "text", text: "after" }]],
	])("reseeds on %s", (_label, replacement) => {
		const messages: Message[] = [
			user([{ type: "text", text: "before" }, img("A"), { type: "text", text: "after" }, img("B")]),
			assistantMessage([{ type: "text", text: "ok" }], { stopReason: "stop" }),
		];
		const ledger = { entries: ledgerEntries(messages), developers: ledgerDevelopers(messages) };
		messages[0] = user(replacement);
		expect(planTurn([...messages, user("next")], ledger).kind).toBe("fresh");
	});

	it("restores the newest checkpoint across local elisions from that conversation's recorded ledger", () => {
		const messages: Message[] = [
			user([{ type: "text", text: "Analyze\n```ts\nconst oldSource = true;\n```" }, img("A")]),
			assistantMessage(
				[
					{ type: "thinking", thinking: "old reasoning" },
					{ type: "text", text: "Original answer\n```ts\nconst oldSource = true;\n```\nKeep this" },
				],
				{ stopReason: "stop" },
			),
			toolResultMessage("agy_1", "x".repeat(200)),
		];
		recordCheckpoint(messages, "conv-a");
		messages.push(user("second question"));
		const second = recordCheckpoint(messages, "conv-a");
		const recorded = { entries: ledgerEntries(messages), developers: ledgerDevelopers(messages) };

		messages[0] = user([
			{ type: "text", text: "Analyze\n[shaken ~10 tokens]" },
			{ type: "text", text: "[1 image omitted: provider image limit]" },
		]);
		messages[1] = assistantMessage([{ type: "text", text: "Original answer\n[shaken ~10 tokens]\nKeep this" }], {
			stopReason: "stop",
		});
		messages[2] = toolResultMessage("agy_1", "[Uneventful result elided]", { prunedAt: 1 });
		const next = user("after elisions");
		messages.push(next);

		expect(planTurn(messages, undefined)).toEqual({ kind: "fresh", replay: messages });
		expect(planTurn(messages, undefined, id => (id === "conv-a" ? recorded : undefined))).toEqual({
			kind: "restore",
			conversationId: "conv-a",
			digest: second.digest,
			checkpoint: second.checkpoint,
			replay: [next],
		});
	});

	it("trusts a recorded ledger only as far as it reaches, and never across an edit", () => {
		const messages = turn();
		const first = recordCheckpoint(messages, "conv-a");
		messages.push(user("next turn"));
		recordCheckpoint(messages, "conv-a");
		const recorded = { entries: ledgerEntries(messages), developers: ledgerDevelopers(messages) };
		messages[2] = toolResultMessage("agy_1", "[Uneventful result elided]", { prunedAt: 1 });
		messages.push(user("after"));

		const throughFirst = {
			entries: recorded.entries.slice(0, 5),
			developers: recorded.developers,
		};
		expect(planTurn(messages, undefined, () => throughFirst)).toEqual({
			kind: "restore",
			conversationId: "conv-a",
			digest: first.digest,
			checkpoint: first.checkpoint,
			replay: messages.slice(5),
		});

		const edited = [user("a completely rewritten first prompt"), ...messages.slice(1)];
		expect(planTurn(edited, undefined, () => recorded)).toEqual({ kind: "fresh", replay: edited });
	});

	it("probes only the winning checkpoint's store, newest usable first", () => {
		const messages: Message[] = [user("q1")];
		recordCheckpoint(messages, "deleted-side-1");
		messages.push(user("q2"));
		recordCheckpoint(messages, "deleted-side-2");
		messages.push(user("q3"));
		const newest = recordCheckpoint(messages, "main");
		messages.push(user("follow-up"));

		const probed: string[] = [];
		const onDisk = (id: string) => {
			probed.push(id);
			return id === "main";
		};

		expect(planTurn(messages, undefined, undefined, onDisk)).toEqual({
			kind: "restore",
			conversationId: newest.conversationId,
			digest: newest.digest,
			checkpoint: newest.checkpoint,
			replay: [user("follow-up")],
		});
		expect(probed).toEqual(["main"]);
	});

	it("falls back to the newest store still on disk and probes no older one", () => {
		const messages: Message[] = [user("q1")];
		recordCheckpoint(messages, "kept-older");
		messages.push(user("q2"));
		const survivor = recordCheckpoint(messages, "kept-newer");
		messages.push(user("q3"));
		recordCheckpoint(messages, "deleted-side");
		messages.push(user("follow-up"));

		const probed: string[] = [];
		const onDisk = (id: string) => {
			probed.push(id);
			return id !== "deleted-side";
		};

		expect(planTurn(messages, undefined, undefined, onDisk)).toEqual({
			kind: "restore",
			conversationId: survivor.conversationId,
			digest: survivor.digest,
			checkpoint: survivor.checkpoint,
			replay: messages.slice(4),
		});
		expect(probed).toEqual(["deleted-side", "kept-newer"]);
	});
});

describe("antigravity-cli toolResultDelivery", () => {
	it("keeps small text inline over MCP and sends nothing ahead of it", () => {
		expect(toolResultDelivery(toolResultMessage("agy_1", "x".repeat(8 * 1024)))).toEqual({
			mcp: { content: [{ type: "text", text: "x".repeat(8 * 1024) }], isError: false },
			prompt: [],
		});
	});

	it("moves text over agy's MCP inline limit, measured in UTF-8 bytes, into a tool_result prompt block", () => {
		// 3,000 CJK chars = 9,000 UTF-8 bytes: under the limit in UTF-16 units, over it in bytes.
		const text = "表".repeat(3000);
		const image = img("c21hbGw=");
		const delivery = toolResultDelivery(
			toolResultMessage("agy_1", "", { content: [{ type: "text", text }, image], isError: true }),
		);

		expect(delivery.mcp).toEqual({
			content: [
				{
					type: "text",
					text: '[Full output delivered in the matching <tool_result id="agy_1" name="read" error="true"> prompt block]',
				},
			],
			isError: true,
		});
		expect(delivery.prompt).toEqual([
			{ type: "text", text: '<tool_result id="agy_1" name="read" error="true">' },
			{ type: "text", text },
			image,
			{ type: "text", text: "</tool_result>" },
		]);
	});

	it("keeps small text inline but moves images into the prompt block", () => {
		const image = img("c21hbGw=");
		const delivery = toolResultDelivery(
			toolResultMessage("agy_1", "", { content: [{ type: "text", text: "Read image" }, image] }),
		);

		expect(delivery.mcp.content).toEqual([
			{ type: "text", text: "Read image" },
			{ type: "text", text: '[Images delivered in the matching <tool_result id="agy_1" name="read"> prompt block]' },
		]);
		expect(delivery.prompt.slice(1)).toEqual([image, { type: "text", text: "</tool_result>" }]);
	});
});

describe("antigravity-cli replayPrompt", () => {
	it("resumes the running turn when a mid-turn transcript ends in a tool result", () => {
		const blocks = replayPrompt(turn().slice(0, 3));
		const last = blocks.at(-1);

		expect(blocks).toContainEqual({ type: "text", text: "check foo" });
		expect(blocks.at(-2)).toEqual({ type: "text", text: "</conversation-checkpoint>" });
		expect(last?.type === "text" && last.text).toContain("latest user request in the checkpoint");
	});

	it("sends trailing input after the checkpoint without a resume instruction", () => {
		const blocks = replayPrompt([...turn(), user("commit and push the changes")]);

		expect(blocks.at(-2)).toEqual({ type: "text", text: "</conversation-checkpoint>" });
		expect(blocks.at(-1)).toEqual({ type: "text", text: "commit and push the changes" });
	});

	it("classifies an oversized replay as a context overflow", async () => {
		const error = (() => {
			try {
				replayPrompt([user("x".repeat(150_001))]);
			} catch (error) {
				return error;
			}
			throw new Error("replayPrompt accepted a transcript above the replay limit");
		})();
		const finalized = await AIError.finalize(error, { api: "antigravity-acp", provider: "antigravity-cli" });

		expect(AIError.is(finalized.id, AIError.Flag.ContextOverflow)).toBe(true);
		expect(
			AIError.isContextOverflow({
				stopReason: finalized.stopReason,
				errorId: finalized.id,
				errorMessage: finalized.message,
			}),
		).toBe(true);
	});
});
