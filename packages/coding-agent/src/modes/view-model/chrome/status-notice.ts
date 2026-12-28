/**
 * What the operator needs from a status. Callers describe the outcome, never
 * the host, icon, lifetime or widget. Unclassified output must remain readable.
 */
export interface ShowStatusOptions {
	/** State is visible elsewhere; receipts confirm invisible effects; hints need immediate attention. */
	kind?: "state" | "receipt" | "hint" | "result";
	/** Dim the ANSI transcript line (default true). */
	dim?: boolean;
	/** Offer a follow-up such as Undo. */
	action?: StatusNoticeAction;
	/** Replace this progress line while it is still live and only notices follow it. */
	key?: string;
	/** Withdraw a temporary progress line when its operation settles. */
	until?: Promise<unknown>;
	/** Allow adjacent status lines to replace each other, never a pending action. */
	collapse?: boolean;
}

/** Shared intents for producers that need more than a readable command result. */
export const feedback = {
	state: { kind: "state" },
	receipt: { kind: "receipt" },
	hint: { kind: "hint" },
} satisfies Record<string, ShowStatusOptions>;

/** Report changing housekeeping details in place; a badge alone doesn't identify the target or tools. */
export function noticeFeedback(source: string | undefined): ShowStatusOptions | undefined {
	switch (source) {
		case "toolCommands":
		case "prewalk":
		case "precise":
		case "task":
			return { key: source };
		case "plan-yolo":
			return feedback.receipt;
	}
}

/** The native counterpart of an ANSI transcript line. */
export type StatusDelivery = "terminal" | "inline" | "success" | "info";

/** Only a short receipt, time-sensitive hint or interactive action warrants a popup. */
export function statusDelivery(message: string, options?: ShowStatusOptions): StatusDelivery {
	if (options?.action) return "success";
	if (options?.kind === "state") return "terminal";
	if (message.includes("\n")) return "inline";
	if (options?.kind === "receipt") return "success";
	if (options?.kind === "hint") return "info";
	return "inline";
}

/** A button on a notice's native toast (the Undo after a rewind). */
export interface StatusNoticeAction {
	/** The toast's action name (`undo`). */
	readonly act: string;
	/** The button's text. */
	readonly label: string;
	/** Runs when the button is clicked. */
	readonly run: () => void;
}
