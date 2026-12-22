import { inspect, rawItem, settle, type State, type Event } from "./refusal-hold-model";
import { DISPOSED_REASON } from "./disposal";
export interface InputForm {
	role: "user" | "developer" | "custom";
	model: string;
	displayText: string;
	rawText: string;
	chipText: string;
	richText?: string;
	images?: string[];
	audios?: string[];
	customType?: string;
	details?: string;
	attribution: "user" | "agent" | null;
	display: boolean;
	synthetic: boolean;
}
export interface Submission {
	api: "prompt" | "custom" | "send" | "join" | "follow-up";
	throwOnDrop: boolean;
	normalForm: InputForm;
	followUps?: boolean;
	queued: number;
	admitted: number;
	ended: boolean;
}
export type DropPhase = "turn-setup" | "queue-admission" | "hold-park" | "refused" | "failed" | "stale-commit";
export function dropHasPhase(phase: DropPhase | readonly DropPhase[] | undefined, wanted: DropPhase): boolean {
	return phase === wanted || (Array.isArray(phase) && phase.includes(wanted));
}
export function allowedDropPhases(s: State, e: Extract<InputEvent, { type: "input-result" }>): DropPhase[] {
	const i = s.items.find(i => i.id === e.id);
	if (!i || !i.submission || i.submission.ended || i.deliveries || i.recorded || i.submission.queued) return [];
	const f = i.fate.tag === "reserved" ? i.fate.from : i.fate;
	if (f.tag !== "vanished" && f.tag !== "spent" && f.tag !== "history" && f.custody.type !== "entered") return [];
	if (f.tag !== "vanished" && f.tag !== "spent" && f.tag !== "history" && f.phase === "cancelled-setup")
		return ["turn-setup"];
	return f.tag === "vanished"
		? ["queue-admission", "hold-park"]
		: ["turn-setup", "queue-admission", "hold-park", "refused"];
}
export type InputEvent =
	| { type: "setup-start-admitted"; id: string }
	| {
			type: "input-result";
			id: string;
			outcome: "kept" | "queued" | "command" | "dropped" | "admitted" | "not-admitted";
			returned?: boolean | null;
			dropPhase?: DropPhase | readonly DropPhase[];
			thrown?: "PromptDroppedError";
			dropReason?: string;
			queued: number;
			admitted: number;
	  };
