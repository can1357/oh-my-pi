/**
 * Judge decisions behind the act helpers (`tab.act`/`tab.expect` in browser use, `win.act`/`win.expect` in computer
 * use): which element carries out an intent, and whether a screen satisfies a condition.
 *
 * The planning model says what to do in words; the session's judge (TypeSafe Jev when credentialed) answers in a
 * few hundred milliseconds, so one Eval cell chains steps that would otherwise each cost a model round-trip:
 * tedious navigation through a chain of links, menus or settings panes. {@link pickTarget} acts only on a confident
 * pick the intent tells apart from look-alikes; otherwise it throws with the leading candidates and their refs.
 *
 * The helpers are gated like `find` ({@link isActEnabled}): `act.enabled: auto` turns them on only while the judge
 * role resolves to a working native judge.
 */
import {
	type BoxEdges,
	type BoxQuestion,
	type ChoiceAnswer,
	type ChoiceQuestion,
	type ImageContent,
	judgeQuestions,
} from "@oh-my-pi/pi-ai";
import { sessionJudge } from "../../eval/judgment-bridge";
import { judgeAnswersBoxes, judgeGateOpen, nativeJudgeRejection } from "../../judgment";
import questionFile from "../../prompts/judge/act.json" with { type: "json" };
import type { ToolSession } from "../index";
import { cfgActEnabled } from "../settings";
import { ToolError } from "../tool-errors";
import {
	type ActCandidate,
	destinationOf,
	picturedBy,
	shortlistCandidates,
	unresolvedLookAlikes,
	withinParent,
} from "./candidates";

const QUESTIONS = judgeQuestions(questionFile);

/**
 * Confidence an act helper needs before it acts; below it the call throws with its candidates. On
 * Multimodal-Mind2Web's static pages, picks at or above it that had no look-alike were right 96–98% of the time and
 * covered about half of the steps.
 */
export const ACT_THRESHOLD = 0.85;

/** Most candidates one judge choice carries. */
export const ACT_SHORTLIST = 30;

/** Probability an expect helper passes at by default. */
export const EXPECT_THRESHOLD = 0.5;

/**
 * Whether the act helpers are on for `session`: `act.enabled`, whose `auto` follows the judge role like
 * `find.enabled` does. Gates their documentation and every call.
 */
export function isActEnabled(session: ToolSession): boolean {
	return judgeGateOpen(
		cfgActEnabled.get(session.settings),
		session.settings,
		session.modelRegistry,
		session.getActiveModel?.(),
	);
}

/**
 * Refuse an act helper call while the helpers are off.
 * @throws {ToolError} naming why: the setting, a judge that rejected the account, or no native judge.
 */
export function assertActEnabled(session: ToolSession, helper: string): void {
	if (isActEnabled(session)) return;
	const { settings, modelRegistry } = session;
	const rejected = modelRegistry && nativeJudgeRejection(settings, modelRegistry, session.getActiveModel?.());
	const why =
		cfgActEnabled.get(settings) === "off"
			? "act.enabled is off"
			: rejected
				? `judge ${rejected}`
				: "the judge role has no native judge (act.enabled: auto)";
	throw new ToolError(`${helper}() is disabled for this session: ${why}. Find the element yourself and act on it.`);
}

/** Whether the session's judge answers box questions, so an act helper can give an unsure pick a second look. */
export function seesScreens(session: ToolSession): boolean {
	const registry = session.modelRegistry;
	return registry !== undefined && judgeAnswersBoxes(session.settings, registry, session.getActiveModel?.());
}

/** What an act helper did with its pick. */
export type ActVerb = "click" | "fill" | "select" | "press" | "type" | "setValue";

/** One candidate's share of the judge's answer. */
export interface ActAlternative {
	ref: string;
	probability: number;
	role: string;
	label: string;
	near?: string;
	/** The menu items it sits under, outermost first. */
	menu?: string;
}

/**
 * The element an act helper picked and what it did with it. Its `probability` includes the shares of links to the
 * same destination, which do the same thing.
 */
