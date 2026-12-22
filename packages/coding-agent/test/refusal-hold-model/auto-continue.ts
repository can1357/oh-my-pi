import type { State, Event } from "./refusal-hold-model";
export type AutoContinueDropped = {
	type: "auto-continue-dropped";
	trigger: "compaction" | "interrupted-resume";
	stage: "scheduled" | "built";
	id?: string;
};
export function autoContinueReason(s: State, e: Event): string | undefined {
	if (e.type === "entry" && s.conversation.droppedAutoContinue?.includes(e.id))
		return "A skipped automatic continuation identity cannot later enter";
	if (e.type !== "auto-continue-dropped") return;
	if (
		!["compaction", "interrupted-resume"].includes(e.trigger) ||
		!["scheduled", "built"].includes(e.stage) ||
		(e.stage === "scheduled" && e.id !== undefined) ||
		(e.stage === "built" &&
			(!e.id || s.items.some(i => i.id === e.id) || s.conversation.droppedAutoContinue?.includes(e.id)))
	)
		return "Automatic skip must name an unentered fresh built identity or no scheduled identity";
}
export function syncAutoContinue(s: State, e: Event): void {
	if (e.type === "auto-continue-dropped" && e.stage === "built")
		(s.conversation.droppedAutoContinue ??= []).push(e.id!);
}
export function checkAutoContinue(s: State, e: Event, a: State): string[] {
	if (autoContinueReason(s, e)) return ["N1"];
	const expected =
		e.type === "auto-continue-dropped" && e.stage === "built"
			? [...(s.conversation.droppedAutoContinue ?? []), e.id!]
			: s.conversation.droppedAutoContinue;
	return JSON.stringify(expected) === JSON.stringify(a.conversation.droppedAutoContinue) ? [] : ["N1"];
}
