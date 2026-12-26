/** What `omp gc --subagent-output` leaves of a tool result; shared by the terminal and web cards. */

const EXPIRED_OUTPUT = "[Output expired: omp gc removed this old subagent tool output and kept only its end";

/** The text block `omp gc --subagent-output` puts before the kept end of a result; `logs` name its saved output. */
export function formatExpiredOutputNotice(logs: readonly string[]): string {
	return `${EXPIRED_OUTPUT}${logs.length > 0 ? `. Logs it referred to: ${logs.join(", ")}` : ""}]`;
}

/** Whether a result's `content` starts with {@link formatExpiredOutputNotice} as a block of its own, then the kept end. */
export function isExpiredOutput([notice, end]: readonly { type: string; text?: string }[]): boolean {
	const text = notice?.type === "text" ? notice.text : undefined;
	return end?.type === "text" && !!text?.startsWith(EXPIRED_OUTPUT) && text.endsWith("]") && !text.includes("\n");
}
