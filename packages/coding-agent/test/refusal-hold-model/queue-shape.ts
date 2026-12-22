export const companionTypes = [
	"ultrathink-notice",
	"chillax-notice",
	"orchestrate-notice",
	"workflow-notice",
	"jevify-notice",
	"image-attachment-description",
	"video-attachment",
	"image-attachment",
	"audio-attachment",
] as const;
export interface QueueShape {
	content: "user" | "developer" | "custom";
	customType: string | null;
	attribution: "user" | "agent" | null;
	display: boolean;
}
// Message shape, not entry authority, decides companion grouping.
export function isHiddenCompanion(i: QueueShape): boolean {
	return (
		i.content === "custom" &&
		!i.display &&
		(i.customType === "session-agent-notice" ||
			(i.attribution === "user" && companionTypes.includes(i.customType as (typeof companionTypes)[number])))
	);
}
export function isAuthored(i: QueueShape): boolean {
	return (
		(i.content === "user" || (i.content === "custom" && i.attribution === "user" && i.display)) &&
		i.attribution !== "agent"
	);
}
