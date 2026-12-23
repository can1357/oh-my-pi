/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The realtime-call panel: the call's voice as a wave, the user's streaming
 * transcript, then the phase (a spinner while the model works) beside the
 * voice model, the Mic / Speaker pickers and Mute / End call buttons.
 * Escape, Ctrl+C and the configured stop chords end the call; Space toggles
 * mute; M opens the voice model picker, I and O the microphone and speaker
 * pickers.
 *
 * The terminal draws a rounded box with a two-row spectrum animated by the
 * call's frame counter (the `omp.app.live` look); natively the host animates
 * the wave meter, so the frame ticks leave the tree unchanged.
 */
import type { JSXNode, KeyEvent } from "@oh-my-pi/pi-tui";
import { truncateStart } from "@oh-my-pi/pi-tui/text/width";
import type { TspSpan } from "@oh-my-pi/pi-wire";
import { formatTooltipKey } from "../../keys/hints";
import { ActionButton, IconButton, QuietButton } from "../../overlays/panels/common";
import "../../styles/apps/live-visualizer/look";
import {
	callEnergy,
	type LiveCallModel,
	LIVE_DEVICE_ICONS,
	meterValue,
	PHASE_COLORS,
	PHASE_ICONS,
	PHASE_TONES,
} from "./model";

/** The native caption's newest cells: about five lines on a phone, so a long turn never pushes the call's buttons away. */
const CAPTION_CELLS = 180;

export interface LiveVisualizerProps {
	readonly model: LiveCallModel;
	onStop(): void;
	onToggleMute(): void;
	/** Open the microphone (`input`) or speaker (`output`) picker. */
	onPickDevice(kind: "input" | "output"): void;
	/** Open the voice model picker. */
	onPickModel(): void;
	/** Configured chords (`app.live.toggle`, Ctrl+L by default) that also end the call. */
	readonly stopKeys?: readonly string[];
}

/** Terminal facts of the call card. */
export interface LiveCardTerm {
	readonly phase: string;
	readonly frame: number;
	readonly energy: number;
	readonly model: string;
	/** The whole caption; the painter cuts it to the box. */
	readonly transcript: string;
}

export function LiveVisualizer(props: LiveVisualizerProps): JSXNode {
	const model = props.model;
	const energy = () => callEnergy(model.phase(), model.level());
	const onKey = (key: KeyEvent): boolean => {
		if (key.id === "escape" || key.id === "ctrl+c" || props.stopKeys?.includes(key.id)) {
			props.onStop();
			return true;
		}
		if (key.id === "space") {
			props.onToggleMute();
			return true;
		}
		if (key.id === "i" || key.id === "o") {
			props.onPickDevice(key.id === "i" ? "input" : "output");
			return true;
		}
		if (key.id === "m") {
			props.onPickModel();
			return true;
		}
		return false;
	};
	const onAction = (act: string): void => {
		if (act === "mute") props.onToggleMute();
		else if (act === "end") props.onStop();
		else if (act === "mic") props.onPickDevice("input");
		else if (act === "speaker") props.onPickDevice("output");
		else if (act === "model") props.onPickModel();
	};
	const deviceTitle = (name: string, kind: "input" | "output", key: string): string => {
		const devices = model.devices();
		const current = devices ? ` (${kind === "input" ? devices.input : devices.output})` : "";
		return `${name}${current}  ${formatTooltipKey(key)}`;
	};
	const status = (): JSXNode => {
		const phase = model.phase();
		const color = PHASE_COLORS[phase];
		if (phase === "working") {
			return <spinner key="working" label={[{ s: color, t: phase }]} tone={PHASE_TONES[phase]} />;
		}
		return (
			<row key="phase" role="omp.app.live.phase" gap="xs" align="center">
				<text role="omp.app.live.dot" spans={[{ s: color, t: PHASE_ICONS[phase] }]} />
				<text spans={[{ s: color, t: phase }]} />
			</row>
		);
	};
	return (
		<card
			role="omp.app.live"
			tone={() => PHASE_TONES[model.phase()]}
			term={() =>
				({
					phase: model.phase(),
					frame: model.frame(),
					energy: energy(),
					model: model.voiceModel(),
					transcript: model.transcript(),
				}) satisfies LiveCardTerm
			}
			onKey={onKey}
			onAction={onAction}
		>
			<meter
				key="wave"
				role="omp.app.live.wave"
				value={() => meterValue(energy())}
				style="wave"
				size="lg"
				tone={() => PHASE_TONES[model.phase()]}
			/>
			<text
				key="transcript"
				role="omp.app.live.transcript"
				spans={() => [{ s: "accent", t: truncateStart(model.transcript(), CAPTION_CELLS) }] satisfies TspSpan[]}
				wrap="word"
				hidden={() => model.transcript() === ""}
			/>
			<row key="actions" role="omp.actions" gap="sm" align="center">
				{status}
				<spacer grow={1} />
				{() =>
					model.voiceModel() ? (
						<QuietButton
							act="model"
							icon="model"
							label={model.voiceModel()}
							title={`Switch voice model  ${formatTooltipKey("m")}`}
						/>
					) : undefined
				}
				{/* One item of the row, so a narrow pane wraps the call's controls together. */}
				<row key="controls" role="omp.app.live.controls" gap="sm" align="center">
					<IconButton
						nodeKey="mic"
						name={LIVE_DEVICE_ICONS.input}
						act="mic"
						aria="Choose microphone"
						title={() => deviceTitle("Microphone", "input", "i")}
					/>
					<IconButton
						nodeKey="speaker"
						name={LIVE_DEVICE_ICONS.output}
						act="speaker"
						aria="Choose speaker"
						title={() => deviceTitle("Speaker", "output", "o")}
					/>
					<ActionButton
						id="mute"
						label={() => (model.phase() === "muted" ? "Unmute" : "Mute")}
						title={() => `${model.phase() === "muted" ? "Unmute" : "Mute"}  ${formatTooltipKey("space")}`}
						keys={["space"]}
					/>
					<ActionButton id="end" label="End call" title="End call  esc" tone="error" keys={["escape"]} />
				</row>
			</row>
		</card>
	);
}
