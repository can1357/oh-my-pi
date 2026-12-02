/**
 * Read-group accretion across assistant completions: reasoning models emit one `read` per completion
 * (`[thinking?, toolCall]`), and an uninterrupted run of those still collapses into one read group.
 * Only a completion rendering visible content (non-empty text/thinking) breaks the run.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import type { AssistantMessage, ImageContent, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { resetSettingsForTest, Settings, settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import {
	cfgDisplayShowTokenUsage,
	cfgTerminalShowImages,
	cfgTuiMaxInlineImageRows,
} from "@oh-my-pi/pi-coding-agent/modes/settings";
import type { AssistantView, PendingTool } from "@oh-my-pi/pi-coding-agent/modes/types";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import { isSettled } from "@oh-my-pi/pi-tui";
import { staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { describeTree } from "@oh-my-pi/pi-tui/testing/corpus";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { TSP_KINDS } from "@oh-my-pi/pi-wire";
import { initTheme } from "../../../src/ui/theme/service";
import { followInlineImageLimits } from "../../../src/ui/transcript/messages/image";
import { createInteractiveModeContext } from "../../helpers/interactive-mode-context";
import { nativeShell } from "../../helpers/native-shell";
import { assistantMessage, feed, zeroUsage } from "../../helpers/tcodingagen17";
import { blockText } from "../../helpers/transcript-text";

beforeAll(() => initTheme());
beforeEach(async () => {
	resetSettingsForTest();
	await Settings.init({ inMemory: true });
});
afterEach(() => {
	resetSettingsForTest();
	vi.restoreAllMocks();
});

type Block = AssistantMessage["content"][number];

const toolCall = (name: string, id: string, args: Record<string, unknown>): Block => ({
	type: "toolCall",
	id,
	name,
	arguments: args,
});
const read = (path: string) => toolCall("read", `read-${path}`, { path });
const thinking = (text: string): Block => ({ type: "thinking", thinking: text });
const codex = (content: Block[]) =>
	assistantMessage(content, {
		api: "openai-codex-responses",
		provider: "openai-codex",
		model: "gpt-5.5",
		stopReason: "toolUse",
	});
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC";
const image: ImageContent = { type: "image", data: PNG, mimeType: "image/png" };

function setup() {
	const ctx = createInteractiveModeContext();
	const controller = new EventController(ctx);
	const entries = () => ctx.shell.transcript.blocks().map(block => ctx.transcriptEntry(block));
	return {
		ctx,
		controller,
		/** One completion: message_start then a single full message_update (plus message_end when `end`). */
		stream: (content: Block[], end = false, message = codex(content)) =>
			feed(
				controller,
				{ type: "message_start", message },
				{ type: "message_update", message },
				...(end ? [{ type: "message_end", message }] : []),
			),
		readGroups: (): PendingTool[] =>
			entries().flatMap(entry => (entry?.kind === "tool" && entry.tool.group ? [entry.tool] : [])),
		assistants: (): AssistantView[] => entries().flatMap(entry => (entry?.kind === "assistant" ? [entry.view] : [])),
		/** Blocks drawing the usage of a {@link usageTurn} (1234 in → `1.2K`). */
		usageBlocks: () => ctx.shell.transcript.blocks().filter(block => blockText(block).includes("1.2K")),
	};
}

const header = (group: PendingTool | undefined) =>
	blockText(group!.block)
		.split("\n")
		.find(line => line.trim() !== "") ?? "";

/** A completed turn with token usage shown. */
async function usageTurn(content: Block[]) {
	cfgDisplayShowTokenUsage.set(settings, true);
	const fixture = setup();
	const message = codex(content);
	message.usage = { ...zeroUsage, input: 1234, output: 7, totalTokens: 1241 };
	await fixture.stream(content, true, message);
	return fixture;
}

