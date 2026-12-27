/** @jsxImportSource @oh-my-pi/pi-tui */
import type { JSXNode } from "@oh-my-pi/pi-tui";
import { singleLine, stripControl } from "@oh-my-pi/pi-tui/text/sanitize";
import { truncate } from "@oh-my-pi/pi-tui/text/width";
import type { TspSpan } from "@oh-my-pi/pi-wire";
import { courseProgress, TUTOR_LEVEL_LABELS, TUTOR_MAX_LEVEL } from "../../tutor/course";
import type { TutorToolDetails, TutorToolInput } from "../../tutor/tools/tutor-tool";
import { shortenEmbeddedPaths, TRUNCATE_LENGTHS } from "../../utils/render-utils";
import { countText } from "./agent-common";
import type { ToolPresenter, ToolView } from "./contract";
import { resultText } from "./default";
import { registerToolPresenter } from "./registry";

const ACTION = {
	create: "new course",
	outline: "outline",
	level: "level",
	define: "define",
	note: "note",
	prefer: "preference",
	get: "reading course",
};
function clean(value: unknown): string {
	return typeof value === "string"
		? truncate(shortenEmbeddedPaths(singleLine(stripControl(value)), undefined, true).trim(), TRUNCATE_LENGTHS.RECAP)
		: "";
}
function label(action: string, subject = ""): TspSpan[] {
	const spans: TspSpan[] = [
		{ s: "toolTitle strong", t: "Tutor" },
		{ s: "dim", t: " · " },
		{ s: "muted", t: action },
	];
	if (subject) spans.push({ t: "  " }, { s: "strong", t: subject });
	return spans;
}
function text(t: string, s: string, lines?: number): JSXNode {
	return <text spans={[{ t, s }]} wrap="word" lines={lines} />;
}
function callDescription(args: Partial<TutorToolInput> | undefined): { action: string; subject: string } {
	const op = args?.op;
	let subject = "";
	switch (op) {
		case "level":
			subject = [clean(args?.subskill), typeof args?.level === "number" ? `→ ${args.level}` : ""]
				.filter(Boolean)
				.join(" ");
			break;
		case "create":
			subject = clean(args?.topic);
			break;
		case "outline":
			if (Array.isArray(args?.subskills)) subject = countText(args.subskills.length, "subskill");
			break;
		case "define":
			subject = clean(args?.term);
			break;
	}
	return { action: op && Object.hasOwn(ACTION, op) ? ACTION[op] : "course", subject };
}

const tutorPresenter: ToolPresenter<Partial<TutorToolInput>, TutorToolDetails> = {
	merge: true,
	activity(args) {
		const { action, subject } = callDescription(args);
		return { label: `Tutor · ${action}`, detail: subject };
	},
	// The learner should see a level move, a term land and the course take shape; notes and reads stay rows.
	keepsCard(args) {
		const op = args?.op;
		return op === "level" || op === "define" || op === "create" || op === "outline";
	},
	call(args) {
		const { action, subject } = callDescription(args);
		return { label: label(action, subject), inline: true };
	},
	result(result, _state, args): ToolView {
		const details = result.details;
		if (result.isError)
			return {
				label: label(callDescription(args).action),
				tone: "error",
				openByDefault: true,
				preview: "none",
				body: (
					<text
						role="omp.tool.error"
						spans={[{ s: "error", t: clean(resultText(result)) || "Tutor tool failed" }]}
						wrap="word"
					/>
				),
			};
		if (!details) return { label: label("course"), inline: true };
		const { op, course, change, term } = details;
		const topic = clean(course.topic);
		let subject = "";
		const body: JSXNode[] = [];
		switch (op) {
			case "get":
				return { label: label("course", `${topic} · ${Math.round(courseProgress(course) * 100)}%`), inline: true };
			case "level":
				if (change) {
					subject = clean(change.subskill);
					const reached = change.from < course.target && change.to >= course.target;
					body.push(
						text(
							`${change.from} → ${change.to} · ${TUTOR_LEVEL_LABELS[change.to]}`,
							change.to > change.from ? "accent strong" : "muted",
						),
						<progress
							value={change.to / TUTOR_MAX_LEVEL}
							label={`${change.to}/${TUTOR_MAX_LEVEL}`}
							max={{ w: "18ch" }}
						/>,
					);
					if (reached) body.push(text("✓ Target reached", "success strong"));
					if (change.because) body.push(text(clean(change.because), "muted"));
				}
				break;
			case "define":
				if (term) {
					subject = clean(term.term);
					body.push(text(clean(term.meaning), "text"));
					if (term.subskill) body.push(text(`Introduced in ${clean(term.subskill)}`, "dim"));
				}
				break;
			case "create":
			case "outline": {
				subject = topic;
				if (course.goal) body.push(text(`Goal: ${clean(course.goal)}`, "muted"));
				const groups = Map.groupBy(course.subskills, skill => skill.group);
				for (const [group, skills] of groups) {
					const rows = skills.map(skill =>
						text(`${skill.level}/${TUTOR_MAX_LEVEL}  ${clean(skill.name)}`, "muted"),
					);
					body.push(group ? <section head={[{ s: "accent strong", t: clean(group) }]}>{rows}</section> : rows);
				}
				if (op === "create" && course.preferences.length)
					body.push(
						<section head={[{ s: "toolTitle", t: "Standing preferences" }]}>
							{course.preferences.map(pref => text(clean(pref), "dim"))}
						</section>,
					);
				break;
			}
			case "note":
			case "prefer":
				body.push(text(clean(args?.text), "dim", op === "note" ? 2 : undefined));
				break;
		}
		return {
			label: label(op === "prefer" ? "standing preference" : ACTION[op], subject),
			body,
			openByDefault: true,
			preview: "none",
		};
	},
};
registerToolPresenter("tutor", tutorPresenter);
