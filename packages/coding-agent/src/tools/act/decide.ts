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
import { type ChoiceQuestion, type ImageContent, judgeQuestions } from "@oh-my-pi/pi-ai";
import { sessionJudge } from "../../eval/judgment-bridge";
import { judgeGateOpen, nativeJudgeRejection } from "../../judgment";
import questionFile from "../../prompts/judge/act.json" with { type: "json" };
import type { ToolSession } from "../index";
import { cfgActEnabled } from "../settings";
import { ToolError } from "../tool-errors";
import { type ActCandidate, destinationOf, shortlistCandidates, unresolvedLookAlikes } from "./candidates";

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

/** What an act helper did with its pick. */
export type ActVerb = "click" | "fill" | "select" | "press" | "type" | "setValue";

/** One candidate's share of the judge's answer. */
export interface ActAlternative {
	ref: string;
	probability: number;
	role: string;
	label: string;
	near?: string;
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
}

function describeAlternative(choice: ActAlternative): string {
	const near = choice.near ? ` · near: ${choice.near}` : "";
	return `${choice.ref} ${choice.probability.toFixed(2)} ${choice.role} ${JSON.stringify(choice.label)}${near}`;
}

/**
 * The element of `request.candidates` that carries out `request.intent`, by one judge choice over the shortlist.
 * @throws {ToolError} (unless `dryRun`) when the judge answers `none`, is below the threshold, or picks an element
 * with look-alikes the intent does not tell apart; the message lists the candidates with their refs.
 */
export async function pickTarget(
	session: ToolSession,
	request: PickRequest,
	signal?: AbortSignal,
): Promise<ActDecision> {
	const { intent, candidates, handle, verb } = request;
	const call = `${handle}.act(${JSON.stringify(intent)})`;
	if (candidates.length === 0) throw new ToolError(`${call}: nothing on screen takes an action`);
	const shortlist = shortlistCandidates(candidates, intent, ACT_SHORTLIST);
	const byRef = new Map(shortlist.map(candidate => [candidate.ref, candidate]));
	const criteria: ChoiceQuestion["criteria"] = { ...QUESTIONS.target.criteria };
	const listed: Record<string, Omit<ActCandidate, "ref">> = {};
	for (const { ref, ...fields } of shortlist) {
		criteria[ref] = null;
		listed[ref] = fields;
	}
	const result = await sessionJudge({ session }, "act").judge(
		{
			state: { intent, page: request.page, candidates: listed },
			questions: { target: { ...QUESTIONS.target, criteria } },
		},
		{ signal },
	);
	const answer = result.answers.target;
	if (answer.type !== "choice") throw new ToolError(`${call}: the judge answered a ${answer.type}, not a choice`);
	const ranked = Object.entries(answer.probabilities).sort((a, b) => b[1] - a[1]);
	const choices: ActAlternative[] = [];
	for (const [ref, probability] of ranked) {
		const candidate = byRef.get(ref);
		if (!candidate) continue;
		const { role, label, near } = candidate;
		choices.push({ ref, probability, role, label, ...(near === undefined ? {} : { near }) });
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
	const lookAlikes = unresolvedLookAlikes(pick, candidates, intent);
	if (request.dryRun) {
		return {
			...decision,
			shortlist: shortlist.map(candidate => candidate.ref),
			...(lookAlikes.length === 0 ? {} : { lookAlikes: lookAlikes.map(candidate => candidate.ref) }),
		};
	}
	const onRef = `${handle}.ref(ref).${verb}()`;
	if (lookAlikes.length > 0) {
		throw new ToolError(
			[
				`${call} acted on nothing: ${lookAlikes.length + 1} elements read ${pick.role} ${JSON.stringify(pick.label)}, and the intent names nothing that tells them apart:`,
				...[pick, ...lookAlikes].map(
					candidate =>
						`  ${candidate.ref}${candidate.near ? ` near: ${candidate.near}` : ""}${candidate.in ? ` in ${candidate.in}` : ""}${candidate.under ? ` under: ${candidate.under}` : ""}`,
				),
				`Name what sets yours apart (its card, section or heading), or act on one with ${onRef}.`,
			].join("\n"),
		);
	}
	const threshold = request.threshold ?? ACT_THRESHOLD;
	const declined = none > probability;
	if (declined || probability < threshold) {
		const why = declined
			? `the judge found no element for it (P(none)=${none.toFixed(2)})`
			: `its best pick is at ${probability.toFixed(2)}, below ${threshold}`;
		throw new ToolError(
			[
				`${call} acted on nothing: ${why}. Leading candidates:`,
				...[decision, ...rivals.slice(0, 3)].map(choice => `  ${describeAlternative(choice)}`),
				declined
					? "Name the element more precisely, or look at the screen: it may not show it yet."
					: `Act on one with ${handle}.ref("${best.ref}").${verb}(), or name the element more precisely.`,
			].join("\n"),
		);
	}
	return decision;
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
	return `act(${JSON.stringify(intent)}): ${verb} ${describeAlternative(decision)}`;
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
