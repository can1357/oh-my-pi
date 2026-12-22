import type { PublicEntry } from "./disposal";
import type { State, Event } from "./refusal-hold-model";
export const drivenCallKinds = [
	"prompt",
	"send",
	"followUp",
	"interrupt",
	"resume",
	"retry",
	"rewind-to",
	"rewind-abort",
	"navigate",
	"branch-summary",
	"reset-context",
	"new",
	"switch",
	"branch",
	"btw",
	"steer",
	"ext",
	"dispose",
	"promptCustomMessage",
	"deliverIrcMessage",
	"runEphemeralTurn",
	"compact",
	"sendCustomMessage",
	"queueDeferredMessage",
	"generateTitle",
	"branchFromBtw",
	"navigateTree-summarize",
	"sendUserMessage",
	"yieldQueue.enqueueWithReceipt",
	"joinActiveTurn",
] as const;
export type DrivenCallKind = (typeof drivenCallKinds)[number];
export interface DrivenCall {
	call: string;
	kind: DrivenCallKind;
	open: boolean;
	publicEntry?: PublicEntry;
}
export type DrivenCallStartEvent = {
	type: "driven-call-start";
	call: string;
	kind: DrivenCallKind;
	publicEntry?: PublicEntry;
};
export function drivenCallReason(s: State, e: Event): string | undefined {
	if (e.type !== "driven-call-start") return;
	if (
		!e.call ||
		!drivenCallKinds.includes(e.kind) ||
		s.wake.calls?.some(c => c.call === e.call) ||
		s.conversation.closedCalls?.includes(e.call)
	)
		return "Driven call start needs a fresh identity and observed operation kind";
}
export function syncDrivenCalls(s: State, e: Event): void {
	if (e.type === "driven-call-start")
		(s.wake.calls ??= []).push({
			call: e.call,
			kind: e.kind,
			open: true,
			...(e.publicEntry ? { publicEntry: structuredClone(e.publicEntry) } : {}),
		});
	if (e.type === "driven-call-end") {
		const call = s.wake.calls?.find(c => c.call === e.call);
		if (call) call.open = false;
	}
}
export function expectedDrivenCalls(s: State, e: Event): DrivenCall[] | undefined {
	const before = s.wake.calls;
	if (e.type === "driven-call-start")
		return [
			...(before ?? []),
			{
				call: e.call,
				kind: e.kind,
				open: true,
				...(e.publicEntry ? { publicEntry: structuredClone(e.publicEntry) } : {}),
			},
		];
	if (e.type === "driven-call-end" && before) return before.map(c => (c.call === e.call ? { ...c, open: false } : c));
	return before;
}
