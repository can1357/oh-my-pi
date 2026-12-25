/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The Spotlight notice opens its sheet: a notice with an original carries the `spotlight` action and
 * activates its opener; the transcript mounts it after a shaped result's card, and the terminal draws
 * none of it. A read group draws one notice for its shaped reads and, natively, a mark on each shaped
 * file's row opening that file's own comparison.
 */
import { afterEach, describe, expect, it } from "bun:test";
import * as os from "node:os";
import { setNativeRenderingForTest, type UiNode } from "@oh-my-pi/pi-tui";
import { formatNumber } from "@oh-my-pi/pi-utils";
import type { TspSpan } from "@oh-my-pi/pi-wire";
import type { InteractiveModeContext } from "../../../src/modes/types";
import type { SpotlightDetails } from "../../../src/tools/details/spotlight";
import { SelectorController } from "../../../src/modes/controllers/selector-controller";
import { type SpotlightGroupItem, SpotlightNotice } from "../../../src/ui/transcript/figures/spotlight";
import { createInteractiveModeContext, renderTranscript } from "../../helpers/interactive-mode-context";
import { single } from "./messages/harness";

const SHAPED: SpotlightDetails = {
	tool: "bash",
	steps: ["window"],
	inChars: 48_800,
	outChars: 2_400,
	inTokens: 52_000,
	outTokens: 12_000,
	savedTokens: 40_000,
	original: { url: "local://7.log", lines: 5, start: 1, heat: "1-29", kept: [[1, 1]] },
};

function findAll(node: UiNode, role: string, found: UiNode[] = []): UiNode[] {
	if (node.props().role === role) found.push(node);
	for (const child of node.children()) findAll(child, role, found);
	return found;
}

function find(node: UiNode, role: string): UiNode | undefined {
	return findAll(node, role)[0];
}

/** A text node's spans (none when it has none). */
function spansOf(node: UiNode | undefined): readonly TspSpan[] {
	const props: Record<string, unknown> = { ...node?.props() };
	return Array.isArray(props.spans) ? (props.spans as TspSpan[]) : [];
}

function text(node: UiNode | undefined): string {
	return spansOf(node)
		.map(span => span.t)
		.join("");
}

function click(node: UiNode | undefined): void {
	node?.handlers.onAction?.("spotlight", { type: "action", key: "", act: "spotlight", mods: [] });
}

/** The file labels a grouped notice's hover card lists under its totals. */
function cardLabels(node: UiNode | undefined): string[] {
	const props: Record<string, unknown> = { ...node?.props() };
	const card = props.hovercard as { readonly c?: readonly { readonly p?: { readonly spans?: readonly TspSpan[] } }[] };
	return (card?.c ?? []).slice(1).map(row => row.p?.spans?.[0]?.t ?? "");
}

/** What the transcript asked the host to open in Spotlight: one result's sheet, or a choice of files. */
type SpotlightOpening =
	| { readonly kind: "open"; readonly spotlight: SpotlightDetails; readonly reduced: string }
	| { readonly kind: "choose"; readonly ids: readonly string[] };

/** A fixture context whose transcript records, in order, what it asks the host to open in Spotlight. */
function spotlightContext(): { readonly ctx: InteractiveModeContext; readonly openings: readonly SpotlightOpening[] } {
	const openings: SpotlightOpening[] = [];
	const ctx = createInteractiveModeContext({
		presenterHost: {
			openSpotlight: (spotlight, reduced) => openings.push({ kind: "open", spotlight, reduced }),
			openSpotlightGroup: items => openings.push({ kind: "choose", ids: items.map(item => item.toolCallId) }),
		},
	});
	return { ctx, openings };
}

/** Consecutive reads as the transcript groups them, in order, each settled with its trace (none: unshaped). */
function presentReads(
	ctx: InteractiveModeContext,
	reads: readonly { readonly id: string; readonly path: string; readonly spotlight?: SpotlightDetails }[],
): UiNode {
	const group = ctx.presentReadGroup();
	for (const { id, path } of reads) group.updateArgs({ path }, id);
	for (const { id, spotlight } of reads) {
		group.updateResult(
			{ content: [{ type: "text", text: `${id} reduced` }], details: spotlight ? { spotlight } : {} },
			false,
			id,
		);
	}
	group.seal();
	return group.block.node;
}

/** Two consecutive reads as the transcript groups them (`a` then `b`, by `paths`), each settled with `spotlights`' trace. */
function groupedReads(
	ctx: InteractiveModeContext,
	spotlights: Readonly<Record<"a" | "b", SpotlightDetails | undefined>>,
	paths: Readonly<Record<"a" | "b", string>> = { a: "src/a.ts", b: "src/b.ts" },
): UiNode {
	return presentReads(ctx, [
		{ id: "a", path: paths.a, spotlight: spotlights.a },
		{ id: "b", path: paths.b, spotlight: spotlights.b },
	]);
}

