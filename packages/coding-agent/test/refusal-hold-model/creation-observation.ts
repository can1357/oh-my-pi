import { isHiddenCompanion } from "./queue-shape";
import type { State, Event, Fate } from "./refusal-hold-model";
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b),
	base = (f: Fate) => (f.tag === "reserved" ? f.from : f.tag === "spent" || f.tag === "vanished" ? null : f);
export function checkCreation(s: State, e: Event, a: State): string[] {
	if (
		(e.type === "abort" && e.target !== "sides") ||
		e.type === "run-end" ||
		e.type === "request-end" ||
		e.type === "request-stop"
	) {
		for (const id of s.run?.handedBack ?? []) {
			const old = s.items.find(i => i.id === id),
				next = a.items.find(i => i.id === id);
			if (old && !old.deliveries && (!next || next.fate.tag !== "vanished" || a.transcript.includes(id)))
				return ["N1"];
		}
	}
	for (const old of s.items) {
		const f = base(old.fate),
			next = a.items.find(i => i.id === old.id);
		if (!f || f.tag === "history" || !next) continue;
		if (
			e.type === "refusal" &&
			e.accepted !== false &&
			f.custody.type === "extracted" &&
			f.custody.operation === "detached"
		) {
			if (!same(old.fate, next.fate) || old.carriedCount !== next.carriedCount || old.recorded !== next.recorded)
				return ["N1"];
		}
		if (
			((e.type === "abort" && e.target !== "sides") || e.type === "run-end") &&
			f.unaccepted === "discard" &&
			(s.run?.roots.includes(old.id) ||
				s.run?.prepared.includes(old.id) ||
				s.requests.some(r => r.id === s.run?.pending && r.ids.includes(old.id))) &&
			next.fate.tag !== "vanished"
		)
			return ["N1"];
	}
	for (const i of s.items) {
		if (!i.provenance?.directSetup || i.recorded || i.deliveries || !s.run?.roots.includes(i.id)) continue;
		const owner = s.items.find(o => o.id === i.provenance!.owner),
			f = owner && base(owner.fate);
		if (!owner || !s.run.roots.includes(owner.id) || !f || (f.tag !== "history" && f.origin !== null)) continue;
		const refused =
			e.type === "refusal" && e.accepted !== false && (e.target === "run" || e.target === "claim") && !s.run.pending;
		const pendingRefused = i.fate.tag === "reserved" && i.fate.refusal !== null;
		const settled =
			pendingRefused &&
			(((e.type === "request-end" || e.type === "request-stop") && s.run.pending === e.request) ||
				(e.type === "run-end" && s.run.refused) ||
				(e.type === "abort" && e.target !== "sides" && s.run.refused));
		if ((refused || settled) && a.items.find(n => n.id === i.id)?.fate.tag !== "vanished") return ["N1"];
	}
	for (const old of s.items) {
		const n = a.items.find(i => i.id === old.id);
		if (!n) return ["N1"];
		for (const key of [
			"id",
			"runOwner",
			"runDerivedKind",
			"recordId",
			"rawText",
			"chipText",
			"customType",
			"originKind",
			"role",
			"entryGeneration",
			"content",
			"source",
			"attribution",
			"display",
			"provenance",
			"rollover",
		] as const)
			if (!same(old[key], n[key])) return ["N1"];
	}
	if (e.type === "model-call-start") {
		const n = a.requests.find(r => r.id === e.id);
		if (
			!n ||
			n.target !== e.target ||
			n.runId !== (e.target === "side" ? null : (s.run?.id ?? null)) ||
			!same(n.ids, e.ids) ||
			!same(n.context, e.context) ||
			!same(n.recordContext, e.recordContext) ||
			n.sideId !== e.sideId ||
			n.sessionId !== (e.target === "side" ? s.session.id : undefined) ||
			n.startedDisposed !== (e.target === "side" ? (e.startedDisposed ?? s.disposed) : undefined) ||
			n.disposeOwner !==
				(e.target === "side" && s.sides.find(o => o.id === e.sideId)?.kind === "dispose-closing"
					? s.sides.find(o => o.id === e.sideId)?.call
					: undefined) ||
			n.status !== "started" ||
			n.settled ||
			n.abortedBeforeStart ||
			n.refusalGeneration !== null ||
			n.resends ||
			n.refusalHolds.length
		)
			return ["N1"];
	}
	if (e.type === "entry") {
		const n = a.items.find(i => i.id === e.id),
			p = e.parent ? s.items.find(i => i.id === e.parent) : undefined,
			f = p && base(p.fate),
			kind = p?.originKind ?? (e.kind === "auto-continue" ? "automatic" : e.kind),
			held = p ? (f?.hold ?? null) : s.holding && kind === "automatic" && !e.yieldOutside ? s.generation : null;
		const expectedGuard = e.parent ? (f && f.tag !== "history" ? f.setupGuard : undefined) : e.setupGuard;
		if (
			(!e.parent && expectedGuard === undefined) ||
			(n &&
				base(n.fate)?.tag !== "history" &&
				!same((base(n.fate) as { setupGuard?: readonly string[] } | null)?.setupGuard, expectedGuard))
		)
			return ["N1"];
		if (
			e.parent &&
			(!p ||
				!f ||
				f.tag === "history" ||
				!["setup", "ready", "possibly-cancelled-setup"].includes(f.phase) ||
				f.custody.type !== "entered" ||
				p.fate.tag === "reserved" ||
				p.deliveries ||
				p.recorded ||
				f.transcript !== s.transcriptGeneration)
		)
			return ["N1"];
		const shape = {
			content: e.content ?? "user",
			source: e.source ?? "direct",
			attribution: e.attribution ?? null,
			display: e.display ?? e.source !== "hidden-context",
			customType: e.customType ?? (e.hiddenCompanion ? "session-agent-notice" : null),
		};
		if (
			!n ||
			n.recordId !== e.id ||
			n.originKind !== kind ||
			n.entryGeneration !== (p?.entryGeneration ?? s.generation) ||
			n.role !== (e.role ?? "input") ||
			n.content !== shape.content ||
			n.source !== shape.source ||
			n.deliveries ||
			n.carriedCount ||
			n.recorded ||
			n.rawText !== (e.rawText ?? e.id) ||
			n.chipText !== (e.chipText ?? e.rawText ?? e.id) ||
			n.attribution !== shape.attribution ||
			n.display !== shape.display ||
			n.customType !== shape.customType ||
			Object.hasOwn(n, "hiddenCompanion") ||
			isHiddenCompanion(n) !== isHiddenCompanion(shape) ||
			n.peer !== (e.peer ?? false) ||
			n.receipt !== (e.receipt ?? false) ||
			n.receiptState !== (e.receipt ? "pending" : "none") ||
			n.yieldOutside !== (e.yieldOutside ?? false) ||
			n.skipIdle !== (e.skipIdle ?? false) ||
			n.queueStamp !== null ||
			!same(n.rollover, e.rollover) ||
			!same(n.form, e.form) ||
			!same(n.touchedGenerations, p?.touchedGenerations ?? []) ||
			n.provenance !== null ||
			n.fate.tag !== (held !== null ? "held" : kind === "automatic" ? "automatic" : "entry")
		)
			return ["N1"];
		const nf = base(n.fate);
		if (
			!nf ||
			nf.tag === "history" ||
			nf.hold !== held ||
			nf.phase !== "setup" ||
			nf.custody.type !== "entered" ||
			nf.transcript !== (f?.transcript ?? s.transcriptGeneration) ||
			nf.reentry !== (f && f.tag !== "history" ? f.reentry : false) ||
			nf.triggerTurn !== e.triggerTurn
		)
			return ["N1"];
	}
	if (e.type === "derived" && typeof e.owner === "string") {
		const n = a.items.find(i => i.id === e.id),
			owner = s.items.find(i => i.id === e.owner);
		if (
			!n ||
			!owner ||
			n.recordId !== e.id ||
			n.customType !== (e.customType ?? null) ||
			n.display !== e.display ||
			n.originKind !== "automatic" ||
			n.role !== "input" ||
			n.entryGeneration !== owner.entryGeneration ||
			n.deliveries ||
			n.carriedCount ||
			n.recorded ||
			n.provenance?.owner !== owner.id ||
			n.provenance.operation !== (e.producer ?? null) ||
			n.provenance.directSetup !==
				(!e.producer &&
				owner.role === "input" &&
				owner.source === "direct" &&
				(() => {
					const f = base(owner.fate);
					return (
						!!f &&
						f.tag !== "history" &&
						["setup", "ready", "possibly-cancelled-setup"].includes(f.phase) &&
						f.custody.type === "entered"
					);
				})()
					? true
					: undefined) ||
			n.provenance.kind !== e.kind ||
			n.provenance.expiry !== e.expiry
		)
			return ["N1"];
	}
	if (e.type === "compact-history") {
		const n = a.items.find(i => i.id === e.summary);
		if (
			!n ||
			n.recordId !== e.summary ||
			n.originKind !== "automatic" ||
			n.provenance ||
			n.role !== "input" ||
			n.content !== "custom" ||
			n.deliveries ||
			n.carriedCount ||
			!n.recorded ||
			n.fate.tag !== "history" ||
			n.fate.hold !== null
		)
			return ["N1"];
	}
	if (e.type === "transcript-reset")
		for (const x of e.load ?? []) {
			const n = a.items.find(i => i.id === x.id),
				old = s.items.find(i => i.id === x.from);
			if (
				!n ||
				!old ||
				n.recordId !== old.recordId ||
				n.originKind !== "automatic" ||
				n.provenance ||
				n.entryGeneration !== old.entryGeneration ||
				n.carriedCount ||
				!same(n.form, old.form) ||
				n.rawText !== old.rawText ||
				n.content !== old.content ||
				n.role !== old.role
			)
				return ["N1"];
			const f = base(old.fate) ?? (old.fate.tag === "vanished" ? old.fate.discardedHistory : null),
				held =
					!!f &&
					f.tag === "history" &&
					!s.items.some(i => i.recordId === old.recordId && i.carriedCount > 0) &&
					((f.source === "held" && !old.carriedCount) || f.withdrawal !== null),
				g = base(n.fate);
			if (g?.tag !== "history" || g.hold !== (held ? f!.hold : null)) return ["N1"];
		}
	return [];
}
