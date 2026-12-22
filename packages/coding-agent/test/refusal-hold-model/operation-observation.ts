import type { Item, State } from "./refusal-hold-model";
import type { QueueCall, QueueEffects, AgentLane, Scope } from "./operations";
import { isHiddenCompanion, isAuthored } from "./queue-shape";
// Independent interpreter of public API arguments. Never calls the mutator,
// inspect, peek, selectQueueCall or mutation-written touched-generation evidence.
function base(i: Item) {
	const f = i.fate;
	return f.tag === "reserved" ? f.from : f.tag === "spent" || f.tag === "vanished" ? null : f;
}
export function expectedQueueEffects(s: State, call: QueueCall): QueueEffects {
	const byId = new Map(s.items.map(i => [i.id, i])),
		get = (id: string) => byId.get(id)!;
	const place = (id: string) => {
		const i = get(id),
			f = base(i);
		return i.fate.tag !== "reserved" && f?.tag !== "history" ? f?.custody : null;
	};
	const queue = (lane: AgentLane) =>
		s.items
			.filter(i => place(i.id)?.type === "claim" && (place(i.id) as { queue: string }).queue === lane)
			.sort((a, b) => (place(a.id) as { order: number }).order - (place(b.id) as { order: number }).order)
			.map(i => i.id)
			.concat(s.queues[lane]);
	const a = queue("steer"),
		b = queue("followUp"),
		both = [...a, ...b];
	const backing = (id: string) => {
		const f = base(get(id));
		return f?.tag !== "history" ? f?.custody : null;
	};
	const flight = s.items
		.filter(i => {
			const c = backing(i.id);
			return c?.type === "live" || (c?.type === "delivery" && c.member !== "held-addition");
		})
		.sort((a, b) => {
			const x = backing(a.id)!,
				y = backing(b.id)!;
			return (
				Number(y.type === "live") -
				Number(x.type === "live") +
				(x.type === y.type ? (x as { order: number }).order - (y as { order: number }).order : 0)
			);
		})
		.map(i => i.id);
	const e: QueueEffects = {
		selected: [],
		withdrawn: [],
		dropped: [],
		marked: [],
		extracted: [],
		detached: [],
		moved: [],
		cancelledClaims: [],
	};
	function cancel(list: string[]) {
		for (const id of list) {
			const p = place(id);
			if (p?.type === "claim" && !e.cancelledClaims.includes(p.operation)) e.cancelledClaims.push(p.operation);
		}
	}
	function replace(lane: AgentLane, keep: string[], scope: Scope = "full") {
		const list = lane === "steer" ? a : b;
		const lost = list.filter(id => !keep.includes(id));
		if (scope === "full")
			for (const id of flight) {
				const f = base(get(id));
				if (
					backing(id)?.type === "delivery" &&
					f?.tag !== "history" &&
					(backing(id) as { queue?: string })?.queue === lane
				)
					lost.push(id);
			}
		e.selected.push(...lost);
		e.dropped.push(...lost);
		cancel(list);
	}
	function group(list: string[], index: number, requiresAuthor = true) {
		if (index < 0 || (requiresAuthor && !isAuthored(get(list[index])))) return [];
		let first = index;
		while (first > 0 && isHiddenCompanion(get(list[first - 1]))) first--;
		return list.slice(first, index + 1);
	}
	switch (call.type) {
		case "prioritize": {
			const seen = new Set<string>();
			for (const id of call.ids)
				if (s.queues.steer.includes(id) && !seen.has(id)) {
					seen.add(id);
					e.selected.push(id);
				}
			e.moved = [...e.selected];
			break;
		}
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
						const p = backing(i.id);
						return (
							p &&
							(p.type === "delivery" ||
								p.type === "live" ||
								p.type === "claim" ||
								(p.type === "queue" && ["steer", "followUp"].includes(p.queue)))
						);
					})
					.map(i => i.id);
				e.dropped = [...e.selected];
				cancel(both);
			} else
				for (const lane of call.queue ? [call.queue] : (["steer", "followUp"] as const))
					replace(lane, [], call.scope);
			break;
		case "remove": {
			const list = call.queue === "steer" ? a : b;
			let n = list.findIndex(id => isAuthored(get(id)) && get(id).rawText === call.text);
			if (n < 0) n = list.findIndex(id => isAuthored(get(id)) && get(id).chipText === call.text);
			e.selected = group(list, n);
			e.withdrawn = [...e.selected];
			if (n >= 0) cancel(list);
			break;
		}
		case "pop": {
			const list = a.some(id => isAuthored(get(id))) ? a : b;
			let n = list.length - 1;
			while (n >= 0 && !isAuthored(get(list[n]))) n--;
			e.selected = group(list, n);
			e.withdrawn = [...e.selected];
			if (n >= 0) cancel(both);
			break;
		}
		case "withdraw": {
			const parked = s.items
					.filter(i => place(i.id)?.type === "parked")
					.sort((x, y) => (place(x.id) as { order: number }).order - (place(y.id) as { order: number }).order)
					.map(i => i.id),
				list = a.includes(call.target) ? a : b.includes(call.target) ? b : parked;
			e.selected = group(list, list.indexOf(call.target), false);
			e.withdrawn = [...e.selected];
			if (e.selected.length && list !== parked) cancel(list);
			break;
		}
		case "drop":
			e.selected = both.filter(id => call.targets.includes(id));
			e.dropped = [...e.selected];
			if (call.targets.length) cancel(both);
			break;
		case "clear-editor": {
			e.detached = call.forInterrupt
				? flight.filter(id => {
						const c = backing(id);
						return (c?.type !== "delivery" && c?.type !== "live") || !c.sent;
					})
				: [];
			for (const lane of ["steer", "followUp"] as const) {
				const list = e.detached
					.filter(id => {
						const c = backing(id);
						return c?.type === "live" ? lane === "steer" : c?.type === "delivery" && c.queue === lane;
					})
					.concat(lane === "steer" ? a : b);
				let adjacent = false;
				const retained = new Set<string>();
				if (call.forInterrupt)
					for (let n = list.length - 1; n >= 0; n--) {
						const i = get(list[n]);
						if (i.content !== "developer" && i.display && !isAuthored(i)) {
							retained.add(i.id);
							adjacent = true;
						} else if (adjacent && isHiddenCompanion(i)) retained.add(i.id);
						else adjacent = false;
					}
				for (const id of list) {
					e.selected.push(id);
					if (isAuthored(get(id))) e.withdrawn.push(id);
					else if (call.forInterrupt ? retained.has(id) : !isHiddenCompanion(get(id))) {
						if (call.forInterrupt) e.marked.push(id);
					} else e.dropped.push(id);
				}
			}
			cancel(both);
			break;
		}
		case "extract-interrupt":
			e.selected = both.filter(id => {
				const f = base(get(id));
				return (
					f?.tag !== "history" &&
					(f?.interruptMark || (call.userInterrupt && get(id).provenance?.kind === "advisor-card"))
				);
			});
			e.extracted = [...e.selected];
			if (e.selected.length) cancel(both);
			break;
		case "extract-advisor":
			e.selected = both.filter(id => get(id).provenance?.kind === "advisor-card");
			e.extracted = [...e.selected];
			if (e.selected.length) cancel(both);
			break;
		case "detach-undelivered":
			e.selected = flight.filter(id => {
				const c = backing(id);
				return (c?.type !== "delivery" && c?.type !== "live") || !c.sent;
			});
			e.detached = [...e.selected];
			break;
		case "unauthorized-asides":
			e.selected = s.queues.aside.filter(id => {
				const i = get(id),
					f = base(i);
				return i.originKind === "automatic" && f?.tag !== "history";
			});
			e.moved = [...e.selected];
			break;
		case "clear-yield":
			e.selected = s.queues.yield.filter(id => {
				const f = base(get(id));
				return !call.kind || (f?.tag !== "history" && f?.origin?.kind === call.kind);
			});
			e.dropped = [...e.selected];
			break;
		case "clear-irc":
			e.selected = s.items
				.filter(i => {
					const p = place(i.id);
					return p?.type === "irc-held" || (p?.type === "queue" && ["interrupt", "aside"].includes(p.queue));
				})
				.map(i => i.id);
			e.dropped = [...e.selected];
			break;
		case "mode-drop":
			e.selected = both
				.concat(
					s.queues.nextTurn,
					s.items
						.filter(i => {
							const f = base(i);
							return f && f.tag !== "history" && f.custody.type === "provider-mode";
						})
						.map(i => i.id),
				)
				.filter(id => get(id).customType === call.customType);
			e.dropped = [...e.selected];
			if (e.selected.some(id => both.includes(id))) cancel(both);
			break;
		case "prewalk":
			e.selected = a.filter(id => {
				const f = base(get(id));
				return f?.tag !== "history" && f?.origin?.kind === "prewalk";
			});
			e.dropped = [...e.selected];
			if (e.selected.length) cancel(a);
			break;
		case "park":
			e.selected = call.queue === "steer" ? a : b;
			e.extracted = [...e.selected];
			if (e.selected.length) cancel(both);
			break;
		case "unpark":
			e.selected = s.items
				.filter(i => {
					const p = place(i.id);
					return p?.type === "parked" && p.operation === call.id;
				})
				.sort((x, y) => (place(x.id) as { order: number }).order - (place(y.id) as { order: number }).order)
				.map(i => i.id);
			e.moved = [...e.selected];
			if (e.selected.length) cancel(both);
			break;
		case "drop-advisor-next":
			e.selected = s.queues.nextTurn.filter(id => get(id).provenance?.kind === "advisor-card");
			e.dropped = [...e.selected];
			break;
		case "promote": {
			let n = b.findIndex(id => isAuthored(get(id)) && get(id).rawText === call.text);
			if (n < 0) n = b.findIndex(id => isAuthored(get(id)) && get(id).chipText === call.text);
			e.selected = group(b, n);
			e.moved = [...e.selected];
			if (n >= 0) cancel(b);
			break;
		}
		case "promote-forced":
			if (!s.run?.streaming) {
				const picked = new Set<string>();
				for (let n = 0; n < b.length; n++) if (isAuthored(get(b[n]))) for (const id of group(b, n)) picked.add(id);
				e.selected = b.filter(id => picked.has(id));
				e.moved = [...e.selected];
				if (e.selected.length) cancel(both);
			}
			break;
	}
	return e;
}
export function permittedQueueChanges(s: State, call: QueueCall) {
	const e = expectedQueueEffects(s, call),
		moved = new Set([...e.detached, ...e.extracted, ...e.moved, ...e.marked]);
	for (const i of s.items) {
		const f = base(i);
		if (f?.tag !== "history" && f?.custody.type === "claim" && e.cancelledClaims.includes(f.custody.operation))
			moved.add(i.id);
	}
	return { gone: new Set([...e.withdrawn, ...e.dropped]), moved, recorded: new Set<string>() };
}
