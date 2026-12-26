/** Why an idle compaction ran, for the transcript divider rather than provider replay. */
export interface IdleCompactionInfo {
	readonly trigger: "idle-timer" | "cold-resume" | "model-switch";
	readonly fallbackFrom?: string;
}
