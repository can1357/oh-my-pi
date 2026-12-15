/** @jsxImportSource @oh-my-pi/pi-tui */
/** A native view over the transcript. The terminal and replay still own individual blocks. */
import { computed, isSettled, type JSXNode, settle, Show, type Signal, signal, type UiNode } from "@oh-my-pi/pi-tui";
import { flattenLine, stripControl } from "@oh-my-pi/pi-tui/text/sanitize";
import type { TspSpan, TspText } from "@oh-my-pi/pi-wire";
import type { UsageRowProps } from "../overlays/panels/usage-row";
import type { TranscriptBlock } from "./transcript";
import { mountNode } from "./views";

/** A request row supplies its caption to the heading and its metrics to the open body. */
export interface StepUsage {
	readonly request: UsageRowProps;
	caption(): string | undefined;
	metrics(): JSXNode;
}

interface Step {
	readonly blocks: readonly TranscriptBlock[];
	readonly usage?: StepUsage;
	readonly tail: boolean;
}

interface Section extends TranscriptBlock {
	readonly step: Signal<Step>;
	settled: boolean;
}

function line(text: TspText | undefined): string {
	const plain = typeof text === "string" ? text : (text?.map(span => span.t).join("") ?? "");
	return flattenLine(stripControl(plain)).trim();
}

export type StepKind = "reply" | "tool" | undefined;

/** Only pure thinking or an empty tool-call reply may join the calls. Never fold prose or notices. */
export function stepKind(block: TranscriptBlock): StepKind {
	const nodes = block.native();
	if (nodes.length !== 1) return undefined;
	const node = nodes[0]!;
	const { role, hidden } = node.props();
	if (hidden) return undefined;
	if (node.kind === "tool" || (node.kind === "col" && role === "omp.tool.read")) return "tool";
	if (role !== "omp.assistant") return undefined;
	for (const child of node.children()) {
		const props = child.props();
		if (props.hidden) continue;
		if (child.kind !== "section" || !props.role?.startsWith("omp.thinking")) return undefined;
	}
	return "reply";
}

function duration(ms: number): string {
	const tenths = Math.round(ms / 100);
	if (tenths < 600) return `${(tenths / 10).toFixed(1)}s`;
	const seconds = Math.round(ms / 1000);
	return `${Math.floor(seconds / 60)}m\u00a0${String(seconds % 60).padStart(2, "0")}s`;
}

function isTool(node: UiNode): node is UiNode<"tool"> {
	return node.kind === "tool";
}

/** Read only the card heads. A read group can have a separate card for each compact read. */
function heading(step: Step) {
	const counts = new Map<string, number>();
	let thoughts = 0;
	let failed = 0;
	let exit: number | undefined;
	let live = false;
	let elapsed = step.usage?.request.durationMs ?? 0;
	let added = 0;
	let removed = 0;
	let intent = "";
	let fallback = "";
	for (const block of step.blocks) {
		const root = block.native()[0]!;
		if (root.props().role === "omp.assistant") {
			for (const child of root.children()) if (!child.props().hidden) thoughts++;
			continue;
		}
		for (const node of root.kind === "tool" ? block.native() : root.children()) {
			if (!isTool(node)) continue;
			const tool = node.props();
			if (tool.hidden) continue;
			const label = line(tool.title) || tool.name;
			counts.set(label, (counts.get(label) ?? 0) + 1);
			intent ||= line(tool.intent);
			fallback ||= `${label} ${line(tool.target ?? tool.command)}`.trim();
			elapsed += tool.took ?? tool.age ?? 0;
			live ||= tool.status === "pending" || tool.status === "running";
			if (tool.status === "error" || tool.exit) {
				failed++;
				if (tool.exit) exit = tool.exit;
			}
			if (
				tool.name === "edit" ||
				(tool.name === "ast_edit" && !tool.badges?.some(badge => badge.text === "proposed"))
			) {
				for (const meta of tool.meta ?? []) {
					const match = /^(?:\+(\d+))?(?:\s?−(\d+))?$/.exec(line(meta));
					if (!match) continue;
					added += Number(match[1] ?? 0);
					removed += Number(match[2] ?? 0);
				}
			}
		}
	}
	const activity: TspSpan[] = [];
	const add = (text: string, style = "muted"): void => {
		if (activity.length) activity.push({ s: "dim", t: " · " });
		activity.push({ s: style, t: text.replaceAll(" ", "\u00a0") });
	};
	if (failed) add(failed > 1 ? `${failed} failed` : exit ? `exit ${exit}` : "failed", "error");
	for (const [label, count] of counts) add(count > 1 ? `${label} ×${count}` : label);
	if (thoughts) add(`${thoughts} ${thoughts === 1 ? "thought" : "thoughts"}`);
	const diff: TspSpan[] = [];
	if (added) diff.push({ s: "ins", t: `+${added}` });
	if (removed) diff.push({ s: "del", t: `${added ? "\u00a0" : ""}−${removed}` });
	const caption = step.usage?.caption();
	return { summary: caption || intent || fallback, caption, activity, diff, elapsed, live, failed };
}

