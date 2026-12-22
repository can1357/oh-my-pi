import type { State, Event } from "./refusal-hold-model";
import { baseFate } from "./authority-observation";
export function foldAdmissibility(s: State, e: Event): string[] {
	if (e.type !== "fold" || e.disposition === "observe") return [];
	if (e.disposition === "withdraw") return ["A4"];
	const items = e.ids.map(id => s.items.find(i => i.id === id)),
		idle = !s.run?.streaming,
		queue = (id: string) => {
			const i = s.items.find(i => i.id === id)!,
				f = baseFate(i.fate);
			return i.fate.tag !== "reserved" &&
				f &&
				f.tag !== "history" &&
				(f.custody.type === "queue" || f.custody.type === "claim")
				? f.custody.queue
				: null;
		};
	if (
		!items.length ||
		new Set(e.ids).size !== items.length ||
		items.some(i => !i || i.recorded || i.deliveries || i.fate.tag === "reserved" || i.fate.tag === "vanished")
	)
		return ["A4"];
	if (
		items.some(i => {
			const f = i && baseFate(i.fate);
			return f?.hold !== null && f?.hold !== undefined && !i!.carriedCount;
		})
	)
		return ["A4"];
	const all = items as NonNullable<(typeof items)[number]>[],
		custom = (i: (typeof all)[number]) => i.source === "custom-message" && i.content === "custom" && !i.provenance,
		aside = (i: (typeof all)[number]) => queue(i.id) === "aside" && !i.provenance,
		guide = (i: (typeof all)[number]) => i.source === "eval-guide" && !i.provenance && queue(i.id) === null;
	for (const i of all) {
		const f = baseFate(i.fate);
		if (!i.provenance || !(f?.tag === "derived" || (f?.tag === "history" && f.source === "derived"))) continue;
		const owner = s.items.find(x => x.id === i.provenance!.owner);
		if (!owner) return ["A4"];
		if (owner.role === "input") {
			if (!s.transcript.includes(owner.id) && !e.ids.includes(owner.id)) return ["A4"];
		} else if (
			!s.requests.some(
				r =>
					r.status === "accepted" &&
					r.transcriptGeneration === s.transcriptGeneration &&
					(owner.role === "control"
						? r.controls.includes(owner.id) || r.authority.some(a => a.id === owner.id)
						: r.target === "side" && s.sides.some(op => op.id === r.sideId && op.owner === owner.id)),
			)
		)
			return ["A4"];
	}
	let valid = false;
	switch (e.route) {
		case "idle-yield":
			valid = idle && all.some(i => queue(i.id) === "yield") && all.every(i => queue(i.id) === "yield" || guide(i));
			break;
		case "prompt-idle":
			valid = idle && all.every(i => aside(i) || queue(i.id) === "yield" || guide(i));
			break;
		case "stranded-plan":
			valid = idle && all.every(aside);
			break;
		case "dispose-irc":
			valid =
				!s.disposed &&
				!!e.call &&
				s.wake.calls?.some(c => c.call === e.call && c.kind === "dispose" && c.open) === true &&
				all.every(i => i.source === "irc-peer" && aside(i));
			break;
		case "disposed-wake":
			valid =
				s.disposed &&
				!s.disposal?.sealed &&
				idle &&
				all.every(
					i => i.source === "irc-peer" && !i.provenance && (queue(i.id) === null || queue(i.id) === "aside"),
				);
			break;
		case "stranded-interrupt":
			valid = idle && all.every(i => aside(i) && i.source !== "irc-peer");
			break;
		case "advisor-preserve":
			valid = all.every(i => i.provenance?.kind === "advisor-card");
			break;
		case "user-wake-error":
		case "user-wake-cancel":
			valid =
				idle &&
				all.length === 1 &&
				all[0].source === "user-wake" &&
				(all[0].originKind === "explicit" || all[0].attribution === "user") &&
				!all[0].provenance &&
				queue(all[0].id) === null;
			break;
		case "custom-next-turn":
			valid = idle && all.every(i => custom(i) && (queue(i.id) === null || queue(i.id) === "nextTurn"));
			break;
		case "custom-aside-plan":
		case "custom-aside-interrupt":
			valid = idle && all.every(i => custom(i) && (queue(i.id) === null || queue(i.id) === "aside"));
			break;
		case "custom-record":
			valid = idle && all.every(i => custom(i) && queue(i.id) === null);
			break;
		case "abort-stranded":
			valid =
				idle && all.every(i => s.abortStranded.includes(i.id) && ["steer", "followUp"].includes(queue(i.id) ?? ""));
			break;
		case "plan-peer":
			valid =
				idle &&
				all.every(
					i =>
						i.source === "irc-peer" &&
						i.originKind === "own" &&
						!i.provenance &&
						(queue(i.id) === null || queue(i.id) === "aside"),
				);
			break;
	}
	return valid ? [] : ["A4"];
}
