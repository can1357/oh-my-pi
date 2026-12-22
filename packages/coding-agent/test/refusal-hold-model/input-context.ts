import { activeProviderModes } from "./provider-mode";
import type { State, Event } from "./refusal-hold-model";
export function inputContextReason(s: State, e: Event): string | undefined {
	if (e.type !== "model-call-start" || e.target === "side") return;
	const history = s.run?.detached ? [...(s.run.context ?? [])] : [...s.providerHistory];
	for (const id of activeProviderModes(s)) if (!history.includes(id)) history.push(id);
	const retry = s.conversation.noStartRetry;
	if (retry && retry.run === s.run?.id && retry.next === null)
		for (const id of s.requests.find(r => r.id === retry.request)?.context ?? [])
			if (retry.ids.includes(id) && !history.includes(id)) history.push(id);
	if (s.run?.detached)
		for (const id of e.ids) {
			const i = s.items.find(i => i.id === id),
				f = i?.fate.tag === "reserved" ? i.fate.from : i?.fate;
			if (
				!i ||
				!f ||
				f.tag === "spent" ||
				f.tag === "vanished" ||
				!s.transcript.includes(id) ||
				f.hold === null ||
				i.carriedCount ||
				history.includes(id)
			)
				continue;
			const later = s.providerHistory.slice(s.providerHistory.indexOf(id) + 1).find(x => history.includes(x));
			history.splice(later ? history.indexOf(later) : history.length, 0, id);
		}
	const visible = history.filter(id => {
			const i = s.items.find(i => i.id === id),
				f = i?.fate.tag === "reserved" ? i.fate.from : i?.fate;
			return f && f.tag !== "spent" && f.tag !== "vanished" && f.hold !== null && !i!.carriedCount
				? e.ids.includes(id)
				: !e.ids.includes(id);
		}),
		expected = [...visible, ...e.ids.filter(id => !visible.includes(id))];
	if (JSON.stringify(expected) !== JSON.stringify(e.context))
		return "Main request needs its complete ordered provider input";
}