function section(initial: Step, override: Signal<boolean | undefined>): Section {
	const step = signal(initial);
	const entry = mountNode(() => {
		const head = computed(() => heading(step()));
		const collapsed = () => override() ?? !(step().tail || head().live);
		return (
			<section
				role="omp.step"
				collapsible
				collapsed={collapsed}
				onToggle={(folded, event) => {
					// A toggle bubbled from a member has a non-empty path below this root.
					if (!event.key) override.set(folded);
				}}
				tone={() => (head().failed ? "error" : undefined)}
			>
				<row key="head" role="omp.step.head" gap="md" align="baseline">
					<text
						role="omp.step.summary"
						grow={1}
						wrap="word"
						lines={() => (head().caption ? undefined : 2)}
						truncate={() => (head().caption ? undefined : "end")}
						spans={() => [{ t: head().summary }]}
					/>
					<row role="omp.step.meta" gap="md" align="baseline" basis="content">
						<text role="omp.step.tools" wrap="none" spans={() => head().activity} />
						<Show when={() => head().diff.length > 0}>
							<text role="omp.step.diff" wrap="none" spans={() => head().diff} />
						</Show>
						{() =>
							head().live ? (
								<elapsed role="omp.step.duration" age={head().elapsed} />
							) : (
								<text
									role="omp.step.duration"
									wrap="none"
									spans={[{ s: "muted", t: head().elapsed ? duration(head().elapsed) : "" }]}
								/>
							)
						}
					</row>
				</row>
				{() => !collapsed() && step().blocks.map(block => block.native())}
				<Show when={() => !collapsed() && step().usage}>{usage => usage.metrics()}</Show>
			</section>
		);
	}, "A native step");
	const nodes = [entry.node];
	return {
		...entry,
		step,
		settled: false,
		native: () => nodes,
		compact: () => false,
		head: false,
		spacedBelow: false,
	};
}

/** Reuse sections by their first block. Manual folds survive parking; disposed blocks retain nothing. */
export class NativeSteps {
	readonly #folds = new WeakMap<TranscriptBlock, Signal<boolean | undefined>>();
	#shown = new Map<TranscriptBlock, Section>();

	readonly #kind: (block: TranscriptBlock) => StepKind;

	constructor(kind: (block: TranscriptBlock) => StepKind) {
		this.#kind = kind;
	}

	clear(): void {
		for (const run of this.#shown.values()) run.dispose();
		this.#shown.clear();
	}

	project(blocks: readonly TranscriptBlock[]): readonly TranscriptBlock[] {
		const next = new Map<TranscriptBlock, Section>();
		const out: TranscriptBlock[] = [];
		let start = 0;
		let tools = false;
		const flush = (end: number, usage?: StepUsage): void => {
			if (tools) {
				const lead = blocks[start]!;
				const tail = end + (usage ? 1 : 0) === blocks.length;
				let run = this.#shown.get(lead);
				const old = run?.step.peek();
				if (
					!old ||
					old.tail !== tail ||
					old.usage !== usage ||
					old.blocks.length !== end - start ||
					old.blocks.some((block, index) => block !== blocks[start + index])
				) {
					const state = { blocks: blocks.slice(start, end), usage, tail };
					// A settled wrapper cannot take on new, still-streaming members.
					if (run?.settled) {
						run.dispose();
						run = undefined;
					}
					if (run) run.step.set(state);
					else {
						let fold = this.#folds.get(lead);
						if (!fold) this.#folds.set(lead, (fold = signal<boolean | undefined>(undefined)));
						run = section(state, fold);
					}
				}
				if (
					!tail &&
					!run!.settled &&
					run!.step.peek().blocks.every(block => isSettled(block.node)) &&
					(!usage || isSettled(blocks[end]!.node))
				) {
					run!.settled = true;
					settle(run!.node);
				}
				next.set(lead, run!);
				out.push(run!);
			} else {
				for (let i = start; i < end; i++) out.push(blocks[i]!);
				if (usage) out.push(blocks[end]!);
			}
			tools = false;
		};
		for (let i = 0; i < blocks.length; i++) {
			const block = blocks[i]!;
			const type = block.usage ? undefined : this.#kind(block);
			if (type === "tool") tools = true;
			else if (type === "reply") {
				if (tools) {
					flush(i);
					start = i;
				}
			} else {
				flush(i, block.usage);
				if (!block.usage) out.push(block);
				start = i + 1;
			}
		}
		flush(blocks.length);
		for (const [lead, run] of this.#shown) if (!next.has(lead)) run.dispose();
		this.#shown = next;
		return out;
	}
}
