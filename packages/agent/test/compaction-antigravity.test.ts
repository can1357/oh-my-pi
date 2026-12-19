import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
	compact,
	generateHandoffFromContext,
	generateSummary,
	renderHandoffPrompt,
} from "@oh-my-pi/pi-agent-core/compaction";
import type { Context, Model } from "@oh-my-pi/pi-ai";
import { finalize } from "@oh-my-pi/pi-ai/error";
import {
	conversationStorePath,
	deleteConversation,
	forkConversation,
	readConversationCheckpoint,
} from "@oh-my-pi/pi-ai/providers/antigravity-cli/conversation-store";
import { AgyHost } from "@oh-my-pi/pi-ai/providers/antigravity-cli/host";
import {
	planTurn,
	replayPrompt,
	summaryReplayByteBudget,
	transcriptDigest,
} from "@oh-my-pi/pi-ai/providers/antigravity-cli/reconcile";
import { StepWriter } from "@oh-my-pi/pi-ai/providers/antigravity-cli/step-writer";
import { markSideRequestStart } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { setRuntimeProviderRule } from "@oh-my-pi/pi-catalog/compat/cascade";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { prompt, TempDir } from "@oh-my-pi/pi-utils";
import compactionWindowUpdatePrompt from "../src/compaction/prompts/compaction-window-update.md" with { type: "text" };
import { makePreparation, textReply, userMessage } from "./helpers/tagent2";

const model = getBundledModel("antigravity-cli", "claude-opus-5-5");
const byteBudget = summaryReplayByteBudget(model)!;

function replay(context: Context, reader: Model = model): string {
	const blocks = replayPrompt(context.messages, reader);
	const text = blocks.map(block => (block.type === "text" ? block.text : "")).join("");
	expect(text.isWellFormed()).toBe(true);
	expect(text).not.toContain("\uFFFD");
	return text;
}

async function savedHandoff(dir: string): Promise<Context> {
	const reply = textReply("saved progress");
	const context: Context = {
		messages: [{ role: "user", content: " work".repeat(32_000), timestamp: 1 }, reply],
	};
	const conversationId = crypto.randomUUID();
	const digest = transcriptDigest(context.messages);
	const file = conversationStorePath(dir, conversationId);
	await fs.mkdir(path.dirname(file), { recursive: true });
	{
		using db = new Database(file);
		db.run("PRAGMA synchronous = OFF");
		db.run("CREATE TABLE trajectory_meta (cascade_id TEXT, trajectory_id TEXT)");
		db.run("INSERT INTO trajectory_meta VALUES (?, ?)", [conversationId, crypto.randomUUID()]);
		for (const table of ["steps", "parent_references", "gen_metadata", "executor_metadata"]) {
			db.run(`CREATE TABLE ${table} (idx INTEGER PRIMARY KEY)`);
			db.run(`INSERT INTO ${table} VALUES (0)`);
		}
	}
	reply.providerPayload = {
		type: "antigravityCli",
		conversationId,
		digest,
		checkpoint: readConversationCheckpoint(dir, conversationId, digest),
	};
	context.messages.push({ role: "user", content: renderHandoffPrompt("keep paths"), timestamp: 2 });
	return context;
}

