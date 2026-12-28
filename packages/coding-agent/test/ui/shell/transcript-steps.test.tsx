/** @jsxImportSource @oh-my-pi/pi-tui */
import { describe, expect, it } from "bun:test";
import { computed, createRoot, isSettled, signal } from "@oh-my-pi/pi-tui";
import { presentUsageRow } from "../../../src/modes/controllers/event-blocks";
import type { Shell, Transcript } from "../../../src/ui/shell";
import "../../../src/ui/tools/ast-edit";
import "../../../src/ui/tools/edit";
import "../../../src/ui/tools/web-search";
import { ReadGroup, ReadGroupBlock } from "../../../src/ui/transcript/read-group";
import { ToolBlock, ToolCall } from "../../../src/ui/transcript/tool-block";
import { type NativeNode, nativeShell } from "../../helpers/native-shell";

function usage(shell: Shell) {
	const summary = signal<string | undefined>(undefined);
	presentUsageRow(
		{ shell, present: (draw, options) => shell.transcript.append(draw, options) },
		{
			usage: { input: 1200, output: 40, cacheRead: 0, cacheWrite: 0 },
			items: new Set(["request.input"]),
			durationMs: 2000,
			summary,
		},
	);
	return summary;
}

function tool(transcript: Transcript) {
	return transcript.append(() => <tool name="read" title="Read" target="src/a.ts" status="done" took={100} />);
}

function answer(transcript: Transcript) {
	return transcript.append(() => (
		<col role="omp.assistant">
			<md text="The answer." />
		</col>
	));
}

const roles = (nodes: readonly NativeNode[]) => nodes.map(node => node.p.role);