describe("EventController read-group accretion", () => {
	it("collapses single-read completions with empty/absent thinking into one group; visible reasoning starts a new one", async () => {
		const { stream, readGroups } = setup();
		await stream([thinking("Considering performance optimizations"), read("a.ts:180-250")]);
		await stream([thinking(""), read("b.ts:1-120")]);
		await stream([read("c.ts:1-220")]);
		await stream([thinking("Now let me check the other files"), read("d.ts:1-40")]);
		await stream([read("e.ts:1-40")]);

		const groups = readGroups();
		expect(groups).toHaveLength(2);
		expect(header(groups[0])).toContain("Read (3)");
		expect(header(groups[1])).toContain("Read (2)");
	});

	it("nests a read-only completion's usage inside the active group", async () => {
		const { readGroups, usageBlocks } = await usageTurn([thinking("Reviewing the target"), read("usage.ts:1-50")]);
		expect(usageBlocks()).toEqual([readGroups()[0]!.block]);
	});

	it("keeps usage standalone when visible content follows a read", async () => {
		const { readGroups, usageBlocks } = await usageTurn([read("usage.ts:1-50"), thinking("Read complete")]);
		const usage = usageBlocks();
		expect(usage).toHaveLength(1);
		expect(usage[0]).not.toBe(readGroups()[0]!.block);
	});

	it("keeps a mixed-tool turn's usage in the read group it ends on, which later reads join", async () => {
		const fixture = await usageTurn([toolCall("bash", "bash-mixed", { command: "true" }), read("first.ts:1-50")]);
		await fixture.stream([read("second.ts:1-50")]);
		// The group closes the turn: it holds the usage, with no row of its own after it.
		const groups = fixture.readGroups();
		expect(groups).toHaveLength(1);
		expect(fixture.usageBlocks()).toEqual([groups[0]!.block]);
		const lines = blockText(groups[0]!.block).split("\n");
		const usage = lines.findIndex(line => line.includes("1.2K"));
		expect(lines.findIndex(line => line.includes("first.ts"))).toBeLessThan(usage);
		expect(usage).toBeLessThan(lines.findIndex(line => line.includes("second.ts")));
	});

	it("keeps the active group repaintable until it is finalized", async () => {
		const { controller, stream, readGroups } = setup();
		await stream([read("a.ts:1-50")]);
		const [group] = readGroups();
		// The active run stays live so its header can re-layout from `Read <path>` to `Read (N)`.
		expect(isSettled(group!.block.node)).toBe(false);
		// Settled reads alone do not commit it: only a finalized group with no in-flight results does.
		await feed(controller, {
			type: "tool_execution_end",
			toolCallId: "read-a.ts:1-50",
			toolName: "read",
			result: { content: [{ type: "text", text: "x" }], isError: false },
			isError: false,
		});
		expect(isSettled(group!.block.node)).toBe(false);
		await stream([thinking("done exploring"), read("b.ts:1-50")]);
		expect(isSettled(group!.block.node)).toBe(true);
	});

	it("sends the same deduplicated read gallery live and on replay, its files as chips, else previews by path", async () => {
		const picture = "/tmp/grouped picture.png";
		const pdf = "/tmp/grouped document.pdf";
		const reads: readonly Pick<ToolResultMessage, "toolCallId" | "content" | "details">[] = [
			{ toolCallId: "first", content: [image], details: { mediaPath: picture } },
			{ toolCallId: "second", content: [image], details: { mediaPath: picture } },
			{ toolCallId: "pdf", content: [{ type: "text", text: "Extracted page" }], details: { mediaPath: pdf } },
			{ toolCallId: "blob", content: [image], details: {} },
		];
		const results = reads.map((result): ToolResultMessage => ({
			role: "toolResult",
			toolName: "read",
			isError: false,
			timestamp: 2,
			...result,
		}));
		const content = results.map(result => toolCall("read", result.toolCallId, { path: `${result.toolCallId}.bin` }));
		const env = staticEnvironment(currentTheme());
		const gallery = (fixture: { assistants(): AssistantView[] }) =>
			fixture
				.assistants()[0]!
				.block.native()
				.flatMap(node => node.children().filter(child => child.key() === "reads"))
				.map(child => describeTree(child, env));
		const blob = expect.any(String);
		// One tile per file, however often it was read; a nameless image is "Image" and opens nothing.
		const tile = (key: string, alt: string, file?: string) => ({
			k: "image",
			key,
			p: {
				role: "omp.reads.image",
				blob,
				w: 1,
				h: 1,
				alt,
				...(file ? { href: Bun.pathToFileURL(file).href, actions: { menu: ["open"] } } : {}),
				hovercard: {
					k: "col",
					p: { role: "omp.reads.peek" },
					c: [
						{ k: "image", p: { blob, w: 1, h: 1, alt } },
						{ k: "text", p: { text: file ?? alt, truncate: "middle" } },
					],
				},
			},
			c: [{ k: "text", key: "name", p: { text: alt, truncate: "middle" } }],
		});
		const galleryTree = (files?: object) => ({
			k: "col",
			key: "reads",
			p: { role: "omp.reads", gap: "sm" },
			c: [
				{
					k: "row",
					key: "images",
					p: { role: "omp.reads.images", wrap: true },
					c: [tile("first:0", "grouped picture.png", picture), tile("blob:0", "Image")],
				},
				...(files
					? [{ k: "row", key: "files", p: { role: "omp.reads.files", gap: "sm", wrap: true }, c: [files] }]
					: []),
			],
		});
		const hosts = [
			{
				kinds: TSP_KINDS,
				shown: galleryTree({ k: "attachment", key: "pdf", p: { name: "grouped document.pdf", path: pdf } }),
			},
			{
				kinds: TSP_KINDS.filter(kind => kind !== "attachment"),
				shown: galleryTree({ k: "media", key: "pdf", p: { path: pdf, max: { h: "10lines" } } }),
			},
			{ kinds: TSP_KINDS.filter(kind => kind !== "attachment" && kind !== "media"), shown: galleryTree() },
		];

		cfgTuiMaxInlineImageRows.override(settings, 10);
		const stopSizing = followInlineImageLimits(() => 50);
		try {
			for (const { kinds, shown } of hosts) {
				const live = setup();
				await using _host = await nativeShell(live.ctx.shell, { kinds });
				await live.stream(content);
				for (const result of results) {
					await feed(live.controller, {
						type: "tool_execution_end",
						toolCallId: result.toolCallId,
						toolName: "read",
						result,
						isError: false,
					});
				}

				const rebuilt = setup();
				try {
					new UiHelpers(rebuilt.ctx).renderSessionContext({
						messages: [codex(content), ...results],
						thinkingLevel: "off",
						serviceTier: undefined,
						models: {},
						injectedTtsrRules: [],
						mode: "none",
					});
					const liveTree = gallery(live);
					expect(gallery(rebuilt)).toEqual(liveTree);
					expect(liveTree).toEqual([shown]);
				} finally {
					rebuilt.ctx.shell.transcript.clear();
					rebuilt.ctx.shell.surface.dispose();
				}
			}
		} finally {
			stopSizing();
		}
	});

	it("keeps live read images on the reply that issued the read, shown or not", async () => {
		cfgTerminalShowImages.override(Settings.instance, false);
		const { controller, stream, assistants } = setup();
		const id = "read-hidden.png";
		await stream([read("hidden.png")]);
		await feed(controller, {
			type: "tool_execution_end",
			toolCallId: id,
			toolName: "read",
			result: { content: [image], isError: false },
			isError: false,
		});
		// The reply holds the image whatever the visibility; the display flag decides whether it draws.
		expect(assistants()[0]!.toolResultMedia.peek().get(id)?.images).toEqual([image]);
	});
});
