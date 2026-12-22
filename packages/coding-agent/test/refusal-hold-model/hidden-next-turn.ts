import { abortImmediate } from "./abort-phase";
import { inspect, settle, type State, type Event, type Item, type ContentClass } from "./refusal-hold-model";
export interface HiddenRecord {
	id: string;
	content: ContentClass;
	customType: string;
	authorized: boolean;
	heldGeneration: number | null;
	status: "pending" | "taken" | "recorded" | "discarded";
	claim: string | null;
	owner: string | null;
	takenEpoch: number | null;
	restoreBlocked?: boolean;
}
export type HiddenEvent =
	| {
			type: "hidden-queue";
			id: string;
			content?: ContentClass;
			customType?: string;
			authorized?: boolean;
			accepted?: boolean;
			triggerTurn?: boolean;
	  }
	| { type: "hidden-skip" }
	| { type: "hidden-take"; items: { source: string; id: string }[]; owner?: string }
	| { type: "hidden-restore"; ids: string[]; reason: "held" | "throw" | "cancelled-setup" };
export const hiddenSetupGuard = ["P", "S-direct", "dispose", "post-prompt"] as const;
const base = (i: Item) =>
	i.fate.tag === "reserved"
		? i.fate.from
		: i.fate.tag === "history" || i.fate.tag === "spent" || i.fate.tag === "vanished"
			? null
			: i.fate;