export interface FormObservation {
	id: string;
	form: InputForm;
}
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
export function inputRouteReason(s: State, e: Event): string | undefined {
	const ids = e.type === "enqueue" || e.type === "setup-start-admitted" ? [e.id] : e.type === "claim" ? e.ids : [];
	if (
		e.type === "claim" &&
		e.admitted &&
		e.ids.some(id => (s.items.find(i => i.id === id)?.submission?.admitted ?? 0) > 0)
	)
		return "Claim reports a second admission observation";
	if (
		(e.type === "setup-start-admitted" || ("admitted" in e && e.admitted === true)) &&
		ids.some(id => {
			const api = s.items.find(i => i.id === id)?.submission?.api;
			return api === "send" || api === "follow-up";
		})
	)
		return "This public route exposes no admission callback";
}
export function inputReason(s: State, e: InputEvent): string | undefined {
	const i = s.items.find(i => i.id === e.id),
		p = i?.submission;
	if (!i || !p || p.ended) return "Submission result requires one open public entry";
	const voidRoute = p.api === "send" || p.api === "follow-up";
	if (e.type === "setup-start-admitted") {
		if (voidRoute) return "This public route exposes no admission callback";
		const f = i.fate.tag === "reserved" ? i.fate.from : i.fate;
		return p.admitted ||
			p.queued ||
			i.recorded ||
			i.deliveries ||
			f.tag === "spent" ||
			f.tag === "vanished" ||
			f.tag === "history" ||
			f.custody.type !== "entered" ||
			!["setup", "ready", "possibly-cancelled-setup"].includes(f.phase)
			? "Setup admission needs its open unclaimed submission"
			: undefined;
	}
	if (
		e.outcome === "dropped" &&
		(!e.dropPhase || !allowedDropPhases(s, e).some(phase => dropHasPhase(e.dropPhase, phase)))
	)
		return "Public drop requires its observed in-domain source phase";
	if (e.outcome === "dropped" && dropHasPhase(e.dropPhase, "turn-setup")) {
		const f = i.fate.tag === "reserved" ? i.fate.from : i.fate,
			guard = f.tag !== "spent" && f.tag !== "vanished" && f.tag !== "history" ? f.setupGuard : undefined,
			reports =
				p.api === "prompt" ||
				(p.api === "custom" && p.followUps === true) ||
				(p.api === "send" && !!guard?.includes("P") && !guard.includes("S-direct"));
		if (e.dropReason !== (s.disposed && reports ? DISPOSED_REASON : undefined))
			return "Setup drop needs its source-exact hand-back reason";
	}
	const dropReturns =
		e.outcome === "dropped" && p.api === "custom"
			? (["turn-setup", "queue-admission", "hold-park", "refused"] as const)
					.filter(phase => dropHasPhase(e.dropPhase, phase) && allowedDropPhases(s, e).includes(phase))
					.map(phase => phase !== "turn-setup" && phase !== "refused")
			: [e.outcome === "dropped" ? true : e.outcome === "admitted"];
	const expected = e.outcome === "dropped" && p.throwOnDrop ? [null] : voidRoute ? [undefined] : dropReturns;
	if (
		!expected.includes(e.returned as never) ||
		e.thrown !== (e.outcome === "dropped" && p.throwOnDrop ? "PromptDroppedError" : undefined)
	)
		return "Public prompt result differs from kept, handled, dropped or admitted outcome";
	if (
		(e.outcome === "command" || e.outcome === "dropped") &&
		(i.deliveries ||
			i.recorded ||
			(inspect(i).place !== "entered" &&
				!(
					e.outcome === "dropped" &&
					i.fate.tag === "vanished" &&
					allowedDropPhases(s, e).some(phase => dropHasPhase(e.dropPhase, phase))
				)))
	)
		return "Local handling or setup drop requires unclaimed unsent input";
	if (e.outcome === "admitted" && p.admitted !== 1) return "Admitted result requires its actual admission callback";
	if (voidRoute && p.admitted) return "This public route exposes no admission callback";
	if (e.outcome === "queued" && (!voidRoute || p.queued !== 1))
		return "Queued void result needs its actual queue placement";
	if (e.outcome === "not-admitted" && (p.queued || p.admitted)) return "Unadmitted active input cannot be queued";
	if (
		e.queued !== p.queued ||
		e.admitted !== p.admitted ||
		(e.outcome === "kept" && (p.queued !== 1 || p.admitted !== 0)) ||
		(e.outcome === "dropped" && (p.queued || p.admitted > 1))
	)
		return "Public callback counts differ from actual queue or admission observations";
	if (e.outcome === "kept" && inspect(i).heldGeneration === null) return "Kept prompt must remain held";
}
export function applyInput(s: State, e: InputEvent): void {
	const i = rawItem(s, e.id);
	if (e.type === "setup-start-admitted") {
		i.submission!.admitted++;
		return;
	}
	if (e.outcome === "dropped" || e.outcome === "command")
		settle(s, [i.id], {
			type: "drop",
			reason: e.outcome === "command" ? "local-command-consumed" : "prompt-dropped",
		});
	i.submission!.ended = true;
}
export function checkInput(before: State, e: Event, after: State): string[] {
	if (e.type === "entry") {
		const i = after.items.find(i => i.id === e.id);
		if (
			!i ||
			(e.form && e.submission && !same(e.form, e.submission.normalForm)) ||
			!same(i.form, e.form) ||
			!same(
				i.submission,
				e.submission
					? { ...e.submission, throwOnDrop: !!e.submission.throwOnDrop, queued: 0, admitted: 0, ended: false }
					: undefined,
			)
		)
			return ["F1"];
	}
	if (e.type === "enqueue" && e.requireClient && (!before.run?.client || !before.run.streaming)) return ["F1"];
	if (e.type === "setup-start-admitted" && inputReason(before, e)) return ["F1"];
	if (e.type === "input-result") {
		const old = before.items.find(i => i.id === e.id),
			p = old?.submission;
		if (!old || !p || p.ended) return ["F1"];
		if (inputReason(before, e)) return ["F1"];
		const voidRoute = p.api === "send" || p.api === "follow-up";
		if (e.queued !== p.queued || e.admitted !== p.admitted) return ["F1"];
		if (
			(e.outcome === "kept" && (inspect(old).heldGeneration === null || p.queued !== 1 || p.admitted !== 0)) ||
			(e.outcome === "queued" && (!voidRoute || p.queued !== 1)) ||
			(voidRoute && p.admitted !== 0) ||
			(e.outcome === "admitted" && p.admitted !== 1) ||
			(e.outcome === "not-admitted" && (p.queued !== 0 || p.admitted !== 0))
		)
			return ["F1"];
		if (e.outcome === "dropped" || e.outcome === "command") {
			if (
				old.deliveries ||
				old.recorded ||
				(inspect(old).place !== "entered" && !(e.outcome === "dropped" && old.fate.tag === "vanished")) ||
				(e.outcome === "dropped" && (p.queued || p.admitted > 1))
			)
				return ["F1"];
			const n = after.items.find(i => i.id === old.id);
			if (n?.fate.tag !== "vanished") return ["F1"];
		}
	}
	for (const old of before.items) {
		const next = after.items.find(i => i.id === old.id);
		if (!next) return ["F1"];
		const p = old.submission;
		if (!p) {
			if (!same(old.form, next.form)) return ["F1"];
			continue;
		}
		if (!same(p.normalForm, next.submission?.normalForm)) return ["F1"];
		if (e.type === "claim" && e.admitted && e.ids.includes(old.id) && p.admitted > 0) return ["F1"];
		if (
			(p.api === "send" || p.api === "follow-up") &&
			((e.type === "setup-start-admitted" && e.id === old.id) ||
				(e.type === "enqueue" && e.id === old.id && e.admitted) ||
				(e.type === "claim" && e.ids.includes(old.id) && e.admitted))
		)
			return ["F1"];
		const prepared =
			e.type === "ready" && e.ids.includes(old.id)
				? (e.forms?.find(x => x.id === old.id)?.form ?? old.form)
				: old.form;
		if (!same(next.form, prepared) || (next.form && !same(next.form, p.normalForm))) return ["F1"];
		const queued = e.type === "enqueue" && e.id === old.id,
			expected = {
				...p,
				queued: p.queued + Number(queued),
				admitted:
					p.admitted +
					Number(e.type === "setup-start-admitted" && e.id === old.id) +
					Number(queued && e.admitted === true && p.admitted === 0) +
					Number(e.type === "claim" && e.admitted === true && e.ids.includes(old.id) && p.admitted === 0),
				ended: p.ended || (e.type === "input-result" && e.id === old.id),
			};
		if (!same(expected, next.submission)) return ["F1"];
		if (queued) {
			const expectedForm = old.form ?? p.normalForm;
			if (
				!same(e.queuedForm ?? expectedForm, expectedForm) ||
				(inspect(old).heldGeneration !== null && e.admitted === true)
			)
				return ["F1"];
		}
	}
	if (e.type === "model-call-start") {
		const r = after.requests.find(r => r.id === e.id);
		if (
			r &&
			!same(
				r.forms,
				e.context.flatMap(id => {
					const i = before.items.find(i => i.id === id)!;
					if (!i.form) return [];
					const form = structuredClone(i.form);
					for (const r of before.historyRewrites.filter(
						r =>
							r.status === "committed" &&
							(r.anchor === null ||
								before.transcript.some(x => before.items.find(i => i.id === x)!.recordId === r.anchor)),
					))
						for (const p of r.patches)
							if (p.record === i.recordId && p.before === JSON.stringify(form)) {
								if (p.model !== undefined) form.model = p.model;
								if (p.images !== undefined) form.images = [...p.images];
							}
					return [{ id, form }];
				}),
			)
		)
			return ["F1"];
	}
	if (e.type === "payload-sent" && e.forms) {
		const r = before.requests.find(r => r.id === e.request);
		if (!same(e.forms, r?.forms)) return ["F1"];
	}
	return [];
}
