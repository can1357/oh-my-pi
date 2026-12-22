import { publicationIds } from "./side-publication";
import { expectedSideReset } from "./side-lifecycle";
import { setupOwners, setupProduct, setupPossible } from "./setup-cancel-observation";
import type { State, Event, Item, Fate } from "./refusal-hold-model";
type Reset = Extract<Event, { type: "transcript-reset" }>;
const base = (f: Fate) => (f.tag === "reserved" ? f.from : f.tag === "vanished" || f.tag === "spent" ? null : f);
function idlePrepared(s: State, f: ReturnType<typeof base>): boolean {
	if (!f || f.tag === "history" || (f.custody.type !== "claim" && f.custody.type !== "delivery")) return false;
	const owner = f.custody.owner;
	return s.continuations.some(c => c.status === "preparing" && c.id === owner);
}
export type ResetDisposition =
	| "terminal"
	| "untouched"
	| "abort"
	| "history"
	| "preserve"
	| "snapshot"
	| "keep"
	| "park"
	| "drop";
// This selector interprets reset source contracts, not applyReset or writer evidence.
export function resetDisposition(s: State, e: Reset, i: Item): ResetDisposition {
	if (publicationIds(e).includes(i.id)) return "history";
	const f = base(i.fate);
	if (!f) return "terminal";
	if (!e.rollback && f.tag !== "history" && f.custody.type === "provider-mode") return "drop";
	const side = s.sides.find(op => op.roundPhase !== "finished" && op.owner === i.id);
	if (side) return expectedSideReset(s, e, side) === "cancel" ? "abort" : "untouched";
	if (f.tag !== "history" && ["cancelled-setup", "possibly-cancelled-setup"].includes(f.phase)) return "preserve";
	if (setupProduct(s, e, i)) return "drop";
	if (setupOwners(s, e).includes(i.id)) return "abort";
	if (setupPossible(s, e, i.id)) return "abort";
	if (
		f.tag !== "history" &&
		f.custody.type === "entered" &&
		(f.triggerTurn || f.triggerTurn === false) &&
		i.source === "custom-message" &&
		f.setupGuard?.some(g => g === "S-wait" || g === "S-direct") &&
		!(
			e.kind === "new" ||
			(e.kind === "switch" && !e.rollback) ||
			e.kind === "rewind" ||
			e.kind === "conversation" ||
			e.kind === "dispose"
		)
	)
		return "preserve";
	const reservedRequest = i.fate.tag === "reserved" ? i.fate.request : null;
	const run = s.run,
		live = !!run && (e.kind === "branch" || e.kind === "navigate-tree"),
		owned =
			!!run &&
			((i.fate.tag === "reserved" && s.requests.some(r => r.id === reservedRequest && r.runId === run.id)) ||
				(f.tag !== "history" && "runId" in f.custody && f.custody.runId === run.id) ||
				[...run.roots, ...run.controls, ...run.prepared, ...run.boundary].includes(i.id));
	if (!e.rollback && s.sides.some(op => op.owner === i.id && op.roundPhase !== "finished")) return "abort";
	if (e.rollback && idlePrepared(s, f)) return "abort";
	if (e.rollback)
		return owned ||
			(!!i.provenance &&
				!!run &&
				[...run.roots, ...run.controls, ...run.authority.map(a => a.id)].includes(i.provenance.owner)) ||
			s.sides.some(op => op.owner === i.id && op.roundPhase !== "finished")
			? "abort"
			: "untouched";
	if (i.provenance && !i.deliveries) {
		const owner = s.items.find(x => x.id === i.provenance!.owner);
		if (owner && owner.id !== i.id && resetDisposition(s, e, owner) === "drop") return "drop";
	}
	const switches = e.kind === "new" || e.kind === "switch";
	if (f.tag === "history" && f.parked) {
		if (e.kind === "dispose" || (switches && !s.session.files[f.parked.file])) return "drop";
		return e.history.includes(i.id) && f.parked.id === (e.sessionId ?? s.session.id) ? "history" : "untouched";
	}
	if (e.history.includes(i.id)) return "history";
	if (f.tag !== "history") {
		const c = f.custody,
			irc =
				c.type === "irc-held" ||
				(c.type === "queue" && ["interrupt", "aside", "idleWake", "deferredWake"].includes(c.queue));
		if (
			(["branch", "navigate-tree", "btw"].includes(e.kind) && irc) ||
			(e.kind === "navigate-tree" && c.type === "queue" && c.queue === "nextTurn") ||
			(["rewind", "conversation"].includes(e.kind) && c.type === "queue" && c.queue === "yield") ||
			(e.kind === "conversation" && irc && !(c.type === "queue" && c.queue === "idleWake"))
		)
			return "preserve";
	}
	if (
		live &&
		f.tag === "history" &&
		i.fate.tag !== "reserved" &&
		(run!.context?.includes(i.id) || s.conversation.runs.find(r => r.id === run!.id)?.chain.includes(i.id))
	)
		return "snapshot";
	if (
		live &&
		((f.tag !== "history" && owned) ||
			(i.fate.tag === "reserved" && owned) ||
			s.queues.steer.includes(i.id) ||
			s.queues.followUp.includes(i.id))
	)
		return "preserve";
	if (e.keep.includes(i.id)) return "keep";
	if (
		switches &&
		f.tag === "history" &&
		!i.carriedCount &&
		(f.hold !== null || f.withdrawal !== null) &&
		s.session.file &&
		s.session.files[s.session.file]
	)
		return "park";
	return "drop";
}
export function resetMayAffect(
	s: State,
	e: Reset,
	i: Item,
	change: "held" | "recorded" | "gone" | "spent" | "custody",
): boolean {
	const d = resetDisposition(s, e, i);
	if (d === "terminal" || d === "untouched") return false;
	if (d === "drop")
		return (
			(change === "gone" && i.role !== "control") ||
			(change === "spent" && i.role === "control") ||
			change === "custody"
		);
	if (d === "history") return change === "recorded" || change === "custody";
	if (d === "keep" || d === "preserve" || d === "snapshot" || d === "park") return change === "custody";
	const f = base(i.fate),
		run = s.run,
		side = s.sides.some(op => op.owner === i.id && op.roundPhase !== "finished");
	if (!run && side)
		return (
			change === "custody" ||
			(change === "spent" && (i.role === "side" || i.role === "control")) ||
			(change === "gone" && !!i.provenance)
		);
	return (
		change === "custody" ||
		(change === "spent" && (i.role === "control" || i.role === "side")) ||
		(change === "recorded" &&
			!!f &&
			f.tag === "history" &&
			!!run &&
			[...run.roots, ...run.authority.map(a => a.id)].includes(i.id)) ||
		(change === "held" && i.fate.tag === "reserved" && i.fate.refusal !== null) ||
		(change === "gone" && !!i.provenance) ||
		(change === "recorded" &&
			!!f &&
			f.tag !== "history" &&
			f.hold === null &&
			!!run &&
			run.roots.includes(i.id) &&
			!f.origin)
	);
}
export function checkResetFrame(s: State, e: Event, after: State): string[] {
	if (e.type !== "transcript-reset") return [];
	for (const old of s.items) {
		const n = after.items.find(i => i.id === old.id);
		if (!n) return ["S3"];
		if (publicationIds(e).includes(old.id)) {
			if (n.fate.tag !== "history" || !n.recorded) return ["S4"];
			continue;
		}
		const d = resetDisposition(s, e, old),
			f = base(old.fate),
			g = base(n.fate);
		if (d === "terminal" || d === "untouched") {
			if (JSON.stringify(old.fate) !== JSON.stringify(n.fate)) return ["S3"];
			continue;
		}
		if (d === "drop") {
			if (n.fate.tag !== (old.role === "control" ? "spent" : "vanished")) return ["S3"];
			continue;
		}
		if (
			d === "abort" &&
			old.role === "input" &&
			s.sides.some(op => op.owner === old.id && expectedSideReset(s, e, op) === "cancel")
		) {
			if (!g || g.tag === "history" || g.phase !== "cancelled-setup") return ["S3"];
			continue;
		}
		if (d === "abort" && (n.fate.tag === "spent" || n.fate.tag === "vanished")) continue;
		if (d === "abort" && e.rollback && f && f.tag !== "history" && idlePrepared(s, f)) {
			if (!g || g.tag === "history" || g.custody.type !== "queue" || g.custody.queue !== f.origin?.queue)
				return ["S3"];
		}
		if (!f || !g) return ["S3"];
		if (d !== "abort" && (g.hold !== f.hold || old.entryGeneration !== n.entryGeneration)) return ["S3"];
		if (d === "park" && (g.tag !== "history" || g.parked?.id !== s.session.id || g.parked.file !== s.session.file))
			return ["S3"];
		if (d === "snapshot" && (g.tag !== "history" || g.snapshotRun !== s.run?.id || after.transcript.includes(old.id)))
			return ["S3"];
		if (d === "history" && g.tag !== "history") return ["S3"];
		if (d === "keep" && (g.tag === "history" || g.custody.type !== "queue")) return ["S3"];
	}
	return [];
}