export interface ActDecision extends ActAlternative {
	/** The pick's probability minus the runner-up's. */
	margin: number;
	/** What was done: nothing on a dry run. */
	acted: ActVerb | null;
	/** The next most likely picks, best first. */
	alternatives: ActAlternative[];
	/** Actionable elements on the page or window. */
	candidates: number;
	/** Refs the judge chose among, on a dry run. */
	shortlist?: string[];
	/** Refs of look-alikes the intent does not tell the pick apart from, on a dry run. */
	lookAlikes?: string[];
	/** Whether the screenshot's box for the intent landed inside the pick; absent without a screenshot. */
	confirmed?: boolean;
}

/** A screenshot for a second look at an unsure pick, and where the candidates are on it. */
export interface PickScreen {
	image: ImageContent;
	/** Where `candidate` is on `image`, or `undefined` when that is unknown or off screen. */
	rectOf(candidate: ActCandidate): Promise<BoxEdges | undefined> | BoxEdges | undefined;
}

/** One pick for {@link pickTarget}. */
export interface PickRequest {
	intent: string;
	/** What the judge reads as `page`: a tab's URL and title, a window's app and title. */
	page: Record<string, string>;
	/** Every actionable element; look-alikes are found among all of them. */
	candidates: readonly ActCandidate[];
	/** How errors name the call and acting on a ref: `tab` with `click`, `win` with `press`. */
	handle: "tab" | "win";
	verb: "click" | "press";
	threshold?: number;
	/** Return the pick without refusing, for a caller that acts on nothing. */
	dryRun?: boolean;
	/**
	 * Takes the screenshot for a second look at a pick the text leaves unsure; given only while the judge answers box
	 * questions, and resolving `undefined` when no screenshot can be had.
	 */
	screen?: () => Promise<PickScreen | undefined>;
}

/**
 * Confidence a second-look pick needs when the screenshot's box lands inside it: two answers agreeing is evidence a
 * lone confidence is not. On Multimodal-Mind2Web screenshots, the second look at the picks the text left unsure
 * (half the steps) raised the steps acted on from 44–52% to 64–65%, at 96–97% right. Confirmed picks below 0.6 were
 * the wrong next steps of long task intents. The box alone never acts: at 0.9 confidence it was right only 77–83% of
 * the time.
 */
export const CONFIRMED_FLOOR = 0.6;

function describeAlternative(choice: ActAlternative): string {
	const near = choice.near ? ` · near: ${choice.near}` : "";
	const menu = choice.menu ? ` · menu: ${choice.menu}` : "";
	return `${choice.ref} ${choice.probability.toFixed(2)} ${choice.role} ${JSON.stringify(choice.label)}${menu}${near}`;
}

function centerWithin(inner: BoxEdges, outer: BoxEdges): boolean {
	const x = (inner.left + inner.right) / 2;
	const y = (inner.top + inner.bottom) / 2;
	return x >= outer.left && x <= outer.right && y >= outer.top && y <= outer.bottom;
}

/** One judge answer read as a pick: the decision, and what decides whether to act on it. */
interface Weighed {
	decision: ActDecision;
	pick: ActCandidate;
	none: number;
	rivals: ActAlternative[];
	lookAlikes: ActCandidate[];
	/** The intent asks for a picture and the pick shows one ({@link picturedBy}). */
	picture: boolean;
}

/**
 * Whether to act on a pick: told apart from look-alikes, and confident or confirmed by the screenshot. A box settles
 * look-alikes only between pictures: on Multimodal-Mind2Web, letting it choose between twins (duplicate search
 * boxes, unlabeled dropdowns) got 90% right.
 */
function acts({ decision, none, lookAlikes, picture }: Weighed, threshold: number): boolean {
	const { probability, confirmed } = decision;
	if (none > probability) return false;
	if (confirmed === true && probability >= CONFIRMED_FLOOR && (lookAlikes.length === 0 || picture)) return true;
	return probability >= threshold && lookAlikes.length === 0;
}

/**
 * The element of `request.candidates` that carries out `request.intent`, by one judge choice over the shortlist. It
 * acts on a pick at the threshold that the intent tells apart from look-alikes. A pick that falls short gets a second
 * look with `request.screen`: the judge answers again seeing the screenshot and boxes the intent's element there,
 * and a pick the box lands inside acts from {@link CONFIRMED_FLOOR}.
 * @throws {ToolError} (unless `dryRun`) when the judge answers `none`, the intent does not tell the pick apart from
 * look-alikes, or the pick is neither confident nor confirmed; the message lists the candidates with their refs.
 */