const READ_A: SpotlightDetails = { ...SHAPED, tool: "read" };
const READ_B: SpotlightDetails = {
	...SHAPED,
	tool: "read",
	savedTokens: 15_000,
	original: { url: "local://8.log", lines: 9, start: 1, heat: "123456789", kept: [[1, 2]] },
};

describe("Spotlight notice", () => {
	it("activates its opener through the spotlight action when it has an original", () => {
		let opened = 0;
		const node = single(<SpotlightNotice noticeKey="spotlight:1" spotlight={SHAPED} onOpen={() => opened++} />);
		expect(node.props().actions).toEqual({ click: "spotlight" });
		node.handlers.onAction?.("spotlight", { type: "action", key: "", act: "spotlight", mods: [] });
		expect(opened).toBe(1);
	});

	it("has no action without an original or an opener", () => {
		const { original: _, ...held } = SHAPED;
		const bare = single(
			<SpotlightNotice noticeKey="spotlight:1" spotlight={{ ...held, holdout: true }} onOpen={() => {}} />,
		);
		expect(bare.props().actions).toBeUndefined();
		const unhosted = single(<SpotlightNotice noticeKey="spotlight:1" spotlight={SHAPED} />);
		expect(unhosted.props().actions).toBeUndefined();
	});
});

describe("transcript Spotlight notices", () => {
	it("mounts a shaped result's notice after its card, drawing no terminal rows", () => {
		const ctx = createInteractiveModeContext();
		const pending = ctx.presentToolCall({
			name: "bash",
			args: { command: "ls" },
			tool: undefined,
			id: "c1",
			cwd: "/",
		});
		pending.updateResult({ content: [{ type: "text", text: "a\nb" }], details: {} }, false, "c1");
		expect(find(pending.block.node, "omp.tool.spotlight")).toBeUndefined();
		const plain = renderTranscript(ctx);

		pending.updateResult({ content: [{ type: "text", text: "a\nb" }], details: { spotlight: SHAPED } }, false, "c1");
		expect(find(pending.block.node, "omp.tool.spotlight")).toBeDefined();
		expect(renderTranscript(ctx)).toEqual(plain);
	});
});

