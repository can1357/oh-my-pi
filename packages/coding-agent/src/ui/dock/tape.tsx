/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The Tape (`omp.tape`, native only): the fleet over time. One lane per tray
 * item in glance order, each holding spans of what the item did — its tool
 * calls, the asks it waited on, its result, a job's lifetime — with when they
 * began and ended; a shell call's or job's span holds the programs its run
 * started (`omp.tape.cmd`). Tern draws the axis, the cursor and the inspector; omp
 * only says what happened and when (the `TrayFeed` records it).
 *
 * Mounted in a full-size modal sheet (`omp.overlay.tape`). Its actions arrive
 * on the `omp.tape` node: `fleet.tape=off` (Esc, Back), `tray.thread=<ref>`
 * (↵ on a lane, an agent or job door), `tray.retry=<ref>` and
 * `tray.allow=<ref>:once` from the inspector.
 */
import type { JSXNode } from "@oh-my-pi/pi-tui";
import type { TspFleetKind, TspFleetTarget, TspTapeCommand, TspTapeState, TspTrayStatus } from "@oh-my-pi/pi-wire";
import { trayKey } from "./tray";

/** One thing an item did, from `t0` to `t1` (open while it goes on). */
export interface TapeSpan {
	readonly t0: number;
	readonly t1: number | undefined;
	readonly state: TspTapeState;
	/** A short sentence: "Edit dialog.css". */
	readonly label: string;
	readonly target: TspFleetTarget | undefined;
	/** The tool the call ran (`read`, `bash`); undefined for a result or a job's life. */
	readonly tool: string | undefined;
	/** The programs a shell call or job ran, oldest first; undefined without a shell trace. */
	readonly commands: readonly TspTapeCommand[] | undefined;
}

/** One fleet item over time. */
export interface TapeLane {
	readonly ref: string;
	readonly name: string;
	readonly kind: TspFleetKind;
	readonly status: TspTrayStatus;
	/** `6m 08s · $0.34`, `cargo-build · bash`; empty when nothing is known. */
	readonly meta: string;
	readonly spans: readonly TapeSpan[];
}

/** What the Tape shows. */
export interface TapeView {
	/** Epoch ms its axis starts at. */
	readonly start: number;
	/** Epoch ms of the live edge. */
	readonly now: number;
	readonly lanes: readonly TapeLane[];
}

/** The `omp.tape` node for `view`; `onAction` gets each act with its value. */
export function Tape(props: {
	readonly view: () => TapeView | undefined;
	readonly onAction: (act: string, value: string) => void;
}): JSXNode {
	const onAction = (act: string, value: string | undefined): void => {
		// Tern sends `act` and `value`; a terminal synthesizing the event sends `act=value`.
		const split = value === undefined ? act.indexOf("=") : -1;
		props.onAction(split < 0 ? act : act.slice(0, split), split < 0 ? (value ?? "") : act.slice(split + 1));
	};
	return () => {
		const view = props.view();
		if (!view) return undefined;
		return (
			<col
				role="omp.tape"
				start={view.start}
				now={view.now}
				follow
				onAction={(act, event) => onAction(act, event.value)}
			>
				{view.lanes.map(lane => (
					<col
						key={trayKey(`${lane.kind}:${lane.ref}`)}
						role="omp.tape.lane"
						propRef={lane.ref}
						name={lane.name}
						kind={lane.kind}
						status={lane.status}
						{...(lane.meta ? { meta: lane.meta } : {})}
					>
						{lane.spans.map((span, index) => (
							<row
								key={`${span.t0}:${index}`}
								role="omp.tape.span"
								t0={span.t0}
								{...(span.t1 !== undefined ? { t1: span.t1 } : {})}
								state={span.state}
								label={span.label}
								{...(span.target ? { target: span.target } : {})}
								{...(span.tool ? { tool: span.tool } : {})}
							>
								{span.commands?.map((command, at) => (
									<row
										key={String(at)}
										role="omp.tape.cmd"
										t0={command.t0}
										{...(command.t1 !== undefined ? { t1: command.t1 } : {})}
										state={command.state}
										label={command.label}
										{...(command.runs ? { runs: command.runs } : {})}
									/>
								))}
							</row>
						))}
					</col>
				))}
			</col>
		);
	};
}
