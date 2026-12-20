/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * An unfolded session family drawn in Tern as a git-style commit graph: `el`
 * rows styled by `session-graph.css`, one lane per branch in Tern's git graph
 * palette, a ringed node per session (filled for the current one) and each
 * fork's curve out of its parent's node into the lane it opens. Needs the
 * terminal to draw `el` and take program stylesheets (`styles`).
 */
import type { JSXNode } from "@oh-my-pi/pi-tui";
import { installNativeStylesheet } from "@oh-my-pi/pi-tui/native/stylesheets";
import {
	type LaneWindow,
	laneWindow,
	type SessionFamilyShape,
} from "../../../modes/view-model/overlays/session-families";
import css from "./session-graph.css" with { type: "text" };

/** Lanes the stylesheet positions: a wider graph shows those around the selected row's node. */
const GRAPH_LANES = 16;
/** Lane colors in the stylesheet (Tern's git palette), cycled left to right. */
const GRAPH_COLORS = 10;
/**
 * A row's click and double-click actions. Tern turns `select` and `activate` into events of their own
 * rather than `action` events, so the row uses names of its own.
 */
const PICK_ACT = "pick-branch";
const RESUME_ACT = "resume-branch";

/** One session of the graph, top to bottom as the list shows the family. */
export interface SessionGraphRow {
	readonly id: string;
	readonly path: string;
	readonly shape: SessionFamilyShape;
	/** A split of the family's conversation, drawn hollow and not picked; else a session to resume. */
	readonly split?: boolean;
	/** A short dashed fork off the node: branches leave here that the graph does not draw. */
	readonly stub?: boolean;
	/** What it goes by in the family: a leaf's branch, a split's closest prompt (see the picker). */
	readonly title: string;
	/** What made the session a fork; none for the family's root. */
	readonly badge?: string;
	/** Dimmed after the title: where a leaf ended, or a nested split's own first prompt. */
	readonly detail?: string;
	readonly age: string;
	readonly current: boolean;
}

export interface SessionGraphProps {
	readonly rows: () => readonly SessionGraphRow[];
	readonly selected: () => string | undefined;
	/** A click picks the session, a double-click resumes it. */
	readonly onPick: (path: string, activate: boolean) => void;
	/** Split rows take clicks too (a split is a point to go to, as in `/tree` and `/rewind`). */
	readonly pickSplits?: boolean;
}

/**
 * The lane pieces of one row in `window`: rails past it, its node with the line into and out of it, and the forks
 * it opens. Forks into lanes past the right edge draw one dashed curve cut short at it; a node left of the window
 * draws its forks into shown lanes in from the left edge. Lanes keep their colors wherever the window puts them.
 */
function laneParts(
	shape: SessionFamilyShape,
	current: boolean,
	split: boolean,
	stub: boolean,
	window: LaneWindow,
): JSXNode[] {
	const node = shape.cells.indexOf("node");
	const color = (lane: number): string => `c${lane % GRAPH_COLORS}`;
	const shown = (lane: number): boolean => lane >= window.start && lane < window.end;
	const at = node - window.start;
	const parts: JSXNode[] = [];
	let cut = false;
	shape.cells.forEach((cell, lane) => {
		if (cell === "rail" || cell === "cross") {
			if (shown(lane))
				parts.push(<el key={`bar${lane}`} tag="div" class={`sg-bar l${lane - window.start} ${color(lane)}`} />);
		} else if (cell === "tee" || cell === "corner") {
			if (lane >= window.end) cut = true;
			else if (shown(node))
				parts.push(<el key={`fork${lane}`} tag="div" class={`sg-fork l${at} w${lane - node} ${color(lane)}`} />);
			else if (shown(lane))
				parts.push(
					<el key={`fork${lane}`} tag="div" class={`sg-fork edge w${lane - window.start + 1} ${color(lane)}`} />,
				);
		}
	});
	if (!shown(node)) return parts;
	if (cut && window.end - 1 > node)
		parts.push(
			<el key="cut" tag="div" class={`sg-fork stub l${at} w${window.end - 1 - node} ${color(window.end)}`} />,
		);
	if (stub && shown(node + 1))
		parts.push(<el key="stub" tag="div" class={`sg-fork stub l${at} w1 ${color(node + 1)}`} />);
	if (shape.top) parts.push(<el key="top" tag="div" class={`sg-top l${at} ${color(node)}`} />);
	if (shape.below[node]) parts.push(<el key="bot" tag="div" class={`sg-bot l${at} ${color(node)}`} />);
	parts.push(
		<el
			key="node"
			tag="div"
			class={`sg-node l${at} ${color(node)}${current ? " cur" : ""}${split ? " split" : ""}`}
		/>,
	);
	return parts;
}

export function SessionGraph(props: SessionGraphProps): JSXNode {
	installNativeStylesheet("omp-session-graph", css);
	return (
		<el key="graph-rows" tag="div" class="sg" role="omp.picker.sessions.graph">
			{() => {
				const rows = props.rows();
				const selected = props.selected();
				const focus = rows.find(row => row.path === selected)?.shape.cells.indexOf("node") ?? 0;
				const window = laneWindow(
					Math.max(1, ...rows.map(row => row.shape.cells.length + (row.stub ? 1 : 0))),
					Math.max(0, focus),
					GRAPH_LANES,
				);
				const lanes = window.end - window.start;
				return rows.map(row => {
					const node = row.shape.cells.indexOf("node");
					return (
						<el
							key={`session-${row.id}`}
							tag="div"
							class={`sg-row c${node % GRAPH_COLORS}${row.split ? " split" : ""}${row.split && props.pickSplits ? " pick" : ""}${row.path === selected ? " sel" : ""}`}
							title={row.detail ? `${row.title} · ${row.detail}` : row.title}
							{...(row.split && !props.pickSplits
								? {}
								: {
										actions: { click: PICK_ACT, dblclick: RESUME_ACT },
										onAction: (act: string) => {
											if (act === PICK_ACT || act === RESUME_ACT) props.onPick(row.path, act === RESUME_ACT);
										},
									})}
						>
							<el key="lanes" tag="div" class={`sg-lanes n${lanes}`}>
								{laneParts(row.shape, row.current, row.split === true, row.stub === true, window)}
							</el>
							{row.badge ? <el key="badge" tag="span" class="sg-badge" text={row.badge} /> : null}
							<el key="sum" tag="span" class="sg-sum">
								<el key="name" tag="span" class="sg-name" text={row.title} />
								{row.detail ? <el key="last" tag="span" class="sg-last" text={row.detail} /> : null}
							</el>
							<el key="when" tag="span" class="sg-when" text={row.age} />
						</el>
					);
				});
			}}
		</el>
	);
}