describe("native step groups", () => {
	it("folds read notices with their caption but leaves unrelated siblings visible", async () => {
		await using ui = await nativeShell(undefined, { features: ["styles"] });
		const { transcript } = ui.shell;
		transcript.groupSteps.set(true);
		transcript.append(() => [
			<col role="omp.tool.read">
				<tool name="read" title="Read" status="done" />
				<tool name="read" title="Read" status="done" />
			</col>,
			<text role="omp.tool.spotlight" text="First result" />,
			<text role="omp.tool.spotlight" text="Second result" />,
		]);
		usage(ui.shell).set("Checked both files");
		transcript.append(() => [
			<tool name="bash" title="Bash" status="done" />,
			<text role="omp.notice.warning" text="Check the output" />,
		]);
		answer(transcript);
		const main = ui.surface().main;
		expect(roles(main)).toEqual(["omp.step", undefined, "omp.notice.warning", "omp.assistant"]);
		const step = main[0]!;
		expect(roles(ui.children(step))).toEqual(["omp.step.head"]);
		expect(JSON.stringify(ui.tree(step.id))).toContain("Checked both files");
		ui.send({ ev: "toggle", sf: ui.sf, id: step.id, collapsed: false });
		expect(roles(ui.children(ui.get(step.id)))).toEqual([
			"omp.step.head",
			"omp.tool.read",
			"omp.tool.spotlight",
			"omp.tool.spotlight",
			"omp.usage.turn",
		]);
	});

	it("folds the completed step down to its heading, retaining errors, edit totals and a late caption", async () => {
		await using ui = await nativeShell(undefined, { features: ["styles"] });
		const { transcript } = ui.shell;
		transcript.groupSteps.set(true);
		transcript.append(() => (
			<col role="omp.assistant">
				<section role="omp.thinking" collapsible collapsed took={1500} />
			</col>
		));
		for (const [id, applied] of [
			["edit", true],
			["ast", true],
			["preview", false],
		] as const) {
			const edit = id === "edit";
			const call = new ToolCall({
				id,
				name: edit ? "edit" : "ast_edit",
				args: { path: "a.ts", i: "Adjust retries" },
				timestamp: 1000,
			});
			call.setExecutionStarted(1000);
			call.updateResult(
				{
					content: [{ type: "text", text: "ok" }],
					details: edit
						? { path: "a.ts", diff: "-1|a\n+1|b\n+2|c" }
						: { applied, totalReplacements: 1, displayContent: "# a.ts\n-1|b\n+1|d" },
				},
				false,
				1500,
			);
			call.seal();
			transcript.append(() => <ToolBlock call={call} />);
		}
		transcript.append(() => <tool name="edit" title="Edit" status="done" meta={["+100 −200"]} />);
		transcript.append(() => <tool name="bash" title="Bash" status="error" exit={1} took={500} />);
		const caption = usage(ui.shell);
		const root = () => ui.surface().main[0]!;
		expect(root().p).toMatchObject({ role: "omp.step", collapsed: false, tone: "error" });
		expect(ui.children(root()).at(-1)?.p.role).toBe("omp.usage.turn");
		const header = ui.children(root())[0]!;
		expect(ui.children(header)[0]!.p).toMatchObject({ role: "omp.step.summary", spans: [{ t: "Adjust retries" }] });
		answer(transcript);
		caption.set("Updated retries; tests failed");
		expect(roles(ui.surface().main)).toEqual(["omp.step", "omp.assistant"]);
		expect(roles(ui.children(root()))).toEqual(["omp.step.head"]);
		expect(root().p.collapsed).toBe(true);
		const head = JSON.stringify(ui.tree(root().id)).replaceAll("\u00a0", " ");
		for (const text of ["Updated retries; tests failed", "exit 1", "Edit ×2", "1 thought", "+3", "−2", "2.5s"])
			expect(head).toContain(text);
	});

	it("keeps a web search failure visible when only the presenter reports the error", async () => {
		await using ui = await nativeShell();
		const { transcript } = ui.shell;
		transcript.groupSteps.set(true);
		const call = new ToolCall({ id: "search", name: "web_search", args: { query: "weather" } });
		const error = "All web search providers failed";
		call.updateResult(
			{ content: [{ type: "text", text: error }], details: { response: { provider: "none", sources: [] }, error } },
			false,
		);
		call.seal();
		transcript.append(() => <ToolBlock call={call} />);
		answer(transcript);
		const step = ui.surface().main[0]!;
		expect(step.p).toMatchObject({ role: "omp.step", collapsed: true, tone: "error" });
		const meta = ui.children(ui.children(step)[0]!).find(node => node.p.role === "omp.step.meta")!;
		expect(ui.children(meta).find(node => node.p.role === "omp.step.tools")?.p.spans).toContainEqual({
			s: "error",
			t: "failed",
		});
	});

	it("retains thinking time in the folded heading without a request usage row", async () => {
		await using ui = await nativeShell();
		const { transcript } = ui.shell;
		transcript.groupSteps.set(true);
		transcript.append(() => (
			<col role="omp.assistant">
				<section role="omp.thinking" collapsible collapsed took={40000} />
				<section role="omp.thinking" collapsible collapsed took={20000} />
			</col>
		));
		tool(transcript);
		answer(transcript);
		const step = ui.surface().main[0]!;
		expect(step.p.collapsed).toBe(true);
		const meta = ui.children(ui.children(step)[0]!).find(node => node.p.role === "omp.step.meta")!;
		expect(ui.children(meta).find(node => node.p.role === "omp.step.duration")?.p).toMatchObject({
			spans: [{ t: "1m" }],
		});
	});

	it("keeps a completed wait card's warning visible in a folded step", async () => {
		await using ui = await nativeShell();
		const { transcript } = ui.shell;
		transcript.groupSteps.set(true);
		transcript.append(() => <tool name="wait" title="Build" status="done" tone="warning" />);
		answer(transcript);
		const step = ui.surface().main[0]!;
		expect(step.p).toMatchObject({ role: "omp.step", collapsed: true, tone: "warning" });
		expect(JSON.stringify(ui.tree(step.id))).toContain('"t":"warning"');
	});

	it.each([
		[1500, "1m1s"],
		[32000, "1m31s"],
		[62000, "2m1s"],
	] as const)(
		"counts only the non-overlapping part of a streamed tool starting at %d",
		async (startedAt, expected) => {
			await using ui = await nativeShell();
			const { shell } = ui;
			shell.transcript.groupSteps.set(true);
			shell.transcript.append(() => (
				<tool name="bash" status="done" title="Build" term={{ startedAt }} took={60000} />
			));
			presentUsageRow(
				{ shell, present: (draw, options) => shell.transcript.append(draw, options) },
				{
					usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
					items: new Set(["request.input"]),
					timestamp: 1000,
					durationMs: 61000,
				},
			);
			expect(JSON.stringify(ui.tree(ui.surface().main[0]!.id))).toContain(expected);
		},
	);

	it("times overlapping calls by their span and calls without timestamps by their longest duration", async () => {
		await using ui = await nativeShell();
		const { transcript } = ui.shell;
		transcript.groupSteps.set(true);
		for (const startedAt of [1000, 6000, 56000]) {
			transcript.append(() => <tool name="read" status="done" title="Read" term={{ startedAt }} took={10000} />);
		}
		const summary = () => JSON.stringify(ui.tree(ui.surface().main[0]!.id));
		expect(summary()).toContain("1m5s");
		transcript.clear();
		for (const took of [500, 500, 300]) {
			transcript.append(() => <tool name="read" status="done" title="Read" took={took} />);
		}
		expect(summary()).toContain("500ms");
	});

	it("keeps streaming calls open and honors a manual fold across insertions and nested toggles", async () => {
		await using ui = await nativeShell(undefined, { features: ["styles"] });
		const { transcript } = ui.shell;
		transcript.groupSteps.set(true);
		const running = signal(true);
		const first = transcript.append(() => (
			<tool
				name="bash"
				title="Bash"
				status={() => (running() ? "running" : "done")}
				target="bun test"
				collapsible
				collapsed
			/>
		));
		const after = answer(transcript);
		const step = () => ui.surface().main[0]!;
		const toggle = (node: NativeNode, collapsed: boolean) =>
			ui.send({ ev: "toggle", sf: ui.sf, id: node.id, collapsed });
		expect(step().p.collapsed).toBe(false);
		toggle(ui.node("tool"), false);
		running.set(false);
		expect(step().p.collapsed).toBe(true);
		toggle(step(), false);
		expect(step().p.collapsed).toBe(false);
		transcript.setInsertionPoint(after);
		tool(transcript);
		transcript.setInsertionPoint(undefined);
		expect(ui.children(step()).map(node => node.k)).toEqual(["row", "tool", "tool"]);
		toggle(step(), true);
		transcript.remove(after);
		expect(roles(ui.children(step()))).toEqual(["omp.step.head"]);
		expect(first.node.disposed).toBe(false);
		toggle(step(), false);
		expect(ui.children(step())[1]!.p.target).toBe("bun test");
	});

	it("keeps completed reads open across read-only replies until the answer starts", async () => {
		await using ui = await nativeShell();
		const { transcript } = ui.shell;
		transcript.groupSteps.set(true);
		const group = new ReadGroup();
		for (const id of ["a", "b", "c"]) {
			transcript.append(() => <col role="omp.assistant" />);
			if (id === "a") transcript.append(() => ReadGroupBlock({ group }));
			group.updateArgs({ path: `${id}.ts` }, id);
			group.updateResult({ content: [] }, false, id);
		}
		expect(ui.node("tool").p).toMatchObject({ status: "done", target: "a.ts, b.ts, c.ts" });
		answer(transcript);
		expect(roles(ui.children(ui.surface().main[0]!))).toEqual(["omp.step.head"]);
	});

	it("separates model replies without usage rows and leaves the terminal, prose and hidden calls alone", async () => {
		await using ui = await nativeShell(undefined, { features: ["styles"] });
		const { transcript } = ui.shell;
		tool(transcript);
		transcript.append(() => <col role="omp.assistant" />);
		tool(transcript);
		answer(transcript);
		transcript.append(() => <tool name="bash" title="Bash" target="hidden" hidden status="done" />);
		const before = transcript.nodes();
		expect(ui.surface().main[0]!.k).toBe("tool");
		transcript.groupSteps.set(true);
		expect(roles(ui.surface().main)).toEqual(["omp.step", "omp.step", "omp.assistant", undefined]);
		expect(JSON.stringify(ui.tree(ui.surface().main[0]!.id))).toContain("Read src/a.ts");
		expect(transcript.nodes()).toEqual(before);
		transcript.groupSteps.set(false);
		expect(ui.surface().main.map(node => node.k)).toEqual(["tool", "col", "tool", "col", "tool"]);
	});

	it("settles earlier steps with their last member and still lets the user reopen them", async () => {
		await using ui = await nativeShell();
		const { transcript } = ui.shell;
		transcript.groupSteps.set(true);
		const first = tool(transcript);
		usage(ui.shell);
		const row = transcript.at(1)!;
		answer(transcript);
		transcript.settle(first);
		const step = () => transcript.nativeNodes()[0]!;
		expect(isSettled(step())).toBe(false);
		transcript.settle(row);
		expect(isSettled(step())).toBe(true);
		const root = ui.surface().main[0]!;
		expect(root.p).toMatchObject({ role: "omp.step", collapsed: true });
		ui.send({ ev: "toggle", sf: ui.sf, id: root.id, collapsed: false });
		const opened = ui.children(ui.get(root.id));
		expect(opened[1]?.k).toBe("tool");
		expect(opened[2]?.p.role).toBe("omp.usage.turn");
	});

	it("keeps evicted steps out of the transcript after switching agents and back", async () => {
		await using ui = await nativeShell();
		const { transcript } = ui.shell;
		transcript.groupSteps.set(true);
		const first = tool(transcript);
		usage(ui.shell);
		answer(transcript);
		transcript.settle(first);
		transcript.settle(transcript.at(1)!);
		ui.evict(ui.surface().main[0]!.id);
		transcript.stage();
		tool(transcript);
		transcript.commit({ parkExcept: new Set(), renew: true });
		expect(roles(ui.surface().main)).toEqual(["omp.step"]);
		transcript.unpark({ renew: true });
		expect(roles(ui.surface().main)).toEqual(["omp.assistant"]);
	});

	it("keeps the native region stable while streaming text and regroups when prose disappears", async () => {
		await using ui = await nativeShell();
		const { transcript } = ui.shell;
		transcript.groupSteps.set(true);
		const text = signal("A");
		transcript.append(() => (
			<col role="omp.assistant">
				<md text={text} hidden={() => !text()} />
			</col>
		));
		tool(transcript);
		createRoot(dispose => {
			try {
				const nodes = computed(transcript.nativeNodes);
				const initial = nodes();
				expect(initial).toHaveLength(2);
				text.set("Answer");
				expect(nodes()).toBe(initial);
				text.set("");
				expect(nodes()).toHaveLength(1);
			} finally {
				dispose();
			}
		});
	});
});