describe("grouped read Spotlight", () => {
	afterEach(() => setNativeRenderingForTest(false));

	it("draws one notice totalling the reads and marks each file's row, opening that file's own comparison", () => {
		setNativeRenderingForTest(true);
		const { ctx, openings } = spotlightContext();
		const node = groupedReads(ctx, { a: READ_A, b: READ_B });

		const notices = findAll(node, "omp.tool.spotlight");
		expect(notices).toHaveLength(1);
		expect(text(notices[0])).toContain(`spotlight: saved ${formatNumber(55_000)} toks`);
		click(notices[0]);
		expect(openings).toEqual([{ kind: "choose", ids: ["a", "b"] }]);

		const marks = findAll(node, "omp.tool.spotlight.mark");
		expect(marks).toHaveLength(2);
		click(marks[1]);
		expect(openings[1]).toEqual({ kind: "open", spotlight: READ_B, reduced: "b reduced" });
		click(marks[0]);
		expect(openings[2]).toEqual({ kind: "open", spotlight: READ_A, reduced: "a reduced" });
	});

	it("puts only the applied amount on the notice, keeping held-back savings on the files' marks", () => {
		setNativeRenderingForTest(true);
		const { ctx, openings } = spotlightContext();
		const { original: _, ...bare } = READ_B;
		const node = groupedReads(ctx, { a: READ_A, b: { ...bare, savedTokens: 3_000, holdout: true } });

		const notices = findAll(node, "omp.tool.spotlight");
		expect(notices).toHaveLength(1);
		expect(text(notices[0])).toEndWith(`spotlight: saved ${formatNumber(40_000)} toks`);
		expect(text(notices[0])).not.toContain(formatNumber(3_000));
		click(notices[0]);
		expect(openings).toEqual([{ kind: "open", spotlight: READ_A, reduced: "a reduced" }]);

		const marks = findAll(node, "omp.tool.spotlight.mark");
		expect(marks).toHaveLength(2);
		expect(text(marks[1])).toContain(`${formatNumber(3_000)} held`);
		expect(marks[1]?.props().actions).toBeUndefined();
	});

	it("advertises no amount on the notice when every read was held back", () => {
		setNativeRenderingForTest(true);
		const { ctx, openings } = spotlightContext();
		const node = groupedReads(ctx, {
			a: { ...READ_A, holdout: true },
			b: { ...READ_B, savedTokens: 3_000, holdout: true },
		});

		const notices = findAll(node, "omp.tool.spotlight");
		expect(notices).toHaveLength(1);
		expect(text(notices[0])).toBe("spotlight: held out");
		click(notices[0]);
		expect(openings).toEqual([{ kind: "choose", ids: ["a", "b"] }]);
		expect(findAll(node, "omp.tool.spotlight.mark").map(text)).toEqual([
			`${formatNumber(40_000)} held`,
			`${formatNumber(3_000)} held`,
		]);
	});

	it("shortens every target of a multi-path read under the home directory in the files' labels", () => {
		setNativeRenderingForTest(true);
		const { ctx, openings } = spotlightContext();
		const home = os.homedir();
		const node = groupedReads(
			ctx,
			{ a: READ_A, b: READ_B },
			{ a: `${home}/a.ts:1-5;${home}/b.ts:1-5`, b: `${home}/c.ts` },
		);

		expect(cardLabels(find(node, "omp.tool.spotlight"))).toEqual(["~/a.ts:1-5;~/b.ts:1-5", "~/c.ts"]);
		const rows = findAll(node, "omp.tool.file");
		expect(rows.map(row => findAll(row, "omp.tool.spotlight.mark").length)).toEqual([1, 0, 1]);
		click(find(node, "omp.tool.spotlight"));
		expect(openings).toEqual([{ kind: "choose", ids: ["a", "b"] }]);
	});

	it("marks a read of several paths once, on its first file's row", () => {
		setNativeRenderingForTest(true);
		const { ctx, openings } = spotlightContext();
		const node = groupedReads(ctx, { a: READ_A, b: READ_B }, { a: "src/a.ts:1-5;src/b.ts:1-5", b: "src/c.ts" });

		const rows = findAll(node, "omp.tool.file");
		expect(rows).toHaveLength(3);
		expect(rows.map(row => findAll(row, "omp.tool.spotlight.mark").length)).toEqual([1, 0, 1]);
		click(find(rows[0]!, "omp.tool.spotlight.mark"));
		click(find(rows[2]!, "omp.tool.spotlight.mark"));
		expect(openings).toEqual([
			{ kind: "open", spotlight: READ_A, reduced: "a reduced" },
			{ kind: "open", spotlight: READ_B, reduced: "b reduced" },
		]);
		expect(text(find(node, "omp.tool.spotlight"))).toEndWith(`spotlight: saved ${formatNumber(55_000)} toks`);
	});

	it.each([
		{
			name: "a cost beyond the saving",
			saved: [100, -500],
			notice: `reshaped, +${formatNumber(400)} toks`,
			mark: ` +${formatNumber(400)}`,
		},
		{
			name: "two savings",
			saved: [100, 500],
			notice: `saved ${formatNumber(600)} toks`,
			mark: ` ${formatNumber(600)}`,
		},
		{ name: "a cost cancelling the saving", saved: [100, -100], notice: "reshaped, +0 toks", mark: " +0" },
	])("totals the applied reads' net savings on the notice and a row's mark: $name", ({ saved, notice, mark }) => {
		setNativeRenderingForTest(true);
		const ctx = createInteractiveModeContext();
		const { original: _, ...bare } = READ_B;
		// Two applied reads of one file share its row; a held-back read of another file would save 3K.
		const node = presentReads(ctx, [
			{ id: "a", path: "src/a.ts:1-5", spotlight: { ...READ_A, savedTokens: saved[0]! } },
			{ id: "b", path: "src/a.ts:10-20", spotlight: { ...READ_B, savedTokens: saved[1]! } },
			{ id: "c", path: "src/c.ts", spotlight: { ...bare, savedTokens: 3_000, holdout: true } },
		]);

		const notices = findAll(node, "omp.tool.spotlight");
		expect(notices).toHaveLength(1);
		expect(text(notices[0])).toEndWith(`spotlight: ${notice}`);
		expect(text(notices[0])).not.toContain(formatNumber(3_000));
		const rows = findAll(node, "omp.tool.file");
		expect(rows).toHaveLength(2);
		expect(text(find(rows[0]!, "omp.tool.spotlight.mark"))).toEndWith(mark);
		expect(text(find(rows[1]!, "omp.tool.spotlight.mark"))).toBe(`${formatNumber(3_000)} held`);
	});

	it("draws no marks and no terminal rows outside a native host", () => {
		const plain = createInteractiveModeContext();
		groupedReads(plain, { a: undefined, b: undefined });
		const ctx = createInteractiveModeContext();
		const node = groupedReads(ctx, { a: READ_A, b: READ_B });
		expect(findAll(node, "omp.tool.spotlight.mark")).toHaveLength(0);
		expect(findAll(node, "omp.tool.spotlight")).toHaveLength(1);
		expect(renderTranscript(ctx)).toEqual(renderTranscript(plain));
	});
});

describe("Spotlight picker", () => {
	const files: SpotlightGroupItem[] = [
		{ toolCallId: "a", label: "src/a.ts", spotlight: READ_A, reduced: "a reduced" },
		{ toolCallId: "b", label: "src/b.ts", spotlight: READ_B, reduced: "b reduced" },
	];

	it("never displaces a dialog holding the composer's place", () => {
		const ctx = createInteractiveModeContext();
		const dialog = ctx.showEditorAreaDialog(() => <text spans={[{ t: "waiting for an answer" }]} />);
		const picked: SpotlightGroupItem[] = [];
		new SelectorController(ctx).showSpotlightPicker(files, files[1], item => picked.push(item));
		expect(ctx.showEditorAreaDialog).toHaveBeenCalledTimes(1);
		expect(dialog.closed).toBe(false);
		expect(picked).toEqual([]);
	});
});
