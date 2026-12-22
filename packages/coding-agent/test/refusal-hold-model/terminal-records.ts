import { describedOutput } from "./saved-record";
import type { State, Event } from "./refusal-hold-model";
import type { OutputRecord } from "./conversation-records";
export type TerminalRecord =
	| {
			id: string;
			request?: string;
			role: "assistant";
			outcome: "aborted" | "error" | "length";
			text: boolean;
			meaningful: boolean;
			userInterrupted?: boolean;
			requestControls?: boolean;
			strippedEmpty?: boolean;
			toolCalls?: string[];
			nonToolContent?: boolean;
	  }
	| { id: string; request?: string; role: "custom"; customType: "interrupted-thinking" };
export type TerminalEvent = { type: "terminal-record"; record: TerminalRecord };
export function terminalReason(s: State, e: Event): string | undefined {
	if (e.type !== "terminal-record") return;
	if (!s.run || s.run.refused) return "Terminal records need their current nonrefused run settlement";
	const o = e.record,
		r = o.request ? s.requests.find(r => r.id === o.request) : undefined;
	if (
		o.role === "assistant" &&
		o.userInterrupted === true &&
		(!s.abortBarrier?.userInterrupt || s.abortBarrier.runId !== s.run.id)
	)
		return "Terminal record needs a fresh identity and its owning run request";
	if (
		!o.id ||
		s.items.some(i => i.id === o.id) ||
		s.conversation.records.some(x => x.id === o.id) ||
		(o.request && (!r || r.runId !== s.run.id || r.target !== "run")) ||
		(!o.request && o.role === "assistant" && o.toolCalls?.length) ||
		(o.role === "assistant" &&
			(!["aborted", "error", "length"].includes(o.outcome) ||
				typeof o.text !== "boolean" ||
				(!!o.toolCalls?.length && typeof o.nonToolContent !== "boolean") ||
				typeof o.meaningful !== "boolean")) ||
		(o.role === "custom" && o.customType !== "interrupted-thinking")
	)
		return "Terminal record needs a fresh identity and its owning run request";
}
export function terminalOutputs(s: State, e: Event): OutputRecord[] {
	if (e.type === "record-saved" && e.record) return [describedOutput(s, e)!];
	if (e.type !== "terminal-record") return [];
	return [
		{
			...e.record,
			request: e.record.request ?? null,
			runId: e.record.request ? (s.requests.find(r => r.id === e.record.request)?.runId ?? -1) : (s.run?.id ?? -1),
		},
	];
}
