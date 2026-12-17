/** @jsxImportSource @oh-my-pi/pi-tui */
/** A native view over the transcript. The terminal and replay still own individual blocks. */
import {
	computed,
	derivedNode,
	isSettled,
	type JSXNode,
	settle,
	Show,
	type Signal,
	signal,
	untrack,
} from "@oh-my-pi/pi-tui";
import { installNativeStylesheet } from "@oh-my-pi/pi-tui/native/stylesheets";
import { flattenLine, stripControl } from "@oh-my-pi/pi-tui/text/sanitize";
import { formatDuration } from "@oh-my-pi/pi-utils";
import type { TspSpan, TspText } from "@oh-my-pi/pi-wire";
import type { UsageRowProps } from "../overlays/panels/usage-row";
import { plainText } from "../styles/tools/agent-common";
import { toolProps } from "../styles/tools/look";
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
	readonly reveal?: TranscriptBlock;
}

interface Section extends TranscriptBlock {
	readonly step: Signal<Step>;
	settled: boolean;
}

function line(text: TspText | undefined): string {
	return flattenLine(stripControl(plainText(text))).trim();
}

export type StepKind = "reply" | "tool" | undefined;

/** Only pure thinking or an empty tool-call reply may join the calls. */
export function stepKind(block: TranscriptBlock): StepKind {
	const nodes = block.native();
	const node = nodes[0];
	if (!node) return undefined;
	const { role, hidden } = node.props();
	if (hidden) return undefined;
	if (node.kind === "tool" || (node.kind === "col" && role === "omp.tool.read")) {
		// A shaped result carries its Spotlight action after the card, one per result in a read group.
		for (let i = 1; i < nodes.length; i++) {
			if (nodes[i]!.props().role !== "omp.tool.spotlight") return undefined;
		}
		return "tool";
	}
	if (nodes.length !== 1 || role !== "omp.assistant") return undefined;
	for (const child of node.children()) {
		const props = child.props();
		if (props.hidden) continue;
		if (child.kind !== "section" || !props.role?.startsWith("omp.thinking")) return undefined;
	}
	return "reply";
}

