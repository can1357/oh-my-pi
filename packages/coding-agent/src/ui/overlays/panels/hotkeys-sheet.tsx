/** @jsxImportSource @oh-my-pi/pi-tui */
/** `/hotkeys` under a native terminal: per shortcut group a key/action table (keys as `key` spans), then Close. */
import type { JSXNode } from "@oh-my-pi/pi-tui";
import type { TspSpan } from "@oh-my-pi/pi-wire";
import type { KeybindingsManager } from "../../../config/keybindings/keybindings";
import { matchesSelectCancel } from "../../../config/keybindings/matchers";
import { type HotkeyPart, hotkeyGroups } from "../../keys/hotkeys";
import { ActionButton } from "./common";

/** A shortcut cell as spans: each key alternative a `key` span, typed tokens as code, prose dim. */
function keySpans(parts: readonly HotkeyPart[]): TspSpan[] {
	return parts.flatMap((part): TspSpan[] => {
		if ("text" in part) return [{ t: part.text, s: "dim" }];
		if ("token" in part) return [{ t: part.token, s: "code" }];
		if (part.keys.length === 0) return [{ t: "Disabled", s: "dim" }];
		return part.keys.flatMap((id, index): TspSpan[] =>
			index > 0
				? [
						{ t: " ", s: "dim" },
						{ t: id, s: "key" },
					]
				: [{ t: id, s: "key" }],
		);
	});
}

/** An action description as spans: backtick runs are code, the rest plain. */
function actionSpans(action: string): TspSpan[] {
	return action
		.split(/(`[^`]+`)/)
		.filter(piece => piece !== "")
		.map((piece): TspSpan =>
			piece.startsWith("`") && piece.endsWith("`") ? { t: piece.slice(1, -1), s: "code" } : { t: piece },
		);
}

export interface HotkeysSheetProps {
	/** The effective bindings the reference lists. */
	readonly keybindings: KeybindingsManager;
	onClose(): void;
}

export function HotkeysSheet(props: HotkeysSheetProps): JSXNode {
	return (
		<col
			gap="lg"
			onKey={key => {
				if (!matchesSelectCancel(key)) return false;
				props.onClose();
				return true;
			}}
			onAction={act => {
				if (act === "close") props.onClose();
			}}
		>
			{hotkeyGroups(props.keybindings).map((group, index) => (
				<section key={`g${index}`} head={group.title} role="omp.hotkeys.group">
					<table
						role="omp.hotkeys.table"
						cols={[
							{ id: "keys", head: "Key" },
							{ id: "action", head: "Action", grow: 1 },
						]}
						rows={group.rows.map((row, rowIndex) => ({
							id: String(rowIndex),
							cells: { keys: keySpans(row.keys), action: actionSpans(row.action) },
						}))}
					/>
				</section>
			))}
			<row key="actions" role="omp.actions" align="center" gap="sm">
				<spacer grow={1} />
				<ActionButton id="close" label="Close" title="Close  esc" keys={["escape"]} />
			</row>
		</col>
	);
}
