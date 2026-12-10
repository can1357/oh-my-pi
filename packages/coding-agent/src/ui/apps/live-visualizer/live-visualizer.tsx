/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The realtime-call panel: the call's voice as a wave, the user's streaming
 * transcript, a quiet field inviting extra context for the call (a notice
 * line under it while one shows), then the phase (a spinner while the model
 * works) beside Mute / End call buttons.
 *
 * The card keeps the focus and drives the field itself: printable and editing
 * keys and pastes edit the draft (pasted line breaks stay in the text the call
 * receives; the field shows them as spaces; an edit past
 * `MAX_REFERENCE_LENGTH` is refused), and the submit key (Enter) hands a
 * non-blank draft to `onReference`, which empties it once added. Space
 * toggles mute while the draft is empty and types a space otherwise; Escape
 * and Ctrl+C clear a draft, and end the call when there is none; the
 * configured stop chords always end it. While a draft is pending the Mute and
 * End call buttons advertise no Space / Escape keycap.
 *
 * The terminal draws a rounded box with a two-row spectrum animated by the
 * call's frame counter (the `omp.app.live` look); natively the host animates
 * the wave meter, so the frame ticks leave the tree unchanged.
 */
import { computed, type JSXNode, type KeyEvent, type PasteEvent, type UiNode, untrack } from "@oh-my-pi/pi-tui";
import { stripControl } from "@oh-my-pi/pi-tui/text/sanitize";
import type { TspSpan } from "@oh-my-pi/pi-wire";
import "../../styles/apps/live-visualizer/look";
import { callEnergy, draftLine, type LiveCallModel, meterValue, PHASE_COLORS, PHASE_ICONS, PHASE_TONES } from "./model";
import { formatTooltipKey } from "../../keys/hints";
import { ActionButton, feedField } from "../../overlays/panels/common";
import { getKeybindings } from "../../../config/keybindings/keybindings";
import { findNode } from "../../node-tree";

export interface LiveVisualizerProps {
	readonly model: LiveCallModel;
	onStop(): void;
	onToggleMute(): void;
	/** Add the field's text to the call; false when it was not added (the draft stays). */
	onReference(text: string): boolean;
	/** Configured chords (`app.live.toggle`, Ctrl+L by default) that also end the call. */
	readonly stopKeys?: readonly string[];
}

/** Terminal facts of the call card. */
export interface LiveCardTerm {
	readonly phase: string;
	readonly frame: number;
	readonly energy: number;
}

export function LiveVisualizer(props: LiveVisualizerProps): JSXNode {
	const model = props.model;
	const energy = () => callEnergy(model.phase(), model.level());
	/** Hand a key or paste to the field's editing; true when it changed the draft or moved its caret. */
	const feed = (input: { readonly key: KeyEvent } | { readonly paste: PasteEvent }): boolean => {
		const field = findNode(root, node => node.kind === "input");
		if (!field) return false;
		// The one-line field turns pasted line breaks into spaces, one for one; the draft keeps them.
		const pasted = "paste" in input ? stripControl(input.paste.text.replace(/\r\n?/g, "\n")) : undefined;
		let edited = false;
		feedField(field, input, edit => {
			edited = true;
			model.editDraft(pasted !== undefined && edit.paste ? { ...edit, text: pasted } : edit);
		});
		return edited;
	};
	const onKey = (key: KeyEvent): boolean => {
		if (props.stopKeys?.includes(key.id)) {
			props.onStop();
			return true;
		}
		const draft = untrack(model.draft).text;
		if (key.id === "escape" || key.id === "ctrl+c") {
			if (draft === "") props.onStop();
			else model.clearDraft();
			return true;
		}
		if (getKeybindings().matches(key, "tui.input.submit")) {
			if (draft.trim() === "") return false;
			if (props.onReference(draft)) model.markAdded();
			return true;
		}
		if (key.id === "space" && draft === "") {
			props.onToggleMute();
			return true;
		}
		return feed({ key });
	};
	const onAction = (act: string): void => {
		if (act === "mute") props.onToggleMute();
		else if (act === "end") props.onStop();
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
	// While a draft is pending Space types and Escape clears it, so the buttons advertise neither key:
	// a host that fires a keycap before the card sees the key must not mute or end the call.
	const drafting = computed(() => model.draft().text !== "");
	const mute = () => (model.phase() === "muted" ? "Unmute" : "Mute");
	const actions = (): JSXNode => {
		const typing = drafting();
		return untrack(() => [
			<ActionButton
				id="mute"
				label={mute}
				title={() => (typing ? mute() : `${mute()}  ${formatTooltipKey("space")}`)}
				keys={typing ? undefined : ["space"]}
			/>,
			<ActionButton
				id="end"
				label="End call"
				title={typing ? "End call" : "End call  esc"}
				tone="error"
				keys={typing ? undefined : ["escape"]}
			/>,
		]);
	};
	const root = (
		<card
			role="omp.app.live"
			tone={() => PHASE_TONES[model.phase()]}
			term={() => ({ phase: model.phase(), frame: model.frame(), energy: energy() }) satisfies LiveCardTerm}
			onKey={onKey}
			onPaste={paste => {
				feed({ paste });
				return true;
			}}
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
				spans={() => [{ s: "accent", t: model.transcript() }] satisfies TspSpan[]}
				wrap="none"
				truncate="start"
				hidden={() => model.transcript() === ""}
			/>
			<input
				key="context"
				role="omp.app.live.context"
				prompt={[{ s: "dim", t: "› " }] satisfies TspSpan[]}
				placeholder="Paste links, code or extra context"
				text={() => draftLine(model.draft().text)}
				cursor={() => model.draft().cursor}
				sendable={false}
				onEdit={edit => model.editDraft(edit)}
			/>
			<text
				key="notice"
				role="omp.app.live.notice"
				spans={() => {
					const notice = model.notice();
					return [{ s: notice?.warning ? "warning" : "dim", t: notice?.text ?? "" }] satisfies TspSpan[];
				}}
				wrap="none"
				truncate="end"
				hidden={() => model.notice() === undefined}
			/>
			<row key="actions" role="omp.actions" gap="sm" align="center">
				{status}
				<spacer grow={1} />
				{actions}
			</row>
		</card>
	) as UiNode;
	return root;
}