/** Read only the card heads. A read group can have a separate card for each compact read. */
function heading(step: Step) {
	const counts = new Map<string, number>();
	let thoughts = 0;
	let thinkingMs = 0;
	let attachedMs: number | undefined;
	let failed = 0;
	let warning = false;
	let exit: number | undefined;
	let live = false;
	let earliest = Infinity;
	let latest = -Infinity;
	let longest = 0;
	let added = 0;
	let removed = 0;
	let intent = "";
	let fallback = "";
	for (const block of step.blocks) {
		if (block.usage) continue;
		const duration = block.requestDuration?.();
		if (duration !== undefined) attachedMs = (attachedMs ?? 0) + duration;
		const root = block.native()[0]!;
		if (root.props().role === "omp.assistant") {
			for (const child of root.children()) {
				const props = child.props();
				if (props.hidden) continue;
				thoughts++;
				if ("took" in props && typeof props.took === "number") thinkingMs += props.took;
			}
			continue;
		}
		for (const node of root.kind === "tool" ? block.native() : root.children()) {
			if (node.kind !== "tool") continue;
			const tool = toolProps(node);
			if (tool.hidden) continue;
			const label = line(tool.title) || tool.name;
			counts.set(label, (counts.get(label) ?? 0) + 1);
			intent ||= line(tool.intent);
			fallback ||= `${label} ${line(tool.target ?? tool.command)}`.trim();
			// Calls may overlap. Without start times (e.g. replay), only the longest duration is known.
			const took = tool.took ?? tool.age ?? 0;
			longest = Math.max(longest, took);
			const start = tool.term?.startedAt;
			if (start !== undefined) {
				earliest = Math.min(earliest, start);
				latest = Math.max(latest, start + took);
			}
			live ||= tool.status === "pending" || tool.status === "running";
			if (tool.status === "error" || tool.tone === "error" || tool.exit) {
				failed++;
				if (tool.exit) exit = tool.exit;
			} else if (tool.tone === "warning") warning = true;
			const changes = tool.term?.lineChanges;
			if (changes) {
				added += changes.added;
				removed += changes.removed;
			} else if (block.stepChangeFor !== undefined) {
				// Shell and eval report overwrites as edits. Only their write cards are creations.
				added += tool.term?.writtenLines ?? 0;
			}
		}
	}
	const activity: TspSpan[] = [];
	const add = (text: string, style = "muted"): void => {
		if (activity.length) activity.push({ s: "dim", t: " · " });
		activity.push({ s: style, t: text.replaceAll(" ", "\u00a0") });
	};
	if (failed) add(failed > 1 ? `${failed} failed` : exit ? `exit ${exit}` : "failed", "error");
	else if (warning) add("warning", "warning");
	for (const [label, count] of counts) add(count > 1 ? `${label} ×${count}` : label);
	if (thoughts) add(`${thoughts} ${thoughts === 1 ? "thought" : "thoughts"}`);
	const diff: TspSpan[] = [];
	if (added) diff.push({ s: "ins", t: `+${added}` });
	if (removed) diff.push({ s: "del", t: `${added ? "\u00a0" : ""}−${removed}` });
	const caption = step.usage?.caption();
	// Both standalone and attached request times already include thinking.
	const request = step.usage?.request;
	const duration = request?.durationMs ?? attachedMs ?? thinkingMs;
	// A streaming provider can run tools inside the response interval.
	const overlap =
		request?.timestamp !== undefined && request.durationMs !== undefined
			? Math.max(0, Math.min(latest, request.timestamp + duration) - Math.max(earliest, request.timestamp))
			: 0;
	const elapsed = duration + Math.max(longest, latest - earliest) - overlap;
	return { summary: caption || intent || fallback, caption, activity, diff, elapsed, live, failed, warning };
}

