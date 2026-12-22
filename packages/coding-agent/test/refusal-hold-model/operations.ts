import { inspect, type Custody, type Item, type State } from "./refusal-hold-model";
import { isHiddenCompanion, isAuthored } from "./queue-shape";
export type AgentLane = "steer" | "followUp";
export type Scope = "full" | "pending";
export type QueueCall =
	| { type: "prioritize"; ids: string[] }
	| { type: "replace"; queue: AgentLane; keep: string[]; scope?: Scope }
	| { type: "replace-lanes"; steer: string[]; followUp: string[]; scope?: Partial<Record<AgentLane, Scope>> }
	| { type: "clear"; queue?: AgentLane; whole?: boolean; scope?: Scope }
	| { type: "clear-editor"; forInterrupt: boolean }
	| { type: "detach-undelivered" }
	| { type: "remove"; queue: AgentLane; text: string }
	| { type: "pop" }
	| { type: "drop"; targets: string[] }
	| { type: "withdraw"; target: string }
	| { type: "extract-interrupt"; userInterrupt: boolean }
	| { type: "extract-advisor" }
	| { type: "unauthorized-asides" }
	| { type: "clear-irc" }
	| { type: "clear-yield"; kind?: string }
	| { type: "mode-drop"; customType: "plan-mode-context" | "vibe-mode-context" }
	| { type: "prewalk" }
	| { type: "park"; id: string; queue: AgentLane }
	| { type: "unpark"; id: string }
	| { type: "promote"; text: string }
	| { type: "promote-forced" }
	| { type: "drop-advisor-next" };
