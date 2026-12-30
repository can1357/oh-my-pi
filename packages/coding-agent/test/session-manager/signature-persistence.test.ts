import { afterAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, ImageContent, ProviderPayload } from "@oh-my-pi/pi-ai";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { getBlobsDir, isRecord, TempDir } from "@oh-my-pi/pi-utils";
import { PRESERVE_KEY } from "@oh-my-pi/snapcompact";

function assistant(content: AssistantMessage["content"], overrides: Partial<AssistantMessage> = {}): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-opus",
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 2,
		...overrides,
	};
}

async function flushed(session: SessionManager): Promise<string> {
	await session.flush();
	const file = session.getSessionFile();
	if (!file) throw new Error("Expected persisted session file");
	return file;
}

async function reload(session: SessionManager): Promise<SessionManager> {
	const file = await flushed(session);
	await session.close();
	return SessionManager.open(file);
}

function message<R extends AgentMessage["role"]>(session: SessionManager, role: R): Extract<AgentMessage, { role: R }> {
	const entry = session.getEntries().find(item => item.type === "message" && item.message.role === role);
	if (entry?.type !== "message") throw new Error(`Expected ${role} message`);
	return entry.message as Extract<AgentMessage, { role: R }>;
}

const blobFile = (bytes: Buffer) => Bun.file(path.join(getBlobsDir(), new Bun.SHA256().update(bytes).digest("hex")));

