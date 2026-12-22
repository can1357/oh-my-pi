import type { State, Event } from "./refusal-hold-model";
export interface LoopAssistant {
	run: number;
	userInterrupted: boolean;
}
export function emittedAssistant(s: State, e: Event): LoopAssistant | undefined {
	if (!s.run) return;
	if (e.type === "reply-record") return { run: s.run.id, userInterrupted: false };
	if (e.type === "terminal-record" && e.record.role === "assistant")
		return { run: s.run.id, userInterrupted: e.record.userInterrupted === true };
	if (e.type === "refusal" && e.accepted !== false && ["run", "claim"].includes(e.target))
		return { run: s.run.id, userInterrupted: false };
}
export function syncLoopAssistant(s: State, e: Event, before: State): void {
	const next = emittedAssistant(before, e);
	if (next)
		s.conversation.loopAssistants = [...(s.conversation.loopAssistants ?? []).filter(x => x.run !== next.run), next];
}
export function checkLoopAssistant(s: State, e: Event, a: State): string[] {
	let expected = s.conversation.loopAssistants;
	const assistant =
		e.type === "reply-record" ||
		(e.type === "terminal-record" && e.record.role === "assistant") ||
		(e.type === "refusal" && e.accepted !== false && ["run", "claim"].includes(e.target));
	if (s.run && assistant)
		expected = [
			...(expected ?? []).filter(x => x.run !== s.run!.id),
			{
				run: s.run.id,
				userInterrupted:
					e.type === "terminal-record" && e.record.role === "assistant" && e.record.userInterrupted === true,
			},
		];
	return JSON.stringify(expected) === JSON.stringify(a.conversation.loopAssistants) ? [] : ["K2"];
}