export function hiddenReason(s: State, e: HiddenEvent): string | undefined {
	if (e.type === "hidden-queue") {
		if (e.accepted !== false && (s.hiddenNextTurn.some(r => r.id === e.id) || s.items.some(i => i.id === e.id)))
			return "Hidden source identity reused";
		return;
	}
	if (e.type === "hidden-skip") return;
	if (e.type === "hidden-take") {
		if (!e.owner && !s.hiddenScheduled) return "Ownerless hidden take needs its scheduled turn";
		const owner = e.owner ? s.items.find(i => i.id === e.owner) : undefined,
			f = owner && base(owner);
		if (
			e.owner &&
			(!owner ||
				owner.originKind !== "explicit" ||
				!f ||
				f.tag === "history" ||
				f.custody.type !== "entered" ||
				!["setup", "ready", "possibly-cancelled-setup"].includes(f.phase))
		)
			return "Hidden setup take needs its current explicit prompt";
		const pending = s.hiddenNextTurn.filter(
			r =>
				r.status === "pending" &&
				(e.owner
					? r.heldGeneration === null || r.heldGeneration <= owner!.entryGeneration
					: r.heldGeneration === null && (!s.holding || r.authorized)),
		);
		if (
			s.run ||
			!pending.length ||
			JSON.stringify(e.items.map(x => x.source)) !== JSON.stringify(pending.map(r => r.id)) ||
			new Set(e.items.map(x => x.id)).size !== e.items.length ||
			e.items.some(x => s.items.some(i => i.id === x.id))
		)
			return "Hidden claim must take the exact eligible pending group";
		return;
	}
	const selected = s.hiddenNextTurn.filter(r => r.status === "taken");
	if (
		!selected.length ||
		JSON.stringify(e.ids) !== JSON.stringify(selected.map(r => r.claim)) ||
		s.run ||
		e.ids.some(id => {
			const i = s.items.find(i => i.id === id);
			return !i || i.recorded || i.deliveries || i.fate.tag === "reserved";
		})
	)
		return "Hidden restore needs its exact untaken setup group";
}
export function applyHidden(s: State, e: HiddenEvent): void {
	if (e.type === "hidden-skip") {
		s.hiddenScheduled = false;
		return;
	}
	if (e.type === "hidden-queue") {
		if (e.accepted === false) return;
		if (e.triggerTurn !== false) s.hiddenScheduled = true;
		s.hiddenNextTurn.push({
			id: e.id,
			content: e.content ?? "custom",
			customType: e.customType ?? "session-stop-continuation",
			authorized: !!e.authorized,
			heldGeneration: s.holding && !e.authorized ? s.generation : null,
			status: "pending",
			claim: null,
			owner: null,
			takenEpoch: null,
		});
		return;
	}
	if (e.type === "hidden-restore") {
		const restored = s.hiddenNextTurn.filter(r => r.status === "taken" && r.claim && e.ids.includes(r.claim)),
			kept = restored.filter(r => !r.restoreBlocked && r.takenEpoch === s.nextTurnEpoch);
		settle(s, e.ids, { type: "drop", reason: "hidden-setup-restored" });
		for (const r of restored) {
			r.status = kept.includes(r) ? "pending" : "discarded";
			r.claim = null;
			r.owner = null;
			r.takenEpoch = null;
		}
		s.hiddenNextTurn = [...kept, ...s.hiddenNextTurn.filter(r => !kept.includes(r))];
		return;
	}
	const owner = e.owner ? s.items.find(i => i.id === e.owner) : undefined;
	if (!e.owner) s.hiddenScheduled = false;
	for (const x of e.items) {
		const source = s.hiddenNextTurn.find(r => r.id === x.source)!;
		source.status = "taken";
		source.claim = x.id;
		source.owner = e.owner ?? null;
		source.takenEpoch = s.nextTurnEpoch;
		const kind = owner ? "automatic" : s.holding ? "own" : "automatic",
			held = owner ? source.heldGeneration : null;
		const i: Item = {
			id: x.id,
			recordId: source.id,
			rawText: source.id,
			chipText: source.id,
			customType: source.customType,
			originKind: kind,
			role: "input",
			entryGeneration: owner?.entryGeneration ?? s.generation,
			content: source.content,
			source: source.customType === "session-stop-continuation" ? "session-stop-continuation" : "hidden-context",
			attribution: "agent",
			display: false,
			provenance: null,
			deliveries: 0,
			carriedCount: 0,
			recorded: false,
			touchedGenerations: [],
			queueStamp: null,
			peer: false,
			receipt: false,
			receiptState: "none",
			yieldOutside: false,
			skipIdle: false,
			fate: {
				tag: held !== null ? "held" : kind === "own" ? "entry" : "automatic",
				phase: "setup",
				transcript: s.transcriptGeneration,
				origin: null,
				hold: held,
				reentry: false,
				custody: { type: "entered" },
				setupGuard: hiddenSetupGuard,
			},
		};
		s.items.push(i);
	}
}
export function syncHidden(s: State, e: Event, before: State = s): void {
	if (
		(abortImmediate(before, e) && !("target" in e && e.target === "sides")) ||
		(e.type === "transcript-reset" && ["new", "switch", "rewind", "conversation", "btw", "dispose"].includes(e.kind))
	)
		s.hiddenScheduled = false;
	for (const r of s.hiddenNextTurn) {
		if (
			r.status === "taken" &&
			r.claim &&
			abortImmediate(before, e) &&
			!("target" in e && e.target === "sides") &&
			r.customType === "session-stop-continuation"
		) {
			const i = s.items.find(i => i.id === r.claim),
				f = i && base(i);
			if (f && f.tag !== "history" && f.phase === "cancelled-setup") {
				r.restoreBlocked = true;
				settle(s, [r.claim], { type: "drop", reason: "aborted-stop-continuation" });
			}
		}
		if (
			r.status === "pending" &&
			abortImmediate(before, e) &&
			!("target" in e && e.target === "sides") &&
			r.customType === "session-stop-continuation"
		)
			r.status = "discarded";
		if (
			r.status === "pending" &&
			e.type === "transcript-reset" &&
			!e.rollback &&
			!["navigate-tree", "dispose"].includes(e.kind)
		)
			r.status = "discarded";
		if (
			r.status === "pending" &&
			e.type === "refusal" &&
			e.accepted !== false &&
			!(e.source === "memory" && e.target === "side") &&
			!r.authorized
		)
			r.heldGeneration ??= s.generation;
		if (r.status === "taken" && r.claim && s.items.some(i => i.id === r.claim && i.recorded)) r.status = "recorded";
	}
}
export function hiddenClaimNeedsTake(s: State, e: Event): boolean {
	if (e.type !== "claim") return false;
	const explicit = e.ids
		.map(id => s.items.find(i => i.id === id))
		.filter((i): i is Item => !!i && i.originKind === "explicit" && inspect(i).binding);
	return (
		s.hiddenNextTurn.some(
			r =>
				r.status === "taken" &&
				!r.restoreBlocked &&
				r.claim &&
				!e.ids.includes(r.claim) &&
				(!r.owner || e.ids.includes(r.owner)),
		) ||
		(!!explicit.length &&
			s.hiddenNextTurn.some(
				r =>
					r.status === "pending" &&
					(r.heldGeneration === null || explicit.some(i => i.entryGeneration >= r.heldGeneration!)),
			))
	);
}
export function checkHidden(before: State, e: Event, after: State): string[] {
	if (e.type === "dispose-begun") {
		const expected = before.hiddenNextTurn.map(h =>
			h.status === "pending" ? { ...h, status: "discarded", restoreBlocked: true } : h,
		);
		return !after.hiddenScheduled && JSON.stringify(expected) === JSON.stringify(after.hiddenNextTurn) ? [] : ["N2"];
	}
	let scheduled = before.hiddenScheduled;
	if (e.type === "hidden-queue" && e.accepted !== false && e.triggerTurn !== false) scheduled = true;
	if (
		e.type === "hidden-skip" ||
		(e.type === "hidden-take" && !e.owner) ||
		(abortImmediate(before, e) && !("target" in e && e.target === "sides")) ||
		(e.type === "transcript-reset" && ["new", "switch", "rewind", "conversation", "btw", "dispose"].includes(e.kind))
	)
		scheduled = false;
	if (after.hiddenScheduled !== scheduled) return ["N2"];
	if (hiddenClaimNeedsTake(before, e)) return ["N2"];
	if (e.type.startsWith("hidden-")) {
		const event = e as HiddenEvent;
		if (hiddenReason(before, event)) return ["N2"];
		if (event.type === "hidden-skip" || (event.type === "hidden-queue" && event.accepted === false))
			return JSON.stringify(before.hiddenNextTurn) === JSON.stringify(after.hiddenNextTurn) &&
				before.items.length === after.items.length
				? []
				: ["N2"];
		if (event.type === "hidden-take") {
			const owner = event.owner ? before.items.find(i => i.id === event.owner) : undefined;
			for (const x of event.items) {
				const i = after.items.find(i => i.id === x.id),
					r = before.hiddenNextTurn.find(r => r.id === x.source);
				if (
					!i ||
					!r ||
					i.recordId !== r.id ||
					i.customType !== r.customType ||
					i.source !==
						(r.customType === "session-stop-continuation" ? "session-stop-continuation" : "hidden-context") ||
					i.entryGeneration !== (owner?.entryGeneration ?? before.generation) ||
					i.originKind !== (owner ? "automatic" : before.holding ? "own" : "automatic") ||
					i.recorded ||
					i.deliveries ||
					inspect(i).queueReturn !== null
				)
					return ["N2"];
			}
		}
		if (event.type === "hidden-restore") {
			const restored = before.hiddenNextTurn.filter(
					r => r.status === "taken" && r.claim && event.ids.includes(r.claim),
				),
				kept = restored.filter(r => !r.restoreBlocked && r.takenEpoch === before.nextTurnEpoch),
				expected = [...kept, ...before.hiddenNextTurn.filter(r => !kept.includes(r))].map(r =>
					restored.includes(r)
						? {
								...r,
								status: kept.includes(r) ? "pending" : "discarded",
								claim: null,
								owner: null,
								takenEpoch: null,
							}
						: r,
				);
			if (
				JSON.stringify(after.hiddenNextTurn) !== JSON.stringify(expected) ||
				event.ids.some(id => after.items.find(i => i.id === id)?.fate.tag !== "vanished")
			)
				return ["N2"];
		}
	}
	if (!e.type.startsWith("hidden-")) {
		const expected = before.hiddenNextTurn.map(r => ({
			...r,
			...(r.status === "taken" &&
			r.claim &&
			abortImmediate(before, e) &&
			!("target" in e && e.target === "sides") &&
			r.customType === "session-stop-continuation" &&
			(() => {
				const i = before.items.find(i => i.id === r.claim),
					f = i && base(i);
				return (
					!!f &&
					f.tag !== "history" &&
					f.custody.type === "entered" &&
					f.setupGuard?.some(g => g === "post-prompt" || g === "abort")
				);
			})()
				? { restoreBlocked: true }
				: {}),
			heldGeneration:
				r.status === "pending" &&
				e.type === "refusal" &&
				e.accepted !== false &&
				!(e.source === "memory" && e.target === "side") &&
				!r.authorized
					? (r.heldGeneration ?? before.generation + 1)
					: r.heldGeneration,
			status:
				r.status === "pending" &&
				abortImmediate(before, e) &&
				!("target" in e && e.target === "sides") &&
				r.customType === "session-stop-continuation"
					? "discarded"
					: r.status === "pending" &&
						  e.type === "transcript-reset" &&
						  !e.rollback &&
						  !["navigate-tree", "dispose"].includes(e.kind)
						? "discarded"
						: r.status === "taken" && r.claim && after.items.some(i => i.id === r.claim && i.recorded)
							? "recorded"
							: r.status,
		}));
		if (JSON.stringify(after.hiddenNextTurn) !== JSON.stringify(expected)) return ["N2"];
	}
	for (const r of after.hiddenNextTurn) if (r.status === "pending" && r.claim !== null) return ["N2"];
	return [];
}