describe("SessionManager signature persistence", () => {
	const tempDir = TempDir.createSync("pi-session-signature-persistence-");
	afterAll(() => tempDir.removeSync());
	const oversized = "W".repeat(600_000);
	const serverTool = (block: object) =>
		({ type: "anthropicServerTool", block }) as AssistantMessage["content"][number];

	it("externalizes provider image data URLs and restores preserved history payloads across reload", async () => {
		const session = SessionManager.create(tempDir.path(), tempDir.path());
		const imageUrl = `data:image/png;base64,${"a".repeat(600_000)}`;
		const providerPayload: ProviderPayload = {
			type: "openaiResponsesHistory",
			provider: "openai-codex",
			items: [
				{ type: "message", role: "user", content: [{ type: "input_image", detail: "auto", image_url: imageUrl }] },
			],
		};
		session.appendMessage({ role: "user", content: "look at this", providerPayload, timestamp: 1 });
		session.appendMessage(assistant([{ type: "text", text: "done" }], { provider: "openai-codex" }));
		await session.flush();

		expect(await blobFile(Buffer.from(imageUrl, "utf8")).text()).toBe(imageUrl);
		const reloaded = await reload(session);
		expect(message(reloaded, "user").providerPayload).toEqual(providerPayload);
	});

	it("reopens a session whose remote compaction persisted half a surrogate pair with replayable text", async () => {
		const session = SessionManager.create(tempDir.path(), tempDir.path());
		const keptId = session.appendMessage({ role: "user", content: "hello", timestamp: 1 });
		session.appendMessage(assistant([{ type: "text", text: "done" }], { provider: "openai-codex" }));
		const compactionItem = { type: "compaction", encrypted_content: "enc_v2" };
		const history = (text: string) => [
			{ role: "user", content: [{ type: "input_text", text }] },
			{ role: "user", content: [{ type: "input_text", text: "intact 😡" }] },
			compactionItem,
		];
		session.appendCompaction("summary", undefined, keptId, 1000, {
			preserveData: {
				openaiRemoteCompaction: {
					version: "v2",
					provider: "openai-codex",
					replacementHistory: history("head \ud83d…110 tokens truncated…tail"),
				},
			},
		});

		const reloaded = await reload(session);
		const summary = reloaded.buildSessionContext().messages.find(item => item.role === "compactionSummary");
		await reloaded.close();
		expect(summary?.providerPayload).toMatchObject({ items: history("head \ufffd…110 tokens truncated…tail") });
	});

	it("externalizes and restores tool result image blocks across reload", async () => {
		const session = SessionManager.create(tempDir.path(), tempDir.path());
		const image = (seed: string): ImageContent => ({
			type: "image",
			data: Buffer.from(seed.repeat(100)).toString("base64"),
			mimeType: "image/png",
		});
		const contentImage = image("read-image-payload");
		const detailImage = image("eval-detail-image-payload");
		session.appendMessage(
			assistant([{ type: "toolCall", id: "tool_image", name: "eval", arguments: {} }], { stopReason: "toolUse" }),
		);
		session.appendMessage({
			role: "toolResult",
			toolCallId: "tool_image",
			toolName: "eval",
			content: [{ type: "text", text: "displayed image" }, contentImage],
			details: { images: [detailImage] },
			isError: false,
			timestamp: 3,
		});

		const rawSession = await fs.readFile(await flushed(session), "utf8");
		for (const { data } of [contentImage, detailImage]) {
			expect(rawSession).not.toContain(data);
			expect(await blobFile(Buffer.from(data, "base64")).exists()).toBe(true);
		}
		const toolResult = message(await reload(session), "toolResult");
		expect(toolResult.content).toEqual([{ type: "text", text: "displayed image" }, contentImage]);
		expect(toolResult.details).toEqual({ images: [detailImage] });
	});

	// GitHub Copilot rejects replayed assistant-side native history on a warmed session; openai-codex
	// keeps it so encrypted reasoning stays recoverable for native-history replay / remote compaction.
	it.each([
		["strips Copilot", "openai-responses", "github-copilot", false],
		["keeps openai-codex", "openai-codex-responses", "openai-codex", true],
	] as const)(
		"%s replay payload, dropping the duplicated reasoning signature",
		async (_l, api, provider, keeps) => {
			const session = SessionManager.create(tempDir.path(), tempDir.path());
			// >MAX_PERSIST_CHARS: regresses persistence truncating providerPayload reasoning items.
			const encrypted = `ENCRYPTED_REASONING_${"E".repeat(600_000)}`;
			const reasoning = { type: "reasoning", id: "rs_1", encrypted_content: encrypted };
			const providerPayload: ProviderPayload = { type: "openaiResponsesHistory", provider, items: [reasoning] };
			const thinking = {
				type: "thinking",
				thinking: "reasoning",
				thinkingSignature: JSON.stringify(reasoning),
			} as const;
			session.appendMessage({ role: "user", content: "continue", timestamp: 1 });
			session.appendMessage(
				assistant([thinking, { type: "text", text: "done" }], { api, provider, providerPayload }),
			);
			const sessionFile = await flushed(session);
			const persisted = await fs.readFile(sessionFile, "utf8");
			const mtimeMs = (await fs.stat(sessionFile)).mtimeMs;
			// Stored twice in memory; persistence drops the signature copy.
			expect(persisted.split(encrypted).length - 1).toBe(1);

			const reloaded = await reload(session);
			const restored = message(reloaded, "assistant");
			expect(restored.content[0]).toEqual({ ...thinking, thinkingSignature: undefined });
			expect(restored.providerPayload).toEqual(keeps ? providerPayload : undefined);
			// Rehydration never rewrites the file.
			expect(await fs.readFile(sessionFile, "utf8")).toBe(persisted);
			expect((await fs.stat(sessionFile)).mtimeMs).toBe(mtimeMs);
			await reloaded.close();
		},
		15_000,
	);

	it("truncates oversized content in INVALID server-tool blocks instead of preserving them", async () => {
		// A block failing isAnthropicServerToolHistoryBlock must NOT take the atomic path.
		const session = SessionManager.create(tempDir.path(), tempDir.path());
		// Missing id: fails history-block validation.
		session.appendMessage(
			assistant([serverTool({ type: "server_tool_use", name: "web_search", input: { oversized } })]),
		);
		const raw = await fs.readFile(await flushed(session), "utf-8");
		expect(raw).not.toContain(oversized);
		expect(raw).toContain("[Session persistence truncated large content]");
		await session.close();
	});

	it("preserves oversized native compaction state byte-for-byte across reload", async () => {
		const session = SessionManager.create(tempDir.path(), tempDir.path());
		// Replaying modified opaque state breaks the byte-identical contract.
		const encrypted = `ENCRYPTED_COMPACTION_STATE_${"E".repeat(600_000)}`;
		const preserveData = {
			anthropicCompaction: { provider: "anthropic", content: "## Goal", encryptedContent: encrypted },
		};
		const keptId = session.appendMessage({ role: "user", content: "before", timestamp: 1 });
		// Brand-new sessions materialize their file on the first assistant message.
		session.appendMessage(assistant([{ type: "text", text: "ack" }]));
		session.appendCompaction("## Goal", "Remote compaction", keptId, 81, { preserveData });
		const onDisk = await fs.readFile(await flushed(session), "utf8");
		expect(onDisk.split(encrypted).length - 1).toBe(1);

		const reloaded = await reload(session);
		const entry = reloaded.getEntries().find(item => item.type === "compaction");
		expect(entry?.type === "compaction" && entry.preserveData).toEqual(preserveData);
		await reloaded.close();
	}, 15_000);

	it.each([
		{ type: "compaction", retry: false },
		{ type: "compaction_summary", retry: false },
		{ type: "compaction", retry: true },
		{ type: "compaction_summary", retry: true },
	])(
		"preserves oversized OpenAI $type across reload (JSON retry: $retry)",
		async ({ type, retry }) => {
			const session = SessionManager.create(tempDir.path(), tempDir.path());
			const details = { text: "D".repeat(600_000) };
			let getterReads = 0;
			if (retry) {
				Object.defineProperty(details, "data", {
					get() {
						getterReads++;
						throw new Error("Hidden data getter must not break persistence");
					},
				});
			}
			const encrypted = "C".repeat(600_000);
			const reasoning = { type: "reasoning", encrypted_content: "R".repeat(600_000) };
			const compactionItem = { type, encrypted_content: encrypted };
			const preserveData = {
				openaiRemoteCompaction: {
					provider: "openai",
					compactionItem,
					replacementHistory: [reasoning, compactionItem],
				},
			};
			const keptId = session.appendMessage({ role: "user", content: "before", timestamp: 1 });
			session.appendMessage(assistant([{ type: "text", text: "ack" }]));
			session.appendCompaction("summary ".repeat(75_000), "Remote compaction", keptId, 100, {
				preserveData,
				details,
			});
			const onDisk = await fs.readFile(await flushed(session), "utf8");
			expect(onDisk.split(encrypted).length - 1).toBe(2);

			const reloaded = await reload(session);
			try {
				const entry = reloaded.getEntries().find(item => item.type === "compaction");
				if (entry?.type !== "compaction") throw new Error("Expected compaction");
				expect(entry.preserveData).toEqual(preserveData);
				expect(entry.summary).toHaveLength(500_000);
				expect(entry.summary.endsWith("\n\n[Session persistence truncated large content]")).toBe(true);
				expect(entry.details).toEqual({
					text: expect.stringMatching(/^D+\n\n\[Session persistence truncated large content\]$/),
				});
				expect(retry ? getterReads > 0 : getterReads === 0).toBe(true);
			} finally {
				await reloaded.close();
			}
		},
		15_000,
	);

	it.each(["tool details", "snapcompact frames"] as const)(
		"caps ordinary encrypted-compaction lookalikes in %s and strips their transient events",
		async location => {
			const session = SessionManager.create(tempDir.path(), tempDir.path());
			session.appendMessage({ role: "user", content: "run the tool", timestamp: 1 });
			session.appendMessage(
				assistant([{ type: "toolCall", id: "call-probe", name: "probe", arguments: {} }], {
					stopReason: "toolUse",
				}),
			);
			const fakeMarker = {
				type: "compaction",
				encrypted_content: "x",
				text: "T".repeat(600_000),
				jsonlEvents: ["transient"],
			};
			session.appendMessage({
				role: "toolResult",
				toolCallId: "call-probe",
				toolName: "probe",
				content: [{ type: "text", text: "result" }],
				details:
					location === "tool details"
						? { nested: fakeMarker }
						: {
								preserveData: {
									[PRESERVE_KEY]: {
										frames: {
											type: "compaction",
											preserveData: { openaiRemoteCompaction: { compactionItem: fakeMarker } },
										},
									},
								},
							},
				isError: false,
				timestamp: 3,
			});

			const reloaded = await reload(session);
			try {
				const keys =
					location === "tool details"
						? ["nested"]
						: [
								"preserveData",
								PRESERVE_KEY,
								"frames",
								"preserveData",
								"openaiRemoteCompaction",
								"compactionItem",
							];
				let marker = message(reloaded, "toolResult").details;
				for (const key of keys) {
					if (!isRecord(marker)) throw new Error("Expected details object");
					marker = marker[key];
				}
				if (!isRecord(marker) || typeof marker.text !== "string") throw new Error("Expected compaction lookalike");
				expect(marker.text.length).toBe(500_000);
				expect(marker).toEqual({
					type: "compaction",
					encrypted_content: "x",
					text: expect.stringMatching(/^T+\n\n\[Session persistence truncated large content\]$/),
				});
			} finally {
				await reloaded.close();
			}
		},
		15_000,
	);

	it.each(["compaction", "compaction_summary"])(
		"caps %s lookalikes inside extension compaction details",
		async type => {
			const session = SessionManager.create(tempDir.path(), tempDir.path());
			const keptId = session.appendMessage({ role: "user", content: "before", timestamp: 1 });
			session.appendMessage(assistant([{ type: "text", text: "ack" }]));
			session.appendCompaction("summary", "Extension compaction", keptId, 100, {
				fromExtension: true,
				details: {
					preserveData: {
						openaiRemoteCompaction: {
							compactionItem: { type, encrypted_content: "X".repeat(600_000), jsonlEvents: ["transient"] },
						},
					},
				},
			});
			const reloaded = await reload(session);
			try {
				const entry = reloaded.getEntries().find(item => item.type === "compaction");
				if (entry?.type !== "compaction" || !isRecord(entry.details))
					throw new Error("Expected extension compaction");
				const preserveData = entry.details.preserveData;
				if (!isRecord(preserveData) || !isRecord(preserveData.openaiRemoteCompaction)) {
					throw new Error("Expected ordinary extension details");
				}
				const item = preserveData.openaiRemoteCompaction.compactionItem;
				if (!isRecord(item)) throw new Error("Expected ordinary compaction-shaped object");
				expect(item).toEqual({
					type,
					encrypted_content: expect.stringMatching(/^X+\n\n\[Session persistence truncated large content\]$/),
				});
				expect(String(item.encrypted_content)).toHaveLength(500_000);
			} finally {
				await reloaded.close();
			}
		},
		15_000,
	);

	it("walks ordinary fields beside encrypted items without mutating the live compaction state", async () => {
		const session = SessionManager.create(tempDir.path(), tempDir.path());
		const keptId = session.appendMessage({ role: "user", content: "before", timestamp: 1 });
		session.appendMessage(assistant([{ type: "text", text: "ack" }]));
		const compactionItem = { type: "compaction", encrypted_content: "ciphertext" };
		const alias = { type: "compaction_summary", encrypted_content: "alias-ciphertext" };
		const ordinaryItem = { type: "message", text: oversized, jsonlEvents: ["transient"] };
		const state = {
			compactionItem,
			replacementHistory: [alias, ordinaryItem],
			note: oversized,
			jsonlEvents: ["transient"],
		};
		session.appendCompaction("summary", "Remote compaction", keptId, 100, {
			preserveData: { openaiRemoteCompaction: state, note: oversized },
		});
		const reloaded = await reload(session);
		try {
			const entry = reloaded.getEntries().find(item => item.type === "compaction");
			if (entry?.type !== "compaction") throw new Error("Expected compaction");
			const capped = expect.stringMatching(/^W+\n\n\[Session persistence truncated large content\]$/);
			expect(entry.preserveData).toEqual({
				note: capped,
				openaiRemoteCompaction: {
					compactionItem,
					replacementHistory: [alias, { type: "message", text: capped }],
					note: capped,
				},
			});
			expect(state.note).toBe(oversized);
			expect(state.jsonlEvents).toEqual(["transient"]);
			expect(ordinaryItem).toEqual({ type: "message", text: oversized, jsonlEvents: ["transient"] });
		} finally {
			await reloaded.close();
		}
	}, 15_000);

	// Each replays verbatim: server-tool results as opaque state, Cursor records addressed by the
	// SHA-256 of their bytes, and Gemini thoughts with their signature.
	it.each<[string, AssistantMessage, "content" | "providerPayload"]>([
		[
			"Anthropic server-tool results",
			assistant([
				serverTool({ type: "server_tool_use", id: "srv_web", name: "web_search", input: { query: "date" } }),
				serverTool({
					type: "web_search_tool_result",
					tool_use_id: "srv_web",
					content: [{ type: "web_search_result", encrypted_content: oversized }],
				}),
				serverTool({
					type: "server_tool_use",
					id: "srv_tool",
					name: "tool_search_tool_bm25",
					input: { query: "r" },
				}),
				serverTool({
					type: "tool_search_tool_result",
					tool_use_id: "srv_tool",
					content: {
						type: "tool_search_tool_search_result",
						tool_references: [{ type: "tool_reference", tool_name: oversized }],
					},
				}),
			]),
			"content",
		],
		[
			"Cursor server records",
			assistant([{ type: "toolCall", id: "call-read", name: "read", arguments: { path: "/tmp/big.txt" } }], {
				api: "cursor-agent",
				provider: "cursor",
				stopReason: "toolUse",
				providerPayload: {
					type: "cursorHistory",
					wireRoute: '["kimi-k3","kimi-k3",false,false,[]]',
					digest: "digest",
					records: [JSON.stringify({ role: "tool", content: [{ type: "tool-result", result: oversized }] })],
				},
			}),
			"providerPayload",
		],
	])(
		"preserves oversized %s byte-for-byte across reload",
		async (_label, reply, field) => {
			const session = SessionManager.create(tempDir.path(), tempDir.path());
			session.appendMessage({ role: "user", content: "go", timestamp: 1 });
			session.appendMessage(reply);
			const reloaded = await reload(session);
			expect(message(reloaded, "assistant")[field]).toEqual(reply[field]);
			await reloaded.close();
		},
		15_000,
	);
});