export async function pickTarget(
	session: ToolSession,
	request: PickRequest,
	signal?: AbortSignal,
): Promise<ActDecision> {
	const { intent, candidates, handle, verb } = request;
	const call = `${handle}.act(${JSON.stringify(intent)})`;
	if (candidates.length === 0) throw new ToolError(`${call}: nothing on screen takes an action`);
	// An intent naming the menu or section its element sits in ("under the Accounts menu", "Cards › Credit card")
	// chooses among what is inside it, so the parent item does not win.
	const pool = withinParent(candidates, intent);
	const shortlist = shortlistCandidates(pool, intent, ACT_SHORTLIST);
	const byRef = new Map(shortlist.map(candidate => [candidate.ref, candidate]));
	const criteria: ChoiceQuestion["criteria"] = { ...QUESTIONS.target.criteria };
	const listed: Record<string, Omit<ActCandidate, "ref" | "box" | "hidden">> = {};
	for (const { ref, box: _box, hidden: _hidden, ...fields } of shortlist) {
		criteria[ref] = null;
		listed[ref] = fields;
	}
	const target: ChoiceQuestion = { ...QUESTIONS.target, criteria };
	const state = { intent, page: request.page, candidates: listed };
	const threshold = request.threshold ?? ACT_THRESHOLD;
	const judge = sessionJudge({ session }, "act");
	const weigh = (answer: ChoiceAnswer): Weighed => {
		const ranked = Object.entries(answer.probabilities).sort((a, b) => b[1] - a[1]);
		const choices: ActAlternative[] = [];
		for (const [ref, probability] of ranked) {
			const candidate = byRef.get(ref);
			if (!candidate) continue;
			const { role, label, near, menu } = candidate;
			choices.push({
				ref,
				probability,
				role,
				label,
				...(near === undefined ? {} : { near }),
				...(menu === undefined ? {} : { menu }),
			});
		}
		const best = choices[0];
		if (!best) throw new ToolError(`${call}: the judge answered none of the ${shortlist.length} candidates`);
		const pick = byRef.get(best.ref)!;
		// Links to the pick's destination do what it does, so their shares of the answer are the pick's: a page that
		// links "Italy" five times splits the judge five ways over one action.
		const destination = destinationOf(pick);
		let probability = 0;
		const rivals: ActAlternative[] = [];
		for (const choice of choices) {
			if (choice === best || (destination !== undefined && destinationOf(byRef.get(choice.ref)!) === destination)) {
				probability += choice.probability;
			} else {
				rivals.push(choice);
			}
		}
		const none = answer.probabilities.none ?? 0;
		const decision: ActDecision = {
			...best,
			probability,
			margin: probability - Math.max(rivals[0]?.probability ?? 0, none),
			acted: null,
			alternatives: rivals.slice(0, 3),
			candidates: candidates.length,
		};
		const lookAlikes = unresolvedLookAlikes(pick, pool, intent);
		return { decision, pick, none, rivals, lookAlikes, picture: picturedBy(pick, intent) };
	};
	let weighed = weigh((await judge.judge({ state, questions: { target } }, { signal })).answers.target);
	// The screenshot comes only now: asked every time, it also made confident picks of links below the fold unsure,
	// and cost a capture and a slower judgment on every step.
	const canConfirm = weighed.lookAlikes.length === 0 || weighed.picture;
	const screen = canConfirm && !acts(weighed, threshold) ? await request.screen?.() : undefined;
	if (screen) {
		const where: BoxQuestion = { type: "box", image: 0, instructions: QUESTIONS.where.instructions };
		const { answers } = await judge.judge(
			{ state, questions: { target, where }, images: [screen.image] },
			{ signal },
		);
		weighed = weigh(answers.target);
		const rect = await screen.rectOf(weighed.pick);
		const { box, confidence } = answers.where;
		// A broad box containing unrelated controls is not evidence for this pick.
		const area = (edges: BoxEdges) => (edges.right - edges.left) * (edges.bottom - edges.top);
		weighed.decision.confirmed =
			confidence >= CONFIRMED_FLOOR &&
			rect !== undefined &&
			area(box) > 0 &&
			area(box) <= 4 * area(rect) &&
			centerWithin(box, rect);
	}
	const { decision, pick, none, rivals, lookAlikes } = weighed;
	if (request.dryRun) {
		return {
			...decision,
			shortlist: shortlist.map(candidate => candidate.ref),
			...(lookAlikes.length === 0 ? {} : { lookAlikes: lookAlikes.map(candidate => candidate.ref) }),
		};
	}
	if (acts(weighed, threshold)) return decision;
	const declined = none > decision.probability;
	const unconfirmed = decision.confirmed === false ? ", and the screenshot does not confirm it" : "";
	const onRef = `${handle}.ref(ref).${verb}()`;
	if (!declined && lookAlikes.length > 0) {
		throw new ToolError(
			[
				`${call} acted on nothing: ${lookAlikes.length + 1} elements read ${pick.role} ${JSON.stringify(pick.label)}, the intent names nothing that tells them apart${unconfirmed}:`,
				...[pick, ...lookAlikes].map(
					candidate =>
						`  ${candidate.ref}${candidate.menu ? ` menu: ${candidate.menu}` : ""}${candidate.near ? ` near: ${candidate.near}` : ""}${candidate.in ? ` in ${candidate.in}` : ""}${candidate.under ? ` under: ${candidate.under}` : ""}`,
				),
				`Name what sets yours apart (its card, section or heading), or act on one with ${onRef}.`,
			].join("\n"),
		);
	}
	const why = declined
		? `the judge found no element for it (P(none)=${none.toFixed(2)})`
		: `its best pick is at ${decision.probability.toFixed(2)}, below ${threshold}${unconfirmed}`;
	throw new ToolError(
		[
			`${call} acted on nothing: ${why}. Leading candidates:`,
			...[decision, ...rivals.slice(0, 3)].map(choice => `  ${describeAlternative(choice)}`),
			declined
				? "Name the element more precisely, or look at the screen: it may not show it yet."
				: pick.hidden
					? `${decision.ref} is in a closed menu: name its menu in the intent ("${pick.label}" under the ${pick.menu ?? "…"} menu), or name another element more precisely.`
					: `Act on one with ${handle}.ref("${decision.ref}").${verb}(), or name the element more precisely.`,
		].join("\n"),
	);
}

