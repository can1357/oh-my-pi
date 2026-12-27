import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentTool, AgentToolContext, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SecretObfuscator, obfuscateToolResult } from "@oh-my-pi/pi-coding-agent/secrets";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { outputMeta, postProcessToolResult, wrapToolWithMetaNotice } from "@oh-my-pi/pi-coding-agent/tools/output-meta";
import type { OutputMeta } from "@oh-my-pi/pi-coding-agent/tools/output-meta-format";
import { Type } from "@sinclair/typebox";

const emptySchema = Type.Object({});

function textOf(result: AgentToolResult): string {
	return result.content.flatMap(block => (block.type === "text" ? [block.text] : [])).join("\n");
}

function truncatedMeta(artifactId = "0"): OutputMeta {
	return outputMeta()
		.truncation(
			{
				content: "line 500",
				truncated: true,
				truncatedBy: "lines",
				totalLines: 500,
				totalBytes: 2500,
				outputLines: 5,
				outputBytes: 25,
				lastLinePartial: false,
				firstLineExceedsLimit: false,
			},
			{ direction: "tail", artifactId, maxBytes: 1024 },
		)
		.get()!;
}

function makeTool(name: string, execute: AgentTool<typeof emptySchema>["execute"]): AgentTool<typeof emptySchema> {
	return wrapToolWithMetaNotice({
		name,
		label: name,
		description: name,
		parameters: emptySchema,
		execute,
	});
}