export interface QueueEffects {
	selected: string[];
	withdrawn: string[];
	dropped: string[];
	marked: string[];
	extracted: string[];
	detached: string[];
	moved: string[];
	cancelledClaims: string[];
}
export const emptyEffects = (): QueueEffects => ({
	selected: [],
	withdrawn: [],
	dropped: [],
	marked: [],
	extracted: [],
	detached: [],
	moved: [],
	cancelledClaims: [],
});
const item = (s: State, id: string) => {
	const i = s.items.find(i => i.id === id);
	if (!i) throw Error("Unknown operation target " + id);
	return inspect(i);
};
export const hidden = (i: Item) => isHiddenCompanion(i);
export const authored = (i: Item) => isAuthored(i);
export function peek(s: State, lane: AgentLane): string[] {
	return [
		...s.items
			.map(inspect)
			.filter(i => i.custody?.type === "claim" && i.custody.queue === lane)
			.sort(
				(a, b) =>
					(a.custody as Extract<Custody, { type: "claim" }>).order -
					(b.custody as Extract<Custody, { type: "claim" }>).order,
			)
			.map(i => i.id),
		...s.queues[lane],
	];
}
function group(s: State, q: string[], target: string, requireAuthored = true): string[] {
	const index = q.indexOf(target);
	if (index < 0 || (requireAuthored && !authored(item(s, target)))) return [];
	let first = index;
	while (first > 0 && hidden(item(s, q[first - 1]))) first--;
	return q.slice(first, index + 1);
}
function deliveryCustody(s: State, id: string) {
	const i = s.items.find(i => i.id === id)!,
		f = i.fate.tag === "reserved" ? i.fate.from : i.fate;
	return f.tag !== "history" && f.tag !== "vanished" && f.tag !== "spent" ? f.custody : null;
}
function deliveryLane(s: State, id: string): AgentLane {
	const c = deliveryCustody(s, id);
	return c?.type === "live"
		? "steer"
		: c?.type === "delivery"
			? c.queue
			: item(s, id).queueReturn?.queue === "steer"
				? "steer"
				: "followUp";
}
function inFlight(s: State, live = true, unwrittenOnly = false): string[] {
	return s.items
		.filter(i => {
			const c = deliveryCustody(s, i.id);
			if (unwrittenOnly && (c?.type === "delivery" || c?.type === "live") && c.sent) return false;
			return (c?.type === "delivery" && c.member !== "held-addition") || (live && c?.type === "live");
		})
		.sort((a, b) => {
			const aa = deliveryCustody(s, a.id) as Extract<Custody, { type: "delivery" | "live" }>,
				bb = deliveryCustody(s, b.id) as typeof aa;
			return (aa.type === "live" ? 0 : 1) - (bb.type === "live" ? 0 : 1) || aa.order - bb.order;
		})
		.map(i => i.id);
}
export function selectQueueCall(s: State, call: QueueCall): QueueEffects {
	const e = emptyEffects(),
		steer = peek(s, "steer"),
		follow = peek(s, "followUp"),
		agent = [...steer, ...follow];
	const cancel = (ids: string[]) => {
		for (const id of ids) {
			const c = item(s, id).custody;
			if (c?.type === "claim" && !e.cancelledClaims.includes(c.operation)) e.cancelledClaims.push(c.operation);
		}
	};
	const replace = (lane: AgentLane, keep: string[], scope: Scope = "full") => {
		const q = lane === "steer" ? steer : follow;
		if (keep.some(id => !q.includes(id)) || new Set(keep).size !== keep.length)
			throw Error("Replacement must be an ordered subset of editable custody");
		let cursor = -1;
		for (const id of keep) {
			const n = q.indexOf(id);
			if (n <= cursor) throw Error("Replacement reverses editable survivors");
			cursor = n;
		}
		const selected = [
			...q.filter(id => !keep.includes(id)),
			...(scope === "full" ? inFlight(s, false).filter(id => deliveryLane(s, id) === lane) : []),
		];
		e.selected.push(...selected);
		e.dropped.push(...selected);
		cancel(q);
	};
	switch (call.type) {
		case "prioritize":
			e.selected = call.ids.filter((id, n, all) => s.queues.steer.includes(id) && all.indexOf(id) === n);
			e.moved = [...e.selected];
			break;
		case "replace":
			replace(call.queue, call.keep, call.scope);
			break;
		case "replace-lanes":
			replace("steer", call.steer, call.scope?.steer);
			replace("followUp", call.followUp, call.scope?.followUp);
			break;
		case "clear":
			if (call.whole) {
				e.selected = s.items
					.filter(i => {
						const c = deliveryCustody(s, i.id);
						return (
							c?.type === "delivery" ||
							c?.type === "live" ||
							c?.type === "claim" ||
							(c?.type === "queue" && ["steer", "followUp"].includes(c.queue))
						);
					})
					.map(i => i.id);
				e.dropped = [...e.selected];
				cancel(agent);
			} else
				for (const lane of call.queue ? [call.queue] : (["steer", "followUp"] as const))
					replace(lane, [], call.scope);
			break;
		case "remove": {
			const q = call.queue === "steer" ? steer : follow,
				target =
					q.find(id => authored(item(s, id)) && item(s, id).rawText === call.text) ??
					q.find(id => authored(item(s, id)) && item(s, id).chipText === call.text);
			e.selected = target ? group(s, q, target) : [];
			e.withdrawn = [...e.selected];
			if (target) cancel(q);
			break;
		}
		case "pop": {
			const q = steer.some(id => authored(item(s, id))) ? steer : follow,
				target = [...q].reverse().find(id => authored(item(s, id)));
			e.selected = target ? group(s, q, target) : [];
			e.withdrawn = [...e.selected];
			if (target) cancel(agent);
			break;
		}
		case "drop":
			e.selected = agent.filter(id => call.targets.includes(id));
			e.dropped = [...e.selected];
			if (call.targets.length) cancel(agent);
			break;
		case "withdraw": {
			const parked = s.items
					.map(inspect)
					.filter(i => i.custody?.type === "parked")
					.sort((a, b) => (a.custody as { order: number }).order - (b.custody as { order: number }).order)
					.map(i => i.id),
				q = steer.includes(call.target) ? steer : follow.includes(call.target) ? follow : parked;
			e.selected = group(s, q, call.target, false);
			e.withdrawn = [...e.selected];
			if (e.selected.length && q !== parked) cancel(q);
			break;
		}
		case "detach-undelivered":
			e.selected = inFlight(s, true, true);
			e.detached = [...e.selected];
			break;
		case "clear-editor": {
			const detached = call.forInterrupt ? inFlight(s, true, true) : [];
			e.detached = [...detached];
			for (const lane of ["steer", "followUp"] as const) {
				const all = [
						...detached.filter(id => deliveryLane(s, id) === lane),
						...(lane === "steer" ? steer : follow),
					],
					retain = new Set<string>();
				let adjacent = false;
				if (call.forInterrupt)
					for (const id of [...all].reverse()) {
						const i = item(s, id);
						if (i.content !== "developer" && i.display && !authored(i)) {
							retain.add(id);
							adjacent = true;
						} else if (adjacent && hidden(i)) retain.add(id);
						else adjacent = false;
					}
				for (const id of all) {
					e.selected.push(id);
					if (authored(item(s, id))) e.withdrawn.push(id);
					else if (call.forInterrupt ? retain.has(id) : !hidden(item(s, id))) {
						if (call.forInterrupt) e.marked.push(id);
					} else e.dropped.push(id);
				}
			}
			cancel(agent);
			break;
		}
		case "extract-interrupt":
			e.selected = agent.filter(
				id =>
					item(s, id).interruptMarked ||
					(call.userInterrupt && s.items.find(i => i.id === id)!.provenance?.kind === "advisor-card"),
			);
			e.extracted = [...e.selected];
			if (e.selected.length) cancel(agent);
			break;
		case "extract-advisor":
			e.selected = agent.filter(id => s.items.find(i => i.id === id)!.provenance?.kind === "advisor-card");
			e.extracted = [...e.selected];
			if (e.selected.length) cancel(agent);
			break;
		case "unauthorized-asides":
			e.selected = s.queues.aside.filter(
				id => item(s, id).custody?.type === "queue" && item(s, id).authority === "none",
			);
			e.moved = [...e.selected];
			break;
		case "clear-irc":
			e.selected = s.items
				.map(inspect)
				.filter(
					i =>
						i.custody?.type === "irc-held" ||
						(i.custody?.type === "queue" && ["interrupt", "aside"].includes(i.custody.queue)),
				)
				.map(i => i.id);
			e.dropped = [...e.selected];
			break;
		case "clear-yield":
			e.selected = s.queues.yield.filter(id => !call.kind || item(s, id).queueKind === call.kind);
			e.dropped = [...e.selected];
			break;
		case "mode-drop":
			e.selected = [
				...agent,
				...s.queues.nextTurn,
				...s.items
					.filter(i => {
						const f = i.fate.tag === "reserved" ? i.fate.from : i.fate;
						return (
							f.tag !== "history" &&
							f.tag !== "spent" &&
							f.tag !== "vanished" &&
							f.custody.type === "provider-mode"
						);
					})
					.map(i => i.id),
			].filter(id => item(s, id).customType === call.customType);
			e.dropped = [...e.selected];
			if (e.selected.some(id => agent.includes(id))) cancel(agent);
			break;
		case "prewalk":
			e.selected = steer.filter(id => item(s, id).queueKind === "prewalk");
			e.dropped = [...e.selected];
			if (e.selected.length) cancel(steer);
			break;
		case "park":
			e.selected = call.queue === "steer" ? steer : follow;
			e.extracted = [...e.selected];
			if (e.selected.length) cancel(agent);
			break;
		case "unpark":
			e.selected = s.items
				.map(inspect)
				.filter(i => i.custody?.type === "parked" && i.custody.operation === call.id)
				.sort((a, b) => (a.custody as { order: number }).order - (b.custody as { order: number }).order)
				.map(i => i.id);
			e.moved = [...e.selected];
			if (e.selected.length) cancel(agent);
			break;
		case "drop-advisor-next":
			e.selected = s.queues.nextTurn.filter(
				id => s.items.find(i => i.id === id)!.provenance?.kind === "advisor-card",
			);
			e.dropped = [...e.selected];
			break;
		case "promote": {
			const target =
				follow.find(id => authored(item(s, id)) && item(s, id).rawText === call.text) ??
				follow.find(id => authored(item(s, id)) && item(s, id).chipText === call.text);
			e.selected = target ? group(s, follow, target) : [];
			e.moved = [...e.selected];
			if (target) cancel(follow);
			break;
		}
		case "promote-forced":
			if (!s.run?.streaming) {
				for (const id of follow) if (authored(item(s, id))) e.selected.push(...group(s, follow, id));
				e.selected = [...new Set(e.selected)];
				e.moved = [...e.selected];
				if (e.selected.length) cancel(agent);
			}
			break;
	}
	return e;
}