const ACTED: Readonly<Record<ActVerb, string>> = {
	click: "clicked",
	fill: "filled",
	select: "selected",
	press: "pressed",
	type: "typed into",
	setValue: "set",
};

/** One-line summary of a decision for the cell's output. */
export function describeActDecision(intent: string, decision: ActDecision): string {
	const verb = decision.acted === null ? "would act on" : ACTED[decision.acted];
	const confirmed = decision.confirmed ? " · the screenshot agrees" : "";
	return `act(${JSON.stringify(intent)}): ${verb} ${describeAlternative(decision)}${confirmed}`;
}

/** An expect helper's verdict. */
export interface ExpectVerdict {
	pass: boolean;
	/** The judge's probability that the condition holds. */
	probability: number;
}

/** Judge whether `image` of the screen `page` names satisfies `condition`. */
export async function judgeCondition(
	session: ToolSession,
	request: { condition: string; page: Record<string, string>; image: ImageContent; threshold?: number },
	signal?: AbortSignal,
): Promise<ExpectVerdict> {
	const result = await sessionJudge({ session }, "expect").judge(
		{
			state: { condition: request.condition, page: request.page },
			questions: { holds: QUESTIONS.holds },
			images: [request.image],
		},
		{ signal },
	);
	const answer = result.answers.holds;
	if (answer.type !== "noul") throw new ToolError(`expect(): the judge answered a ${answer.type}, not yes/no`);
	return { pass: answer.noul >= (request.threshold ?? EXPECT_THRESHOLD), probability: answer.noul };
}

/** One-line summary of a verdict for the cell's output. */
export function describeExpectVerdict(condition: string, verdict: ExpectVerdict): string {
	return `expect(${JSON.stringify(condition)}): ${verdict.pass ? "holds" : "does not hold"} (P=${verdict.probability.toFixed(2)})`;
}