describe("wrapToolWithMetaNotice idempotency", () => {
	const tempDirs: string[] = [];

	afterEach(async () => {
		for (const dir of tempDirs.splice(0)) {
			await fs.rm(dir, { recursive: true, force: true });
		}
	});

	async function withSpillContext(
		run: (context: AgentToolContext, manager: SessionManager) => Promise<void>,
	): Promise<void> {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "output-meta-spill-"));
		tempDirs.push(dir);
		const manager = SessionManager.inMemory(dir);
		try {
			const context: AgentToolContext = {
				sessionManager: manager,
				settings: Settings.isolated({
					"tools.artifactSpillThreshold": 1,
					"tools.artifactTailBytes": 1,
					"tools.artifactHeadBytes": 0,
					"tools.artifactTailLines": 5,
				}),
				modelRegistry: new ModelRegistry(await AuthStorage.create(":memory:"), path.join(dir, "models.yml")),
				model: undefined,
				isIdle: () => true,
				hasQueuedMessages: () => false,
				abort: () => {},
			};
			await run(context, manager);
		} finally {
			await manager.close();
			await fs.rm(path.join(os.tmpdir(), "omp-local", manager.getSessionId()), { recursive: true, force: true });
		}
	}

	it("does not duplicate notices when a wrapper shallow-clones details.meta and appends a trailing block", async () => {
		const inner = makeTool("native_bash", async () => ({
			content: [{ type: "text", text: "tail output" }],
			details: { exitCode: 0, meta: truncatedMeta("4") },
		}));
		const outer = makeTool("bash", async (id, params, signal, onUpdate, ctx) => {
			const native = await inner.execute(id, params, signal, onUpdate, ctx);
			const details = native.details as { meta?: OutputMeta };
			return {
				...native,
				content: [...native.content, { type: "text", text: "wrapper footer" }],
				details: { ...details, meta: { ...details.meta } },
			};
		});

		const result = await outer.execute("call-1", {});
		expect(textOf(result).match(/\[Showing lines [^\]]+\]/g) ?? []).toHaveLength(1);
		expect((result.details as { meta?: OutputMeta } | undefined)?.meta?.truncation?.artifactId).toBe("4");
	});

	it("replaces a delegated notice when the wrapper extends its metadata in place", async () => {
		const meta = outputMeta().matchLimit(5, 10).get()!;
		const inner = makeTool("native_grep", async () => ({
			content: [{ type: "text", text: "matches" }],
			details: { meta },
		}));
		const outer = makeTool("grep", async (id, params, signal, onUpdate, ctx) => {
			const native = await inner.execute(id, params, signal, onUpdate, ctx);
			meta.limits = { ...meta.limits, headLimit: { reached: 2, suggestion: 4 } };
			return native;
		});

		const result = await outer.execute("call-1", {});
		expect(textOf(result)).toBe(
			"matches\n\n[5 matches limit reached. Use limit=10 for more. 2 results limit reached. Use limit=4 for more]",
		);
	});

	it("removes an obsolete limit from rebuilt text without dropping the wrapper footer", async () => {
		const meta = outputMeta().matchLimit(5, 10).get()!;
		const inner = makeTool("native_grep", async () => ({
			content: [{ type: "text", text: "matches" }],
			details: { meta },
		}));
		const native = await inner.execute("call-1", {});
		delete meta.limits;
		const result = await postProcessToolResult(
			{
				...native,
				content: [{ type: "text", text: `${textOf(native)}\nfooter` }],
			},
			"grep",
		);
		expect(textOf(result)).toBe("matches\nfooter");
	});

	it("appends a notice when an outer wrapper replaces delegated content but retains the original metadata", async () => {
		const inner = makeTool("native_bash", async () => ({
			content: [{ type: "text", text: "tail output" }],
			details: { exitCode: 0, meta: truncatedMeta("4") },
		}));
		const outer = makeTool("bash", async (id, params, signal, onUpdate, ctx) => {
			const native = await inner.execute(id, params, signal, onUpdate, ctx);
			return {
				content: [{ type: "text", text: "replacement summary" }],
				details: native.details,
			};
		});

		const result = await outer.execute("call-1", {});
		const text = textOf(result);
		expect(text).toContain("replacement summary");
		expect(text.match(/\[Showing lines [^\]]+\]/g) ?? []).toHaveLength(1);
		expect((result.details as { meta?: OutputMeta } | undefined)?.meta?.truncation?.artifactId).toBe("4");
	});

	it("appends a notice when an outer wrapper edits the delegated text block in place", async () => {
		const inner = makeTool("native_grep", async () => ({
			content: [{ type: "text", text: "original matches" }],
			details: { meta: outputMeta().matchLimit(5, 10).get() },
		}));
		const outer = makeTool("grep", async (id, params, signal, onUpdate, ctx) => {
			const native = await inner.execute(id, params, signal, onUpdate, ctx);
			const first = native.content[0];
			if (first?.type === "text") first.text = "replacement summary";
			return native;
		});

		const result = await outer.execute("call-1", {});
		const text = textOf(result);
		expect(text).toContain("replacement summary");
		expect(text.match(/\[5 matches limit reached\. Use limit=10 for more\]/g) ?? []).toHaveLength(1);
	});

	it("does not re-spill or duplicate notices when a delegated body is just under the spill threshold", async () => {
		await withSpillContext(async context => {
			// 1010 bytes is under the 1024-byte threshold, while body + matchLimit notice exceeds it.
			const body = "a".repeat(1010);
			const inner = makeTool("native_grep", async () => ({
				content: [{ type: "text", text: body }],
				details: { meta: outputMeta().matchLimit(5, 10).get() },
			}));
			const outer = makeTool("grep", async (id, params, signal, onUpdate, ctx) =>
				inner.execute(id, params, signal, onUpdate, ctx),
			);

			const result = await outer.execute("call-1", {}, undefined, undefined, context);
			const text = textOf(result);
			expect(text.match(/5 matches limit reached\. Use limit=10 for more/g) ?? []).toHaveLength(1);
			const meta = (result.details as { meta?: OutputMeta } | undefined)?.meta;
			expect(meta?.truncation).toBeUndefined();
		});
	});

	it.each(["before", "after"] as const)(
		"excludes an embedded inner notice from the saved artifact and preserves unrelated notice-like text (%s)",
		async position => {
			await withSpillContext(async (context, manager) => {
				const unrelatedNoticeLine = "[5 matches limit reached. Use limit=10 for more]";
				const unrelatedBlock = { type: "text" as const, text: `fixture ${unrelatedNoticeLine}` };
				const inner = makeTool("native_grep", async () => ({
					content: [{ type: "text", text: "match body" }],
					details: { meta: outputMeta().matchLimit(5, 10).get() },
				}));
				const outer = makeTool("grep", async (id, params, signal, onUpdate, ctx) => {
					const native = await inner.execute(id, params, signal, onUpdate, ctx);
					const first = native.content[0];
					const extra = Array.from({ length: 200 }, (_, i) => `summary line ${i + 1}`).join("\n");
					if (first?.type === "text") first.text += `\n${extra}`;
					return {
						...native,
						content:
							position === "before" ? [unrelatedBlock, ...native.content] : [...native.content, unrelatedBlock],
					};
				});

				const result = await outer.execute("call-1", {}, undefined, undefined, context);
				const text = textOf(result);
				// When the unrelated block is appended after the delegated body, it sits in the tail alongside the final notice.
				expect(text.match(/5 matches limit reached\. Use limit=10 for more/g) ?? []).toHaveLength(
					position === "before" ? 1 : 2,
				);

				const artifactId = (result.details as { meta?: OutputMeta } | undefined)?.meta?.truncation?.artifactId;
				expect(artifactId).toBeDefined();
				const artifactPath = path.join(os.tmpdir(), "omp-local", manager.getSessionId(), `${artifactId}.log`);
				const artifactText = await Bun.file(artifactPath).text();
				expect(artifactText).toContain("match body");
				expect(artifactText).toContain("summary line 200");
				// Legitimate notice-like text in the unrelated block survives, while the generated inner notice was stripped.
				expect(artifactText.match(/5 matches limit reached\. Use limit=10 for more/g) ?? []).toHaveLength(1);
				expect(artifactText).toContain(`fixture ${unrelatedNoticeLine}`);
			});
		},
	);

	it("does not duplicate notices when secret redaction clones a delegated result", async () => {
		const secret = "DELEGATED_SUPER_SECRET_TOKEN";
		const obfuscator = new SecretObfuscator([{ type: "plain", content: secret }]);
		const context = {
			toolSecrets: {
				prepareArguments: (args: unknown) => args,
				sanitizeArguments: (args: unknown) => args,
				transformResult: (result: AgentToolResult) => obfuscateToolResult(obfuscator, result),
				deliverUpdate: (update: AgentToolResult, _toolName: string, deliver: (u: AgentToolResult) => void) =>
					deliver(update),
				sanitizeText: (text: string) => obfuscator.obfuscate(text),
			},
		} as unknown as AgentToolContext;

		const inner = makeTool("native_bash", async () => ({
			content: [{ type: "text", text: `output with ${secret}` }],
			details: { meta: truncatedMeta("7"), note: `meta ${secret}` },
		}));
		const outer = makeTool("bash", async (id, params, signal, onUpdate, ctx) => {
			const native = await inner.execute(id, params, signal, onUpdate, ctx);
			return {
				...native,
				content: [...native.content, { type: "text", text: `extra ${secret}` }],
			};
		});

		const result = await outer.execute("call-1", {}, undefined, undefined, context);
		const text = textOf(result);
		expect(text).not.toContain(secret);
		expect(text.match(/\[Showing lines [^\]]+\]/g) ?? []).toHaveLength(1);
		expect((result.details as { meta?: OutputMeta } | undefined)?.meta?.truncation?.artifactId).toBe("7");
	});

	it("keeps postProcessToolResult idempotent on an already-noticed result", async () => {
		const inner = makeTool("native_tool", async () => ({
			content: [{ type: "text", text: "body" }],
			details: { meta: truncatedMeta("9") },
		}));
		const first = await inner.execute("call-1", {});
		const second = await postProcessToolResult(first, "native_tool");

		expect(textOf(second).match(/\[Showing lines [^\]]+\]/g) ?? []).toHaveLength(1);
		expect((second.details as { meta?: OutputMeta } | undefined)?.meta?.truncation?.artifactId).toBe("9");
	});

	it("still appends notices for ordinary execution even when raw text contains notice-like lines", async () => {
		const rawNoticeLine = "[5 matches limit reached. Use limit=10 for more]";
		const tool = makeTool("grep", async () => ({
			content: [{ type: "text", text: `fixture line\n\n${rawNoticeLine}` }],
			details: { meta: outputMeta().matchLimit(5, 10).get() },
		}));

		const result = await tool.execute("call-1", {});
		const matches = textOf(result).match(/\[5 matches limit reached\. Use limit=10 for more\]/g) ?? [];
		expect(matches).toHaveLength(2);
	});

	it("spills and appends a fresh truncation notice when an outer wrapper expands a small delegated result", async () => {
		await withSpillContext(async context => {
			const inner = makeTool("native_grep", async () => ({
				content: [{ type: "text", text: "small result" }],
				details: { meta: outputMeta().sourcePath("sample.txt").get() },
			}));
			const outer = makeTool("grep", async (id, params, signal, onUpdate, ctx) => {
				const native = await inner.execute(id, params, signal, onUpdate, ctx);
				const expanded = Array.from({ length: 400 }, (_, i) => `expanded line ${i + 1}`).join("\n");
				return {
					...native,
					content: [{ type: "text", text: expanded }],
				};
			});

			const result = await outer.execute("call-1", {}, undefined, undefined, context);
			const text = textOf(result);
			expect(text.match(/\[Showing lines [^\]]+\]/g) ?? []).toHaveLength(1);
			const meta = (result.details as { meta?: OutputMeta } | undefined)?.meta;
			expect(meta?.truncation?.artifactId).toBeDefined();
			expect(meta?.source).toEqual({ type: "path", value: "sample.txt" });
		});
	});
});
