import type { State, Event } from "./refusal-hold-model";
import type { FormObservation } from "./input-contract";
export interface HistoryPatch {
	record: string;
	before: string;
	model?: string;
	images?: string[];
}
export interface HistoryRewrite {
	id: string;
	session: string;
	generation: number;
	run: number | null;
	anchor: string | null;
	status: "pending" | "committed";
	patches: HistoryPatch[];
}
export type RewriteEvent =
	| { type: "history-rewrite"; phase: "begin"; id: string }
	| { type: "history-rewrite"; phase: "commit"; id: string; patches: HistoryPatch[] };
export function providerForms(s: State, ids: readonly string[]): FormObservation[] {
	return ids.flatMap(id => {
		const i = s.items.find(i => i.id === id)!;
		if (!i.form) return [];
		const form = structuredClone(i.form);
		for (const rewrite of s.historyRewrites) {
			if (
				rewrite.status !== "committed" ||
				(rewrite.anchor !== null &&
					!s.transcript.some(id => s.items.find(i => i.id === id)!.recordId === rewrite.anchor))
			)
				continue;
			for (const patch of rewrite.patches)
				if (patch.record === i.recordId && patch.before === JSON.stringify(form)) {
					if (patch.model !== undefined) form.model = patch.model;
					if (patch.images !== undefined) form.images = [...patch.images];
				}
		}
		return [{ id, form }];
	});
}
export function rewriteReason(s: State, e: RewriteEvent): string | undefined {
	if (e.phase === "begin") {
		if (!e.id || s.disposed || s.historyRewrites.some(r => r.id === e.id))
			return "Rewrite needs current session and fresh identity";
		return;
	}
	const r = s.historyRewrites.find(r => r.id === e.id);
	if (
		!r ||
		r.status !== "pending" ||
		r.session !== s.session.id ||
		r.generation !== s.transcriptGeneration ||
		r.run !== (s.run?.id ?? null) ||
		(r.run !== null && s.run?.refused)
	)
		return "History rewrite commit lost captured session or run owner";
	if (
		e.patches.some(p => {
			const id = s.transcript.find(id => s.items.find(i => i.id === id)!.recordId === p.record),
				form = id && providerForms(s, [id])[0]?.form;
			return !form || p.before !== JSON.stringify(form) || p.images?.some(image => !form.images?.includes(image));
		})
	)
		return "Rewrite must address current ancestor form and cannot add images";
}
export function applyRewrite(s: State, e: RewriteEvent): void {
	if (e.phase === "begin")
		s.historyRewrites.push({
			id: e.id,
			session: s.session.id,
			generation: s.transcriptGeneration,
			run: s.run?.id ?? null,
			anchor: s.transcript.length ? s.items.find(i => i.id === s.transcript.at(-1))!.recordId : null,
			status: "pending",
			patches: [],
		});
	else {
		const r = s.historyRewrites.find(r => r.id === e.id)!;
		r.patches = structuredClone(e.patches);
		r.status = "committed";
	}
}
export function checkRewrite(before: State, e: Event, after: State): string[] {
	if (
		e.type === "history-rewrite" &&
		e.phase === "begin" &&
		(!e.id || before.disposed || before.historyRewrites.some(r => r.id === e.id))
	)
		return ["P3"];
	if (e.type === "history-rewrite" && e.phase === "commit") {
		const captured = before.historyRewrites.find(r => r.id === e.id);
		if (
			!captured ||
			captured.status !== "pending" ||
			captured.session !== before.session.id ||
			captured.generation !== before.transcriptGeneration ||
			captured.run !== (before.run?.id ?? null) ||
			(captured.run !== null && before.run?.refused)
		)
			return ["P3"];
		for (const patch of e.patches) {
			const item = before.items.find(i => i.recordId === patch.record && before.transcript.includes(i.id));
			if (!item?.form) return ["P3"];
			const prior = structuredClone(item.form);
			for (const r of before.historyRewrites)
				if (
					r.status === "committed" &&
					(r.anchor === null ||
						before.transcript.some(id => before.items.find(i => i.id === id)!.recordId === r.anchor))
				)
					for (const p of r.patches)
						if (p.record === item.recordId && p.before === JSON.stringify(prior)) {
							if (p.model !== undefined) prior.model = p.model;
							if (p.images !== undefined) prior.images = [...p.images];
						}
			if (JSON.stringify(prior) !== patch.before || patch.images?.some(id => !prior.images?.includes(id)))
				return ["P3"];
		}
	}
	const expected = structuredClone(before.historyRewrites);
	if (e.type === "history-rewrite") {
		if (e.phase === "begin")
			expected.push({
				id: e.id,
				session: before.session.id,
				generation: before.transcriptGeneration,
				run: before.run?.id ?? null,
				anchor: before.transcript.length
					? before.items.find(i => i.id === before.transcript.at(-1))!.recordId
					: null,
				status: "pending",
				patches: [],
			});
		else {
			const r = expected.find(r => r.id === e.id);
			if (!r) return ["P3"];
			r.status = "committed";
			r.patches = structuredClone(e.patches);
		}
		if (
			JSON.stringify(before.items) !== JSON.stringify(after.items) ||
			JSON.stringify(before.transcript) !== JSON.stringify(after.transcript)
		)
			return ["P3"];
	}
	return JSON.stringify(expected) === JSON.stringify(after.historyRewrites) ? [] : ["P3"];
}
