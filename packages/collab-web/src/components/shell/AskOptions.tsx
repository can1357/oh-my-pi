import type { CollabUiRequest } from "@oh-my-pi/pi-wire";
import type { ReactNode } from "react";

/** A select ask's options as answer buttons; shared by the collab composer and the browser-relay panel. */
export function AskOptions(props: {
	request: Extract<CollabUiRequest, { kind: "select" }>;
	onPick(label: string): void;
}): ReactNode {
	const { request } = props;
	// `markableCount` and `initialIndex` follow the terminal selector: only the leading `markableCount` rows
	// get a marker (the rest are actions such as Other or Next), and a radio fills the row the host opened
	// the cursor on. A select without `selectionMarker` still draws `○` on every row, unlike the terminal.
	const markable = request.markableCount ?? request.options.length;
	return (
		<div className="sh-ask-options">
			{request.options.map((option, index) => {
				const label = typeof option === "string" ? option : option.label;
				const marked = index < markable;
				const isCheckbox = marked && request.selectionMarker === "checkbox";
				const checked =
					marked &&
					(request.selectionMarker === "radio"
						? index === (request.initialIndex ?? 0)
						: (request.checkedIndices?.includes(index) ?? false));
				return (
					<button
						key={`${request.reqId}-${index}-${label}`}
						type="button"
						className={`sh-ask-option${checked ? " sh-ask-option-checked" : ""}`}
						aria-pressed={isCheckbox ? checked : undefined}
						onClick={() => props.onPick(label)}
					>
						<span className="sh-ask-option-marker" aria-hidden="true">
							{marked && (request.selectionMarker === "checkbox" ? (checked ? "☑" : "☐") : checked ? "◉" : "○")}
						</span>
						<span className="sh-ask-option-copy">
							<span className="sh-ask-option-label">{label}</span>
							{typeof option !== "string" && option.description && (
								<span className="sh-ask-option-description">{option.description}</span>
							)}
						</span>
					</button>
				);
			})}
		</div>
	);
}
