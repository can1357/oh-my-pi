import type { JSXNode } from "@oh-my-pi/pi-tui";
import { jsx } from "@oh-my-pi/pi-tui/jsx-runtime";
import { SelectSheet } from "../../ui/overlays/pickers/select-sheet";

/** A bounded decision prompt shown in the editor slot before or after a panel run. */
export interface PanelConfirmationOptions {
	title: string;
	details: readonly string[];
	confirmLabel: string;
	cancelLabel: string;
	onConfirm: () => void;
	onCancel: () => void;
}

/** Review the resolved lineup or confirm synthesis of retained results. */
export function PanelConfirmation(options: PanelConfirmationOptions): JSXNode {
	return jsx("col", {
		children: [
			SelectSheet({
				title: options.title,
				items: [
					{ id: "confirm", label: options.confirmLabel },
					{ id: "cancel", label: options.cancelLabel },
				],
				confirmLabel: "Choose",
				onPick: id => (id === "confirm" ? options.onConfirm() : options.onCancel()),
				onCancel: options.onCancel,
			}),
			...options.details.map((text, index) => jsx("text", { text, tone: "muted", wrap: "word" }, `detail-${index}`)),
		],
	});
}