describe("Antigravity CLI compaction replay", () => {
	test("uses the resolved budget even on a different transport", async () => {
		const provider = "summary-replay-test";
		const reader = { ...getBundledModel("anthropic", "claude-sonnet-4-6"), provider };
		const budget = 4096;
		setRuntimeProviderRule(provider, { "replay-byte-limit": budget });
		try {
			const prompts: string[] = [];
			await generateSummary(
				[userMessage("first:" + "a".repeat(2500)), userMessage("second:" + "b".repeat(2500))],
				reader,
				16_384,
				"key",
				undefined,
				undefined,
				undefined,
				{
					promptOverride: "Summarize the work",
					completeImpl: async (_, context) => {
						prompts.push(replay(context, reader));
						return textReply("decisions");
					},
				},
			);
			expect(prompts[0]).toContain("first:");
			expect(prompts[1]).toContain("second:");
			expect(prompts[1]).toContain("decisions");
			expect(prompts[1]).toMatch(/merge .*<previous-summary>/i);
			for (const prompt of prompts) expect(Buffer.byteLength(prompt)).toBeLessThanOrEqual(budget);
			const handoff = await generateHandoffFromContext(
				{
					messages: [
						{ role: "user", content: "start:" + "a".repeat(budget), timestamp: 1 },
						{ role: "user", content: "keep paths", timestamp: 2 },
					],
				},
				reader,
				{
					streamOptions: { apiKey: "key" },
					completeImpl: async (_, request) => {
						const input = replay(request, reader);
						expect(Buffer.byteLength(input)).toBe(summaryReplayByteBudget(reader)!);
						expect(input).toContain("start:");
						expect(input).toContain("keep paths");
						return textReply("bounded handoff");
					},
				},
			);
			expect(handoff).toBe("bounded handoff");
		} finally {
			setRuntimeProviderRule(provider, undefined);
		}
	});

	test("folds the entire history with the actual previous answer and focus in every replay", async () => {
		const segments = Array.from({ length: 30 }, (_, i) => `segment-${i}:${" work".repeat(4_900)}:end-${i}`);
		const focus = "focus".repeat(1_600);
		const extra = "資料".repeat(1_000);
		const seen: string[] = [];
		let carry = "initial notes";
		let calls = 0;
		const result = await generateSummary(
			segments.map((text, i) => userMessage(text, i)),
			model,
			16_384,
			"key",
			undefined,
			focus,
			carry,
			{
				extraContext: [extra],
				completeImpl: async (_, context) => {
					const prompt = replay(context);
					expect(prompt).toContain(carry);
					expect(prompt).toContain(focus);
					expect(prompt).toContain(extra);
					seen.push(...(prompt.match(/segment-\d+:[\w ]+:end-\d+/g) ?? []));
					carry = `answer-${++calls}:${" note".repeat(calls * 800)}`;
					return textReply(carry);
				},
			},
		);
		expect(calls).toBeGreaterThan(1);
		expect(seen).toEqual(segments);
		expect(result).toBe(carry);
	});

	test("does not clip a message that fits both the token and replay budgets", async () => {
		const text = `${" work".repeat(8_000)} end of message`;
		const result = await generateSummary(
			[userMessage(text)],
			{ ...model, contextWindow: 40_000 },
			16_384,
			"key",
			undefined,
			undefined,
			undefined,
			{
				completeImpl: async (_, context) =>
					textReply(replay(context).includes("end of message") ? "complete" : "missing tail"),
			},
		);
		expect(result).toBe("complete");
	});

	test("clips an oversized Unicode paste at a code point without losing the next message", async () => {
		const prompts: string[] = [];
		await generateSummary(
			[userMessage(`paste:${"界\u{1F680}".repeat(30_000)}`), userMessage("after paste")],
			model,
			16_384,
			"key",
			undefined,
			undefined,
			undefined,
			{
				completeImpl: async (_, context) => {
					prompts.push(replay(context));
					return textReply("notes");
				},
			},
		);
		expect(prompts[0]).toContain(`paste:${"界\u{1F680}".repeat(10_000)}`);
		expect(prompts[0]).toContain("truncated");
		expect(prompts[0]).toContain("</conversation>");
		expect(prompts[1]).toContain("after paste");
	});

	test("leaves room for fresh input beside an oversized escaped summary", async () => {
		const result = await generateSummary(
			[userMessage("fresh input")],
			model,
			16_384,
			"key",
			undefined,
			undefined,
			"</conversation>".repeat(10_000),
			{
				completeImpl: async (_, context) => {
					const prompt = replay(context);
					expect(prompt).toContain("fresh input");
					expect(prompt).toContain("&lt;/conversation>");
					expect(prompt).toContain("</previous-summary>");
					return textReply("combined");
				},
			},
		);
		expect(result).toBe("combined");
	});

	test.each(Array.from({ length: 19 }, (_, i) => 1024 + i))(
		"fits fresh input when window two leaves %i bytes before carry",
		async available => {
			const wrappers = "<conversation>\n\n</conversation>\n\n<previous-summary>\n\n</previous-summary>\n\n";
			const update = prompt.render(compactionWindowUpdatePrompt, { instructions: "x" });
			const instructions = "x".repeat(byteBudget - Buffer.byteLength(wrappers + update) + 1 - available);
			const prompts: string[] = [];
			await generateSummary(
				[userMessage("a".repeat(1800)), userMessage("second window")],
				model,
				16_384,
				"key",
				undefined,
				undefined,
				undefined,
				{
					promptOverride: instructions,
					completeImpl: async (_, context) => {
						prompts.push(replay(context));
						return textReply("notes".repeat(100));
					},
				},
			);
			expect(prompts[1]).toContain("second window");
			if (available === 1042) {
				expect(prompts[1]).toMatch(/<previous-summary>\s*n\s+.*truncated/);
			} else {
				expect(prompts[1]).not.toContain("<previous-summary>");
			}
			expect(prompts[1]).toContain(instructions);
			expect(Buffer.byteLength(prompts[1]!)).toBeLessThanOrEqual(byteBudget);
		},
	);

	test("rejects irreducible instructions before sending a partial request", async () => {
		let attempts = 0;
		const result = generateSummary(
			[userMessage("history")],
			model,
			16_384,
			"key",
			undefined,
			"界".repeat(51_000),
			undefined,
			{
				completeImpl: async (_, context) => {
					attempts++;
					return textReply(replay(context));
				},
			},
		);
		await expect(result).rejects.toThrow(/instructions/);
		expect(attempts).toBe(0);
	});

	test("bounds both the split turn and its optional display summary", async () => {
		const preparation = makePreparation({
			isSplitTurn: true,
			messagesToSummarize: [],
			turnPrefixMessages: [userMessage(`first:${"字".repeat(30_000)}`), userMessage(`last:${"字".repeat(30_000)}`)],
			recentMessages: [userMessage(`recent:${"字".repeat(60_000)}`)],
		});
		const result = await compact(preparation, model, "key", undefined, undefined, {
			completeImpl: async (_, context, options) => {
				const prompt = replay(context);
				if (options.disableReasoning) {
					expect(prompt).toContain("recent:");
					expect(prompt).toContain("whole prefix");
					return textReply("display notes");
				}
				if (prompt.includes("first:")) {
					expect(prompt).not.toContain("<previous-summary>");
					return textReply("start of turn");
				}
				expect(prompt).toContain("start of turn");
				expect(prompt).toContain("last:");
				expect(prompt).toMatch(/merge .*<previous-summary>/i);
				expect(prompt).toMatch(/preserve .*original request/i);
				return textReply("whole prefix");
			},
		});
		expect(result.summary).toContain("whole prefix");
		expect(result.shortSummary).toContain("display notes");
	});

	test("does not accept partial output from a cancelled split prefix", async () => {
		const preparation = makePreparation({
			isSplitTurn: true,
			messagesToSummarize: [],
			turnPrefixMessages: [userMessage("first"), userMessage("second")],
		});
		await expect(
			compact(preparation, model, "key", undefined, undefined, {
				completeImpl: async (_, _context, options) =>
					options.disableReasoning ? textReply("display") : textReply("partial", "aborted"),
			}),
		).rejects.toThrow(/aborted/i);
	});

	test("keeps a restorable handoff intact when only the full transcript exceeds the limit", async () => {
		await using dir = await TempDir.create();
		const context = await savedHandoff(dir.path());
		const result = await generateHandoffFromContext(context, model, {
			streamOptions: { apiKey: "key" },
			completeImpl: async (_, request) => {
				const plan = planTurn(request.messages, undefined);
				if (plan.kind !== "restore") throw new Error("Lost handoff checkpoint");
				const { conversationId, checkpoint, digest } = plan;
				forkConversation(dir.path(), conversationId, dir.path(), { checkpoint, digest });
				expect(replay({ messages: plan.replay })).toContain("keep paths");
				return textReply("## Goal\nUse checkpoint");
			},
		});
		expect(result).toContain("Use checkpoint");
	});

	test("folds an oversized checkpoint suffix before dispatch", async () => {
		await using dir = await TempDir.create();
		const context = await savedHandoff(dir.path());
		context.messages.splice(-1, 0, { role: "user", content: "suffix:" + "界".repeat(50_000), timestamp: 2 });
		const sent: string[] = [];
		await generateHandoffFromContext(context, model, {
			streamOptions: { apiKey: "key" },
			completeImpl: async (_, request) => {
				sent.push(replay(request));
				return textReply("folded progress");
			},
		});
		expect(sent.at(-1)).toContain("suffix:");
		expect(sent.at(-1)).toContain("keep paths");
		expect(sent.at(-1)).toContain("folded progress");
	});

	test.each([413, undefined])(
		"preserves an upstream failure that echoes the local replay diagnostic (status %s)",
		async status => {
			await using saved = await TempDir.create();
			const context = await savedHandoff(saved.path());
			let attempts = 0;
			const result = generateHandoffFromContext(context, model, {
				streamOptions: { apiKey: "key" },
				completeImpl: async (_, request) => {
					attempts++;
					try {
						replayPrompt(request.messages, model);
					} catch (error) {
						const failure = await finalize(error);
						return {
							...textReply("", "error"),
							api: model.api,
							errorId: failure.id,
							errorMessage: failure.message,
							errorStatus: status,
						};
					}
					return textReply("unexpected retry");
				},
			});
			if (status === undefined) await expect(result).rejects.toThrow(/replay/);
			else await expect(result).rejects.toMatchObject({ status });
			expect(attempts).toBe(1);
		},
	);

	test("does not retry a checkpoint failure without a replay-size rejection", async () => {
		await using saved = await TempDir.create();
		await using moved = await TempDir.create();
		let attempts = 0;
		const result = generateHandoffFromContext(await savedHandoff(saved.path()), model, {
			streamOptions: { apiKey: "key" },
			completeImpl: async (_, request) => {
				attempts++;
				const plan = planTurn(request.messages, undefined);
				if (plan.kind === "restore") {
					const { conversationId, checkpoint, digest } = plan;
					forkConversation(moved.path(), conversationId, moved.path(), { checkpoint, digest });
				}
				return textReply("unexpected retry");
			},
		});
		await expect(result).rejects.toThrow(/checkpoint/);
		expect(attempts).toBe(1);
	});

	test.each(["throw", "response"])("folds a handoff after a missing store forces full replay (%s)", async mode => {
		await using saved = await TempDir.create();
		const geminiDir = path.join(saved.path(), "account");
		const context = await savedHandoff(geminiDir);
		const plan = planTurn(context.messages, undefined);
		if (plan.kind !== "restore") throw new Error("Lost handoff checkpoint");
		await deleteConversation(geminiDir, plan.conversationId);

		const sent: string[] = [];
		const host = new AgyHost({
			startTransport: async ({ onUpdate, signal }) => {
				const exit = Promise.withResolvers<number>();
				return {
					exited: exit.promise,
					close: () => exit.resolve(0),
					connection: {
						signal,
						initialize: async ({ protocolVersion }) => ({ protocolVersion }),
						newSession: async () => ({ sessionId: crypto.randomUUID() }),
						loadSession: async () => ({}),
						closeSession: async () => ({}),
						setSessionConfigOption: async () => ({ configOptions: [] }),
						cancel: async () => {},
						prompt: async ({ prompt, sessionId }) => {
							const input = prompt.map(block => (block.type === "text" ? block.text : "")).join("");
							sent.push(input);
							const text = input.includes("saved progress") ? "resume work" : "early progress";
							onUpdate({
								sessionId,
								update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
							});
							return { stopReason: "end_turn" };
						},
					},
				};
			},
		});
		let attempts = 0;
		try {
			const result = await generateHandoffFromContext(context, model, {
				streamOptions: { apiKey: "key" },
				completeImpl: async (_, request) => {
					attempts++;
					const writer = new StepWriter(model, new AssistantMessageEventStream());
					try {
						await host.step(model, request, { geminiDir }, writer);
					} catch (error) {
						if (mode === "throw") throw error;
						writer.fail(await finalize(error, { api: model.api, provider: model.provider, model: model.id }));
					}
					return writer.output;
				},
			});
			expect(attempts).toBe(3);
			expect(sent).toHaveLength(2);
			for (const input of sent) {
				expect(input).toContain("keep paths");
				expect(Buffer.byteLength(input)).toBeLessThanOrEqual(byteBudget);
			}
			expect(sent[1]).toContain("early progress");
			expect(result).toBe("resume work");
		} finally {
			await host.dispose();
		}
	});

	test("keeps each window's images and the trailing screenshot without charging image data as text", async () => {
		const early = { type: "image", mimeType: "image/png", data: "YQ==" } as const;
		const late = { ...early, data: "Yg==" };
		const screenshot = { ...early, data: "YWJj".repeat(40_000) };
		const context: Context = {
			messages: [
				{ role: "user", content: [{ type: "text", text: "early:" + "字".repeat(50_000) }, early], timestamp: 1 },
				{ role: "user", content: [{ type: "text", text: "late:" }, late], timestamp: 2 },
				{
					role: "user",
					content: [{ type: "text", text: renderHandoffPrompt("inspect image") }, screenshot],
					timestamp: 3,
				},
			],
		};
		const images: string[][] = [];
		await generateHandoffFromContext(context, model, {
			streamOptions: { apiKey: "key" },
			completeImpl: async (_, request) => {
				const prompt = replay(request);
				expect(prompt).toContain("inspect image");
				expect(Buffer.byteLength(prompt)).toBeLessThanOrEqual(byteBudget);
				images.push(
					replayPrompt(request.messages, model).flatMap(block => (block.type === "image" ? [block.data] : [])),
				);
				return textReply("notes");
			},
		});
		expect(images).toEqual([
			[early.data, screenshot.data],
			[late.data, screenshot.data],
		]);
	});

	test.each(["user", "developer"] as const)(
		"keeps a %s context note after the marked instructions in every handoff window",
		async role => {
			const handoff = { role: "user" as const, content: renderHandoffPrompt("keep file paths"), timestamp: 2 };
			markSideRequestStart(handoff);
			const note = {
				role,
				content: [
					{ type: "text" as const, text: "Current directory: /資料" },
					{ type: "text" as const, text: "Status: ready" },
				],
				timestamp: 3,
			};
			const context: Context = {
				messages: [
					{ role: "user", content: "early:" + "a".repeat(byteBudget), timestamp: 1 },
					textReply("late progress"),
					handoff,
					note,
				],
			};
			const windows: string[] = [];
			await generateHandoffFromContext(context, model, {
				streamOptions: { apiKey: "key" },
				completeImpl: async (_, request) => {
					const input = replay(request);
					expect(request.messages.at(-1)).toMatchObject({ role, content: note.content });
					expect(input.slice(input.lastIndexOf("</conversation>"))).toContain("keep file paths");
					windows.push(input);
					return textReply("earlier decisions");
				},
			});
			expect(windows[0]).toContain("early:");
			expect(windows[1]).toContain("late progress");
			expect(windows[1]).toContain("earlier decisions");
		},
	);

	test("rejects notes that leave no room for the handoff before dispatch", async () => {
		const handoff = { role: "user" as const, content: renderHandoffPrompt("keep file paths"), timestamp: 2 };
		markSideRequestStart(handoff);
		let attempts = 0;
		const result = generateHandoffFromContext(
			{
				messages: [
					{ role: "user", content: "history", timestamp: 1 },
					handoff,
					{ role: "developer", content: "x".repeat(byteBudget), timestamp: 3 },
				],
			},
			model,
			{
				streamOptions: { apiKey: "key" },
				completeImpl: async () => {
					attempts++;
					return textReply("unreachable");
				},
			},
		);
		await expect(result).rejects.toThrow(/instructions/);
		expect(attempts).toBe(0);
	});

	test("folds an oversized handoff without dropping its trailing request", async () => {
		const context: Context = {
			messages: [
				{ role: "user", content: `early:${" work".repeat(18_000)}`, timestamp: 1 },
				textReply(`late:${" work".repeat(18_000)}`),
				{ role: "user", content: renderHandoffPrompt("keep paths"), timestamp: 2 },
			],
		};
		const result = await generateHandoffFromContext(context, model, {
			streamOptions: { apiKey: "key" },
			completeImpl: async (_, request) => {
				const prompt = replay(request);
				if (prompt.includes("early:")) {
					expect(prompt).not.toContain("<previous-summary>");
					return textReply("earlier progress");
				}
				expect(prompt).toContain("earlier progress");
				expect(prompt).toContain("late:");
				expect(prompt).toMatch(/merge .*<previous-summary>/i);
				expect(prompt).toMatch(/preserve .*original request/i);
				expect(prompt).toContain("keep paths");
				return textReply("## Goal\nResume work");
			},
		});
		expect(result).toContain("Resume work");
	});
});