function members(step: Step): JSXNode {
	return step.blocks.map(block => {
		if (block.usage) return null;
		const nodes = block.native();
		if (block !== step.reveal) return nodes;
		// A newly mounted card needs a plain reveal. A numbered request only scrolls on change.
		const card = nodes[0]!;
		const initial = untrack(card.reveal);
		const revealed = derivedNode(card, props => props, {
			reveal: () => {
				const next = card.reveal();
				if (typeof next === "object" && (typeof initial !== "object" || next.n !== initial.n)) return next;
				return "nearest";
			},
		});
		return nodes.length === 1 ? revealed : nodes.with(0, revealed);
	});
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
					if (event.key) return;
					override.set(folded);
					const current = step.peek();
					if (folded && current.reveal) step.set({ ...current, reveal: undefined });
				}}
				tone={() => (head().failed ? "error" : head().warning ? "warning" : undefined)}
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
									spans={[{ s: "muted", t: head().elapsed ? formatDuration(head().elapsed) : "" }]}
								/>
							)
						}
					</row>
				</row>
				{() => !collapsed() && members(step())}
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
	#parked: Map<TranscriptBlock, Section> | undefined;

	readonly #kind: (block: TranscriptBlock) => StepKind;

	constructor(kind: (block: TranscriptBlock) => StepKind) {
		this.#kind = kind;
		// Keep each step independently settled. Only adjacent folded headings share tighter spacing.
		installNativeStylesheet(
			"omp-steps",
			`[data-role="omp.step"].collapsed + [data-role="omp.step"].collapsed { margin-top: -0.75em; }
			[data-role="omp.step"] > .sf-section-head > .sf-head { flex: 1; min-width: 0; }`,
		);
	}

	/** Tern remembers evicted sections by node identity, even across agent focus changes. */
	park(except: ReadonlySet<TranscriptBlock>): void {
		for (const [lead, run] of this.#shown) {
			if (!lead.head && !except.has(lead)) continue;
			this.#shown.delete(lead);
			run.dispose();
		}
		this.#parked = this.#shown;
		this.#shown = new Map();
	}

	unpark(): void {
		if (!this.#parked) return;
		this.clear();
		this.#shown = this.#parked;
		this.#parked = undefined;
	}

	dropParked(): void {
		if (!this.#parked) return;
		for (const run of this.#parked.values()) run.dispose();
		this.#parked = undefined;
	}

	clear(): void {
		for (const run of this.#shown.values()) run.dispose();
		this.#shown.clear();
	}

	/** Look up the member only on an explicit reveal. Leave an already open tail on automatic folding. */
	reveal(block: TranscriptBlock): Section | undefined {
		for (const [lead, run] of this.#shown) {
			if (!run.step.peek().blocks.includes(block)) continue;
			const props = run.node.props();
			const folded = "collapsed" in props && props.collapsed;
			// A settled section is republished in full, even when the card was already visible.
			if (folded || run.settled) run.step.set({ ...run.step.peek(), reveal: block });
			if (folded) this.#folds.get(lead)!.set(false);
			return run;
		}
		return undefined;
	}

	project(blocks: readonly TranscriptBlock[]): readonly TranscriptBlock[] {
		const next = new Map<TranscriptBlock, Section>();
		const out: TranscriptBlock[] = [];
		// Read-only requests extend the open group in place, leaving their empty replies after it.
		let readTail = blocks.length;
		while (readTail > 0) {
			const reply = blocks[readTail - 1]!;
			if (reply.usage || this.#kind(reply) !== "reply" || reply.native()[0]!.children().length) break;
			readTail--;
		}
		let start = 0;
		let tools = false;
		const ownsChange = (id: string, end: number) => {
			for (let i = end - 1; i >= start; i--) if (blocks[i]!.stepCallId === id) return true;
			return false;
		};
		const flush = (end: number, usage?: StepUsage): void => {
			if (tools) {
				const lead = blocks[start]!;
				const last = blocks[end - 1]!;
				const tail =
					end === blocks.length ||
					(end === readTail && !isSettled(last.node) && last.native()[0]?.props().role === "omp.tool.read");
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
				if (!tail && !run!.settled && run!.step.peek().blocks.every(block => isSettled(block.node))) {
					run!.settled = true;
					settle(run!.node);
				}
				next.set(lead, run!);
				out.push(run!);
			} else {
				for (let i = start; i < end; i++) out.push(blocks[i]!);
			}
			tools = false;
		};
		for (let i = 0; i < blocks.length; i++) {
			const block = blocks[i]!;
			const type = block.usage ? undefined : this.#kind(block);
			if (type === "tool") {
				// A late background result can arrive during an unrelated request, even without a usage row.
				if (block.stepChangeFor !== undefined && !ownsChange(block.stepChangeFor, i)) {
					flush(i);
					start = i;
					tools = true;
					while (blocks[i + 1]?.stepChangeFor === block.stepChangeFor && this.#kind(blocks[i + 1]!) === "tool")
						i++;
					flush(i + 1);
					start = i + 1;
					continue;
				}
				tools = true;
			} else if (type === "reply") {
				if (tools) {
					flush(i);
					start = i;
				}
			} else {
				if (block.usage) {
					// Live execution can append file cards after usage; replay puts them before it.
					// Only cross the boundary for results of calls in this same step.
					const boundary = i;
					while (tools && blocks[i + 1]?.stepChangeFor !== undefined) {
						const change = blocks[i + 1]!;
						if (!ownsChange(change.stepChangeFor!, boundary) || this.#kind(change) !== "tool") break;
						i++;
					}
					flush(i + 1, block.usage);
				} else {
					flush(i);
					out.push(block);
				}
				start = i + 1;
			}
		}
		flush(blocks.length);
		for (const [lead, run] of this.#shown) if (!next.has(lead)) run.dispose();
		this.#shown = next;
		return out;
	}
}
