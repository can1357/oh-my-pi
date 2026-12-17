/**
 * omp Wrapped's presentation: the cards a {@link WrappedReport} makes (an intro, up to 25 stat cards in five
 * categories, an outro) and the deck that steps through them on a timer. Both surfaces draw from this model:
 * Tern from `el` nodes and a stylesheet, terminals through a role painter.
 */
import type { WrappedReport } from "@oh-my-pi/omp-stats/shared-types";
import { type Accessor, signal } from "@oh-my-pi/pi-tui";
import type { MusicHandle } from "../../../wrapped/music";

/** Milliseconds a card shows before the deck moves on. */
export const WRAPPED_CARD_MS = 8000;
/** Milliseconds a card change animates. */
export const WRAPPED_TRANSITION_MS = 650;
/** Milliseconds a deck notice (a starred card, a saved GIF) stays up. */
export const WRAPPED_NOTICE_MS = 6000;

/** A card's colour family: the five categories, plus the cracktro intro and the summary outro. */
export type WrappedCategory = "intro" | "time" | "voice" | "models" | "agent" | "projects" | "outro";

/** Category titles, in deck order. */
export const WRAPPED_CATEGORY_TITLES: Readonly<Record<WrappedCategory, string>> = {
	intro: "omp Wrapped",
	time: "Time & Devotion",
	voice: "Your Voice",
	models: "Model Explorer",
	agent: "The Agent at Work",
	projects: "Projects & Milestones",
	outro: "That's a wrap",
};

/** A labelled share of a whole (`value` 0–1) and its printed amount. */
export interface WrappedMeter {
	readonly label: string;
	readonly value: number;
	readonly text: string;
}

/** A point on a timeline: `at` 0–1 along it. */
export interface WrappedMoment {
	readonly at: number;
	readonly label: string;
	readonly sub?: string;
}

/** A row of a list visual: a lead (date, month), an optional bold mark, the text. */
export interface WrappedListRow {
	readonly lead: string;
	readonly mark?: string;
	readonly text: string;
	/** Drawn quoted and italic (a prompt's own words). */
	readonly quote?: boolean;
}

/** The small picture under a card's copy. */
export type WrappedVisual =
	| { readonly kind: "none" }
	/** The intro's starfield and its scrolling text. */
	| { readonly kind: "stars"; readonly scroller: string }
	/** A ring filled to `value` (0–1) around `label`, `caption` under it. */
	| { readonly kind: "ring"; readonly value: number; readonly label: string; readonly caption: string }
	/** Columns of `values` (scaled to their max), `hot` indexes highlighted; `second` a paired series. */
	| {
			readonly kind: "bars";
			readonly values: readonly number[];
			readonly labels: readonly string[];
			readonly hot: readonly number[];
			readonly peak?: string;
			readonly second?: readonly number[];
			readonly legend?: readonly [string, string];
	  }
	/** A shelf of `count` book spines. */
	| { readonly kind: "books"; readonly count: number; readonly caption?: string }
	/** Squares filled column by column, `rows` tall: 2 on, 1 dim, 0 off, null blank. */
	| {
			readonly kind: "grid";
			readonly cells: readonly (0 | 1 | 2 | null)[];
			readonly rows: number;
			readonly legend: readonly string[];
	  }
	/** One value per column joined by a line (null skips a column). */
	| { readonly kind: "line"; readonly values: readonly (number | null)[]; readonly labels: readonly string[] }
	| { readonly kind: "meters"; readonly rows: readonly WrappedMeter[] }
	/** Moments on a line; `span` the stretch between two of them drawn filled (0–1 each). */
	| {
			readonly kind: "timeline";
			readonly points: readonly WrappedMoment[];
			readonly span?: readonly [number, number];
			readonly caption?: string;
			readonly night?: boolean;
	  }
	| { readonly kind: "list"; readonly rows: readonly WrappedListRow[]; readonly dense?: boolean }
	| {
			readonly kind: "receipt";
			readonly title: string;
			readonly lines: readonly { readonly label: string; readonly value: string }[];
			readonly total: { readonly label: string; readonly value: string };
			readonly note: string;
	  }
	/** A single object: the Esc keycap or the swear jar. */
	| { readonly kind: "token"; readonly style: "key" | "jar"; readonly label: string; readonly caption?: string }
	/** A tree: one root, then `levels[i]` nodes on level i. */
	| { readonly kind: "tree"; readonly levels: readonly number[]; readonly caption?: string }
	/** Twelve months coloured by the era that held each (`months[i]` an index into `eras`, null none). */
	| {
			readonly kind: "eras";
			readonly months: readonly (number | null)[];
			readonly eras: readonly { readonly label: string; readonly from: number; readonly to: number }[];
	  }
	/** One square per item, grouped and coloured per group. */
	| { readonly kind: "dots"; readonly groups: readonly { readonly label: string; readonly count: number }[] }
	| { readonly kind: "summary"; readonly rows: readonly { readonly label: string; readonly value: string }[] };

/** One card of the deck. */
export interface WrappedCard {
	readonly id: string;
	readonly category: WrappedCategory;
	/** Its place within its category (`2/5`); empty on the intro and outro. */
	readonly ord: string;
	readonly kicker: string;
	readonly hero: string;
	readonly unit: string;
	readonly copy: string;
	readonly visual: WrappedVisual;
	readonly foot?: string;
}

// ─── Formatting ─────────────────────────────────────────────────────────────

const MONTHS = [
	"January",
	"February",
	"March",
	"April",
	"May",
	"June",
	"July",
	"August",
	"September",
	"October",
	"November",
	"December",
] as const;
const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"] as const;
const DAY_MS = 86_400_000;

/** `n` rounded, with thousands separators. */
function num(n: number): string {
	return Math.round(n).toLocaleString("en-US");
}

/** `n` with at most `digits` decimals, trailing zeros dropped. */
function dec(n: number, digits = 1): string {
	return n.toLocaleString("en-US", { maximumFractionDigits: digits });
}

function pct(share: number): string {
	return `${Math.round(share * 100)}%`;
}

function shortMonth(month: number): string {
	return MONTHS[month]!.slice(0, 3);
}

/** A local `YYYY-MM-DD` day as a local date. */
function dayDate(day: string): Date {
	const [y, m, d] = day.split("-").map(Number);
	return new Date(y!, (m ?? 1) - 1, d ?? 1);
}

/** The local `YYYY-MM-DD` of `date`. */
function dayKey(date: Date): string {
	const m = `${date.getMonth() + 1}`.padStart(2, "0");
	const d = `${date.getDate()}`.padStart(2, "0");
	return `${date.getFullYear()}-${m}-${d}`;
}

/** `May 25` (`long`) or `May 25` abbreviated to `Sep 22`. */
function dateLabel(at: Date, long = false): string {
	return `${long ? MONTHS[at.getMonth()] : shortMonth(at.getMonth())} ${at.getDate()}`;
}

/** `9 PM`, `10:17 AM`. */
function clockLabel(at: Date, minutes = true): string {
	const h = at.getHours();
	const m = at.getMinutes();
	const hour = h % 12 === 0 ? 12 : h % 12;
	const half = h < 12 ? "AM" : "PM";
	return minutes && m !== 0 ? `${hour}:${`${m}`.padStart(2, "0")} ${half}` : `${hour} ${half}`;
}

/** `$547,489`, or compact (`$2.84M`) from a million up when `compact`. */
function money(n: number, compact = false): string {
	if (compact && n >= 1_000_000) return `$${dec(n / 1_000_000, 2)}M`;
	if (compact && n >= 10_000) return `$${dec(n / 1000, 0)}K`;
	return `$${num(n)}`;
}

/** `1.1 billion`, `42 million`, else the number. */
function words(n: number): string {
	if (n >= 1e9) return `${dec(n / 1e9)} billion`;
	if (n >= 1e6) return `${dec(n / 1e6)} million`;
	return num(n);
}

/** Bytes as `14.9 GB` / `512 MB` / `48 KB`. */
function bytes(n: number): string {
	const units = ["bytes", "KB", "MB", "GB", "TB"];
	let value = n;
	let unit = 0;
	while (value >= 1024 && unit < units.length - 1) {
		value /= 1024;
		unit++;
	}
	return `${unit === 0 ? num(value) : dec(value, value >= 100 ? 0 : 1)} ${units[unit]}`;
}

/** `n thing` or `n things`. */
function plural(n: number, one: string, many = `${one}s`): string {
	return `${num(n)} ${n === 1 ? one : many}`;
}

/** A swear word with its first inner vowel starred (`f*ck`, `st*pid`); no vowel stars its second letter. */
export function censorWord(word: string): string {
	const chars = [...word];
	if (chars.length < 2) return "*";
	const vowel = chars.findIndex((ch, i) => i > 0 && "aeiouAEIOU".includes(ch));
	chars[vowel > 0 ? vowel : 1] = "*";
	return chars.join("");
}

// ─── Cards ──────────────────────────────────────────────────────────────────

/** Words a novel, a page and a tweet take, for the word-count card's unit. */
const NOVEL_WORDS = 90_000;
const PAGE_WORDS = 300;
const TWEET_WORDS = 40;
/** Characters in War and Peace, and a fast reader's characters a minute (about 270 words). */
const WAR_AND_PEACE_CHARS = 3_435_000;
const READING_CHARS_PER_MINUTE = 1_600;
/** Share of prompts after midnight (to 5 AM) from which the night-owl card shows; below it, the peak hour. */
const NIGHT_OWL_SHARE = 0.1;
/** Esc presses below which the Esc card praises patience instead. */
const ESC_MIN = 20;

type CardDraft = Omit<WrappedCard, "ord" | "category">;

/** The year's days, Jan 1 to `end`'s day, as local `YYYY-MM-DD` keys. */
function yearDays(report: WrappedReport): string[] {
	const first = new Date(report.start);
	const out: string[] = [];
	for (let i = 0; i < report.days; i++)
		out.push(dayKey(new Date(first.getFullYear(), first.getMonth(), first.getDate() + i)));
	return out;
}

/** `at` (a day or a time) as a 0–1 place along the year. */
function yearPlace(report: WrappedReport, at: number | string): number {
	const ms = typeof at === "string" ? dayDate(at).getTime() : at;
	return Math.max(0, Math.min(1, (ms - report.start) / Math.max(DAY_MS, report.days * DAY_MS)));
}

function timeCards(report: WrappedReport): CardDraft[] {
	const { time, year } = report;
	const cards: CardDraft[] = [];
	const monthLabels = MONTHS.map(m => m[0]!);
	if (time.hours >= 1) {
		const fullDays = Math.round(time.hours / 24);
		const weeks = Math.round(time.hours / 40);
		const parts = [
			fullDays >= 1 ? plural(fullDays, "full day") : "",
			weeks >= 1 ? `${num(weeks)} forty-hour work week${weeks === 1 ? "" : "s"}` : "",
		].filter(Boolean);
		const share = time.hours / Math.max(1, report.days * 24);
		cards.push({
			id: "hours",
			kicker: "Hours with omp",
			hero: num(time.hours),
			unit: time.hours === 1 ? "hour" : "hours",
			copy: `That's how long you and omp spent together in ${year}${parts.length > 0 ? `: ${parts.join(", or ")}` : ""}.`,
			visual: { kind: "ring", value: share, label: pct(share), caption: `of every hour of ${year}` },
			foot: "Parallel sessions merged on one timeline; 15-min idle gap.",
		});
	}
	const streak = time.longestStreak;
	if (streak && streak.days >= 2) {
		const current = time.currentStreak;
		const again =
			current && current.days >= 2 && current.from !== streak.from
				? `, and you're ${plural(current.days, "day")} into another streak right now.`
				: ".";
		const days = yearDays(report);
		const active = new Set(time.daily.map(d => d.day));
		const lead = days.length > 0 ? dayDate(days[0]!).getDay() : 0;
		const cells: (0 | 1 | 2 | null)[] = Array.from({ length: lead }, () => null);
		for (const day of days) cells.push(day >= streak.from && day <= streak.to ? 2 : active.has(day) ? 1 : 0);
		cards.push({
			id: "streak",
			kicker: "The streak",
			hero: num(streak.days),
			unit: "days in a row",
			copy: `${dateLabel(dayDate(streak.from), true)} to ${dateLabel(dayDate(streak.to), true)} without skipping a day. You showed up on ${num(time.activeDays)} of ${num(report.days)} days${again}`,
			visual: { kind: "grid", cells, rows: 7, legend: ["streak days", "other active days", "day off"] },
		});
	}
	const night = time.latestNight;
	if (night) {
		const start = new Date(night.start);
		const end = new Date(night.end);
		const hours = (night.end - night.start) / 3_600_000;
		const nextDay = end.getDate() !== start.getDate();
		cards.push({
			id: "latest-night",
			kicker: "Your latest night",
			hero: clockLabel(end),
			unit: "when you finally stopped",
			copy: `On ${dateLabel(start, true)} you sat down with omp at ${clockLabel(start, start.getMinutes() >= 10)}. Your last prompt came at ${clockLabel(end).replace(/ [AP]M$/, "")}${nextDay ? " the next morning" : ""}, ${dec(hours)} hours and ${plural(night.prompts, "prompt")} later.`,
			visual: {
				kind: "timeline",
				night: true,
				points: [
					{ at: 0, label: clockLabel(start) },
					{ at: 1, label: clockLabel(end) },
				],
				span: [0, 1],
				caption: `${plural(night.prompts, "prompt")} · ${dec(hours)} hours · no bedtime`,
			},
		});
	}
	const activeMonths = time.hoursByMonth.filter(h => h > 0).length;
	if (activeMonths >= 2) {
		const big = time.hoursByMonth.indexOf(Math.max(...time.hoursByMonth));
		const first = time.hoursByMonth.findIndex(h => h > 0);
		const firstHours = time.hoursByMonth[first]!;
		const bigHours = time.hoursByMonth[big]!;
		const ratio = bigHours / Math.max(1, firstHours);
		const growth =
			big === first
				? "You came in hot and never topped your first month."
				: `${MONTHS[first]} was ${plural(firstHours, "hour")}. By ${MONTHS[big]} you'd ${ratio >= 3 ? "more than tripled" : ratio >= 2 ? "more than doubled" : `grown it by ${pct(ratio - 1)}:`}${ratio >= 2 ? " it." : ` ${plural(bigHours, "hour")}.`}`;
		cards.push({
			id: "biggest-month",
			kicker: "Your biggest month",
			hero: MONTHS[big]!,
			unit: plural(bigHours, "hour"),
			copy: growth,
			visual: {
				kind: "bars",
				values: time.hoursByMonth,
				labels: monthLabels,
				hot: [big],
				peak: `${num(bigHours)}h`,
			},
		});
	}
	const prompts = time.promptsByHour.reduce((a, b) => a + b, 0);
	if (prompts > 0) {
		const late = time.promptsByHour.slice(0, 5).reduce((a, b) => a + b, 0);
		const hourLabels = time.promptsByHour.map((_, h) =>
			h % 6 === 0 ? clockLabel(new Date(2000, 0, 1, h), false) : "",
		);
		if (late / prompts >= NIGHT_OWL_SHARE) {
			cards.push({
				id: "night-owl",
				kicker: "Night owl",
				hero: pct(late / prompts),
				unit: "of prompts after midnight",
				copy: `${plural(late, "prompt")} between midnight and 5 AM. omp kept the lights on.`,
				visual: { kind: "bars", values: time.promptsByHour, labels: hourLabels, hot: [0, 1, 2, 3, 4] },
			});
		} else {
			const peak = time.promptsByHour.indexOf(Math.max(...time.promptsByHour));
			cards.push({
				id: "peak-hour",
				kicker: "Your hour",
				hero: clockLabel(new Date(2000, 0, 1, peak), false),
				unit: "your peak hour",
				copy: `${plural(time.promptsByHour[peak]!, "prompt")} in that hour alone. omp kept office hours with you.`,
				visual: { kind: "bars", values: time.promptsByHour, labels: hourLabels, hot: [peak] },
			});
		}
	}
	return cards;
}

/** The typed-word count in its best unit: novels, pages or tweets. */
function wordsUnit(typed: number): string {
	if (typed >= NOVEL_WORDS) return `${dec(typed / NOVEL_WORDS)} novels`;
	if (typed >= PAGE_WORDS * 4) return plural(Math.round(typed / PAGE_WORDS), "page");
	return `${plural(Math.max(1, Math.round(typed / TWEET_WORDS)), "tweet")}' worth`;
}

function voiceCards(report: WrappedReport): CardDraft[] {
	const { voice, time } = report;
	const cards: CardDraft[] = [];
	if (voice.typedWords >= 50) {
		const pasted = voice.pastedChars >= 1_000_000 ? ` Plus ${bytes(voice.pastedChars)} of pasted logs on top.` : "";
		cards.push({
			id: "words",
			kicker: "You wrote a library",
			hero: num(voice.typedWords),
			unit: "words typed",
			copy: `That's ${wordsUnit(voice.typedWords)}, all of them about code: ${plural(voice.prompts, "prompt")} on ${plural(time.activeDays, "different day")}.${pasted}`,
			visual: { kind: "books", count: Math.max(1, Math.min(16, Math.round(voice.typedWords / NOVEL_WORDS))) },
		});
	}
	const medians = voice.medianWordsByMonth;
	const known = medians.map((m, i) => [m, i] as const).filter((e): e is readonly [number, number] => e[0] !== null);
	if (known.length >= 2) {
		const [from, fromMonth] = known[0]!;
		const [to, toMonth] = known[known.length - 1]!;
		const trend =
			to < from
				? "You don't explain yourself anymore. You don't have to."
				: to > from
					? "You started spelling it out. omp appreciates the detail."
					: "Same length all year. You found your voice early.";
		cards.push({
			id: "sentences",
			kicker: "Finishing each other's sentences",
			hero: from === to ? num(from) : `${num(from)} → ${num(to)}`,
			unit: "words per prompt",
			copy: `In ${MONTHS[fromMonth]} your typical prompt was ${plural(from, "word")}. By ${MONTHS[toMonth]}, ${num(to)}. ${trend}`,
			visual: { kind: "line", values: medians, labels: MONTHS.map(m => m[0]!) },
		});
	}
	if (voice.swears > 0) {
		const [go, ...rest] = voice.topSwears;
		const quote = (s: { word: string; count: number }) => `“${censorWord(s.word)}” (${num(s.count)})`;
		const runners =
			rest.length > 0 ? ` Runners-up: ${rest.map(quote).join(rest.length === 2 ? " and " : ", ")}.` : "";
		cards.push({
			id: "swear-jar",
			kicker: "The swear jar",
			hero: money(voice.swears),
			unit: "owed at $1 a swear",
			copy: go ? `Your go-to: ${quote(go)}.${runners}` : "omp heard every one of them.",
			visual: { kind: "token", style: "jar", label: "SWEAR JAR" },
		});
	} else {
		cards.push({
			id: "swear-jar",
			kicker: "The swear jar",
			hero: "$0",
			unit: "clean mouth",
			copy: "Not a single swear all year. omp noticed, and it's grateful.",
			visual: { kind: "token", style: "jar", label: "EMPTY" },
		});
	}
	{
		const apology = voice.sorry > 0 ? ` You also apologized to it ${plural(voice.sorry, "time")}.` : "";
		const thanks =
			voice.thanks > 0
				? `Your agent did all the work and got a thanks once every ${plural(Math.round(voice.prompts / voice.thanks), "prompt")}.`
				: "Your agent did all the work and never once got a thanks.";
		const most = Math.max(1, voice.please, voice.thanks);
		cards.push({
			id: "manners",
			kicker: "Please & thank you",
			hero: `${num(voice.please)} : ${num(voice.thanks)}`,
			unit: "please : thank you",
			copy:
				voice.please + voice.thanks === 0
					? `No please, no thanks. Straight to business.${apology}`
					: `${thanks}${apology}`,
			visual: {
				kind: "meters",
				rows: [
					{ label: "please", value: voice.please / most, text: num(voice.please) },
					{ label: "thank you", value: voice.thanks / most, text: num(voice.thanks) },
				],
			},
		});
	}
	if (voice.esc >= ESC_MIN) {
		const peak = voice.escPeak;
		const worst = peak
			? ` Worst day: ${WEEKDAYS[dayDate(peak.day).getDay()]}, ${dateLabel(dayDate(peak.day))}, with ${plural(peak.count, "interruption")}.`
			: "";
		cards.push({
			id: "esc",
			kicker: "Esc key MVP",
			hero: num(voice.esc),
			unit: "times you hit Esc",
			copy: `${num(voice.esc / Math.max(1, time.activeDays))} per day. You don't wait for wrong answers.${worst}`,
			visual: { kind: "token", style: "key", label: "esc" },
		});
	} else {
		cards.push({
			id: "esc",
			kicker: "The patient one",
			hero: num(voice.esc),
			unit: voice.esc === 1 ? "time you hit Esc" : "times you hit Esc",
			copy: "You let omp finish what it started. Almost every time.",
			visual: { kind: "token", style: "key", label: "esc" },
		});
	}
	return cards;
}

/** Display names of the catalog's vendor classes the explorer card names. */
const LAB_NAMES: Readonly<Record<string, string>> = {
	anthropic: "Anthropic",
	openai: "OpenAI",
	google: "Google",
	xai: "xAI",
	meta: "Meta",
	mistral: "Mistral",
	deepseek: "DeepSeek",
	alibaba: "Qwen",
	moonshot: "Moonshot",
	zhipu: "Zhipu",
	other: "Open weights & others",
};

function modelCards(report: WrappedReport): CardDraft[] {
	const { models } = report;
	const cards: CardDraft[] = [];
	const top = models.top;
	const lastDay = report.time.daily.at(-1)?.day;
	if (top) {
		const share =
			top.share >= 0.1 ? `1 in ${Math.round(1 / top.share)}` : top.share >= 0.01 ? pct(top.share) : "A slice";
		const met = dateLabel(dayDate(top.met));
		const there =
			top.daysWith >= top.daysSince
				? `, and it was there on every one of the ${plural(top.daysSince, "day")} you coded.`
				: `, and showed up on ${num(top.daysWith)} of the ${plural(top.daysSince, "day")} you coded.`;
		const cells: (0 | 1 | 2 | null)[] = Array.from({ length: top.daysSince }, (_, i) => (i < top.daysWith ? 2 : 0));
		cards.push({
			id: "ride-or-die",
			kicker: "Ride or die",
			hero: num(top.prompts),
			unit: `prompts to ${top.model}`,
			copy: `${share} of everything you typed this year. You met on ${met}. Since then it took ${pct(top.shareSince)} of your prompts${there}`,
			visual: {
				kind: "grid",
				cells,
				rows: Math.max(1, Math.min(7, Math.ceil(top.daysSince / 14))),
				legend: [],
			},
			foot: `every square: a day since ${met} · ${top.daysWith >= top.daysSince ? `all ${num(top.daysSince)}` : `${num(top.daysWith)} of ${num(top.daysSince)}`} lit`,
		});
	}
	if (models.eras.length > 0) {
		const eras = models.eras;
		const last = eras[eras.length - 1]!;
		const months: (number | null)[] = Array.from({ length: 12 }, () => null);
		eras.forEach((era, i) => {
			for (let m = era.from; m <= era.to; m++) months[m - 1] = i;
		});
		cards.push({
			id: "eras",
			kicker: "Your eras",
			hero: plural(eras.length, "era"),
			unit: eras.length === 1 ? "one crown all year" : "one crown, many heads",
			copy:
				eras.length === 1
					? `${last.model} led every month you used omp. Loyal to the core.`
					: `The month's top model changed ${plural(eras.length - 1, "time")}. ${last.model} has held the crown since ${MONTHS[last.from - 1]}${last.share >= 0.5 ? `, with ${pct(last.share)} of your prompts` : ""}.`,
			visual: { kind: "eras", months, eras: eras.map(e => ({ label: e.model, from: e.from, to: e.to })) },
		});
	}
	if (models.models >= 3) {
		const labPrompts = models.labs.reduce((a, l) => a + l.prompts, 0);
		const lead = models.labs[0];
		const leadShare = lead ? lead.prompts / Math.max(1, labPrompts) : 0;
		const tail =
			lead && leadShare >= 0.4
				? `, yet ${pct(leadShare)} of your prompts went to just ${plural(lead.models, `${LAB_NAMES[lead.lab] ?? lead.lab} model`)}.`
				: ".";
		cards.push({
			id: "explorer",
			kicker: "The explorer",
			hero: num(models.models),
			unit: `models · ${plural(models.providers, "provider")}`,
			copy: `A new model every ${dec(report.days / models.models)} days. You prompted ${num(models.prompted)} of them yourself${tail}`,
			visual: {
				kind: "dots",
				groups: models.labs.map(l => ({ label: LAB_NAMES[l.lab] ?? l.lab, count: l.models })),
			},
		});
	}
	if (models.apiCost >= 1) {
		const caching =
			models.cacheSaved >= 1
				? `Prompt caching took ${money(models.cacheSaved, true)} off: ${pct(models.cacheHitRate)} of your input came straight from cache.`
				: "Every token at list price.";
		cards.push({
			id: "receipt",
			kicker: "The receipt",
			hero: money(models.apiCost),
			unit: "at API prices",
			copy: caching,
			visual: {
				kind: "receipt",
				title: `omp · ${report.year}`,
				lines: [
					{ label: "Model usage", value: money(models.apiCost + models.cacheSaved) },
					{ label: "Caching discount", value: `−${money(models.cacheSaved)}` },
					{ label: "Cache hit rate", value: `${dec(models.cacheHitRate * 100)}%` },
					{ label: "Requests", value: num(models.requests) },
				],
				total: { label: "API-equivalent", value: money(models.apiCost) },
				note: "Estimate at public API prices. Not your bill.",
			},
		});
	}
	if (models.champions >= 2) {
		const quick = models.quickChampions / models.champions >= 0.5;
		const run = models.topRun;
		let story = "";
		const points: WrappedMoment[] = [];
		if (top && run) {
			const running = run.to === lastDay;
			story = running
				? ` ${top.model} has been #1 every day for ${plural(run.days, "day")}.`
				: ` ${top.model} held #1 for ${plural(run.days, "day")} straight.`;
			const span = Math.max(1, dayDate(lastDay ?? run.to).getTime() - dayDate(top.met).getTime());
			const place = (day: string) =>
				Math.max(0, Math.min(1, (dayDate(day).getTime() - dayDate(top.met).getTime()) / span));
			points.push({ at: 0, label: dateLabel(dayDate(top.met)), sub: "hello" });
			points.push({ at: place(run.from), label: dateLabel(dayDate(run.from)), sub: "#1 streak starts" });
			points.push({
				at: place(run.to),
				label: running ? "today" : dateLabel(dayDate(run.to)),
				sub: `#1 for ${plural(run.days, "day")}`,
			});
		}
		cards.push({
			id: "first-prompt",
			kicker: "Love at first prompt",
			hero: `${num(models.quickChampions)} of ${num(models.champions)}`,
			unit: "daily #1s within 2 days",
			copy: `${quick ? "You don't do slow burns." : "You let them earn it."}${story}`,
			visual:
				points.length > 0 ? { kind: "timeline", points, span: [points[1]!.at, points[2]!.at] } : { kind: "none" },
		});
	}
	return cards;
}

function agentCards(report: WrappedReport): CardDraft[] {
	const { agent, voice } = report;
	const cards: CardDraft[] = [];
	if (agent.toolOutputChars >= 10_000) {
		const copies = agent.toolOutputChars / WAR_AND_PEACE_CHARS;
		const minutes = agent.toolOutputChars / READING_CHARS_PER_MINUTE;
		const years = minutes / (60 * 24 * 365.25);
		const reading =
			years >= 1
				? `${dec(years)} years`
				: minutes >= 60 * 24
					? plural(Math.round(minutes / (60 * 24)), "day")
					: plural(Math.max(1, Math.round(minutes / 60)), "hour");
		const worth =
			copies >= 1
				? `${plural(Math.round(copies), "copy", "copies")} of War and Peace`
				: `${num(agent.toolOutputChars / 2000)} pages`;
		cards.push({
			id: "read-library",
			kicker: "omp read a library",
			hero: bytes(agent.toolOutputChars),
			unit: "of tool output read",
			copy: `File contents, grep hits, command output: ${worth}. A human reading nonstop would need ${reading}.`,
			visual: { kind: "books", count: Math.max(1, Math.min(18, Math.round(Math.log2(copies + 1) * 1.5))) },
			foot: copies >= 1 ? `…and ${num(copies)} shelves' worth` : undefined,
		});
	}
	const lead = agent.topTools[0];
	if (lead && agent.toolCalls > 0) {
		const most = lead.calls;
		cards.push({
			id: "top-tools",
			kicker: "Your top tools",
			hero: lead.name,
			unit: `#1 tool · ${pct(lead.calls / agent.toolCalls)} of all calls`,
			copy: `Your agent's greatest hits of ${report.year}.`,
			visual: {
				kind: "meters",
				rows: agent.topTools.map((t, i) => ({
					label: `${i + 1}  ${t.name}`,
					value: t.calls / most,
					text:
						t.calls >= 1e6
							? `${dec(t.calls / 1e6, 2)}M`
							: t.calls >= 1e4
								? `${dec(t.calls / 1e3, 0)}K`
								: num(t.calls),
				})),
			},
		});
	}
	if (agent.toolCalls > 0 && voice.prompts > 0) {
		const ratio = agent.toolCalls / voice.prompts;
		cards.push({
			id: "type-once",
			kicker: "You type once",
			hero: ratio >= 10 ? num(ratio) : dec(ratio),
			unit: ratio === 1 ? "tool call per prompt" : "tool calls per prompt",
			copy: `You typed ${plural(voice.prompts, "prompt")}. omp answered with ${plural(agent.toolCalls, "tool call")}.`,
			visual: { kind: "tree", levels: [Math.max(1, Math.min(13, Math.round(ratio)))], caption: "one prompt" },
		});
	}
	if (agent.subagents >= 2) {
		const swarm = agent.swarm;
		const biggest =
			swarm && swarm.size >= 2
				? ` Biggest swarm: ${plural(swarm.size, "agent")} ${swarm.title ? `in “${swarm.title}”` : "in one session"} (${dateLabel(new Date(swarm.at))}).`
				: "";
		cards.push({
			id: "army",
			kicker: "Your army",
			hero: num(agent.subagents),
			unit: "subagents spawned",
			copy: `Work you handed off, and omp handed off again.${biggest}`,
			visual: {
				kind: "tree",
				levels: agent.subagents >= 50 ? [7, 21] : [Math.min(agent.subagents, 7)],
				caption: swarm ? `${num(swarm.size)} at once` : undefined,
			},
		});
	}
	const marathon = agent.marathon;
	if (marathon && marathon.toolCalls >= 20) {
		const at = new Date(marathon.at);
		cards.push({
			id: "marathon",
			kicker: "Your marathon",
			hero: num(marathon.toolCalls),
			unit: "tool calls, one session",
			copy: `${marathon.title ? `“${marathon.title}”` : "Your longest session"} started ${dateLabel(at)} and ran for ${dec(marathon.hours)} hours.`,
			visual: {
				kind: "timeline",
				points: [
					{ at: 0, label: `${WEEKDAYS[at.getDay()]!.slice(0, 3)} ${dateLabel(at)} · ${clockLabel(at)}` },
					{ at: 1, label: `+${dec(marathon.hours)} h` },
				],
				span: [0, 1],
				caption: marathon.tokens > 0 ? `${words(marathon.tokens)} tokens through one session` : undefined,
			},
		});
	}
	return cards;
}

function projectCards(report: WrappedReport): CardDraft[] {
	const { projects, voice, time } = report;
	const cards: CardDraft[] = [];
	const first = voice.first;
	if (projects.milestones.length > 0) {
		const at = first ? new Date(first.at) : undefined;
		const last = projects.milestones[projects.milestones.length - 1]!;
		cards.push({
			id: "milestones",
			kicker: "Your year in milestones",
			hero: num(voice.prompts),
			unit: "prompts, one at a time",
			copy: at
				? `It started ${first?.text ? `with “${first.text}” ` : ""}on ${dateLabel(at)} at ${clockLabel(at)}.`
				: "One prompt at a time.",
			visual: {
				kind: "list",
				rows: projects.milestones.map(m => ({
					lead: dateLabel(new Date(m.at)),
					mark: `#${num(m.n)}`,
					text: m.text ?? (m === last && m.n === voice.prompts && m.n > 1 ? "still going" : ""),
					quote: m.text !== null,
				})),
			},
		});
	}
	const lead = projects.top[0];
	if (lead) {
		const most = lead.days;
		cards.push({
			id: "project",
			kicker: "Ride-or-die project",
			hero: plural(lead.days, "day"),
			unit: `in ${lead.name}`,
			copy: `${pct(lead.days / Math.max(1, time.activeDays))} of the days you used omp, you were in ${lead.name}.${projects.projects >= 2 ? ` It got ${pct(projects.topShare)} of everything you typed.` : ""}`,
			visual: {
				kind: "meters",
				rows: projects.top.map(p => ({ label: p.name, value: p.days / most, text: `${num(p.days)}d` })),
			},
		});
	}
	const titled = projects.titles.filter(t => t !== null).length;
	if (titled >= 3) {
		cards.push({
			id: "titles",
			kicker: `Your year in ${titled} sessions`,
			hero: plural(titled, "title"),
			unit: "",
			copy: "One session per month, the one you talked to most.",
			visual: {
				kind: "list",
				dense: true,
				rows: projects.titles.flatMap((t, i) => (t === null ? [] : [{ lead: shortMonth(i), text: t }])),
			},
		});
	}
	const back = projects.comeback;
	if (back && back.days >= 14) {
		cards.push({
			id: "comeback",
			kicker: "The comeback",
			hero: plural(back.days, "day"),
			unit: `away from ${back.project}`,
			copy: `You left on ${dateLabel(dayDate(back.from), true)} and came back on ${dateLabel(dayDate(back.to), true)}. Some things are worth returning to.`,
			visual: {
				kind: "timeline",
				points: [
					{ at: yearPlace(report, back.from), label: dateLabel(dayDate(back.from)) },
					{ at: yearPlace(report, back.to), label: dateLabel(dayDate(back.to)) },
				],
				span: [yearPlace(report, back.from), yearPlace(report, back.to)],
				caption: `${num(back.days)} days apart`,
			},
		});
	}
	const requests = projects.requestsByMonth;
	const typed = projects.promptsByMonth;
	const firstMonth = requests.findIndex((r, i) => r > 0 && typed[i]! > 0);
	if (firstMonth >= 0 && requests.filter(r => r > 0).length >= 3) {
		const peak = requests.indexOf(Math.max(...requests));
		const growth = requests[peak]! / requests[firstMonth]!;
		const typedGrowth = typed[peak]! / Math.max(1, typed[firstMonth]!);
		if (peak !== firstMonth && growth >= 1.5) {
			const same =
				typedGrowth < 1.5
					? `You typed about as much in ${MONTHS[peak]} as in ${MONTHS[firstMonth]} (${dec(typedGrowth)}×).`
					: `You typed ${dec(typedGrowth)}× more in ${MONTHS[peak]} than in ${MONTHS[firstMonth]}.`;
			cards.push({
				id: "growth",
				kicker: "Growth curve",
				hero: `${dec(growth)}×`,
				unit: typedGrowth < 1.5 ? "more omp, same you" : "more omp",
				copy: `${same} omp did ${dec(growth)}× more with it: ${num(requests[firstMonth]!)} requests became ${num(requests[peak]!)}.`,
				visual: {
					kind: "bars",
					values: requests,
					second: typed,
					labels: MONTHS.map(m => m[0]!),
					hot: [peak],
					legend: ["omp requests", "your prompts"],
				},
			});
		}
	}
	return cards;
}

/** The deck's cards for `report`: the intro, every category's cards that have something to show, the outro. */
export function buildWrappedCards(report: WrappedReport): WrappedCard[] {
	const { year, time, voice, models, projects } = report;
	const cards: WrappedCard[] = [
		{
			id: "intro",
			category: "intro",
			ord: "",
			kicker: "omp crew presents",
			hero: `${year}`,
			unit: `omp Wrapped ${year}`,
			copy: `${plural(time.activeDays, "day")}. ${plural(voice.prompts, "prompt")}. One terminal. Here's your year.`,
			visual: {
				kind: "stars",
				scroller: `*** omp Wrapped ${year} *** cracked by the omp crew *** ${plural(time.hours, "hour")} · ${plural(voice.prompts, "prompt")} · ${plural(models.models, "model")} *** greetz to every subagent who never complained *** press → to start ***`,
			},
		},
	];
	const categories: [WrappedCategory, CardDraft[]][] = [
		["time", timeCards(report)],
		["voice", voiceCards(report)],
		["models", modelCards(report)],
		["agent", agentCards(report)],
		["projects", projectCards(report)],
	];
	for (const [category, drafts] of categories)
		drafts.forEach((draft, i) => {
			cards.push({ ...draft, category, ord: `${i + 1}/${drafts.length}` });
		});
	const summary: { label: string; value: string }[] = [
		{ label: "Hours", value: num(time.hours) },
		{ label: "Prompts", value: num(voice.prompts) },
	];
	if (models.top) summary.push({ label: "Top model", value: models.top.model });
	if (projects.top[0]) summary.push({ label: "Top project", value: projects.top[0].name });
	if (time.longestStreak) summary.push({ label: "Longest streak", value: plural(time.longestStreak.days, "day") });
	cards.push({
		id: "outro",
		category: "outro",
		ord: "",
		kicker: `omp Wrapped ${year}`,
		hero: "GG",
		unit: "that's a wrap",
		copy: `Thanks for building with omp. See you in ${year + 1}.`,
		visual: { kind: "summary", rows: summary },
	});
	return cards;
}

/** The offer's one-line teaser: `3,951 hours · 84,993 prompts · 319 days`. */
export function wrappedTeaser(report: WrappedReport): string {
	return [
		plural(report.time.hours, "hour"),
		plural(report.voice.prompts, "prompt"),
		plural(report.time.activeDays, "day"),
	].join(" · ");
}

// ─── Deck ───────────────────────────────────────────────────────────────────

/** A card change in flight: `from` leaving, `to` arriving, `dir` 1 forward, -1 back, since `at` (ms). */
export interface WrappedTransition {
	readonly from: number;
	readonly to: number;
	readonly dir: 1 | -1;
	readonly at: number;
}

/** What a key does on the deck. */
export type WrappedKeyAction = "next" | "prev" | "pause" | "mute" | "star" | "share" | "video" | "close";

/** What the deck's share is saved as: an animated GIF (`g`), or an MP4 with the keygen tune (`v`). */
export type WrappedShareFormat = "gif" | "mp4";

/** The deck action of key `id`, if it has one. */
export function wrappedKeyAction(id: string): WrappedKeyAction | undefined {
	switch (id) {
		case "right":
		case "space":
		case "enter":
		case "l":
			return "next";
		case "left":
		case "h":
			return "prev";
		case "p":
			return "pause";
		case "m":
			return "mute";
		case "s":
			return "star";
		case "g":
			return "share";
		case "v":
			return "video";
		case "escape":
		case "q":
			return "close";
		default:
			return undefined;
	}
}

/** Options of a {@link WrappedDeck}. */
export interface WrappedDeckOptions {
	readonly music?: MusicHandle;
	/** Clock in ms (default `Date.now`). */
	readonly now?: () => number;
	/** The deck was asked to close (esc, q). */
	readonly onClose?: () => void;
	/** Ids of the cards that can be shared (default: none can). */
	readonly shareable?: ReadonlySet<string>;
	/** Save the cards `ids` (in deck order) as a GIF (`g`) or a video (`v`); report the outcome with {@link WrappedDeck.say}. */
	readonly onShare?: (ids: readonly string[], format: WrappedShareFormat) => void;
}

/**
 * The presentation's state: the card shown, the auto-advance timer (paused and resumed where it stopped), the
 * card change animating, mute, the cards starred for sharing and a passing notice. It stops on the last card.
 */
export class WrappedDeck {
	readonly cards: readonly WrappedCard[];
	readonly #index = signal(0);
	readonly #paused = signal(false);
	readonly #muted = signal(false);
	readonly #transition = signal<WrappedTransition | undefined>(undefined);
	readonly #starred = signal<ReadonlySet<string>>(new Set());
	readonly #notice = signal<string | undefined>(undefined);
	readonly #now: () => number;
	readonly #music: MusicHandle | undefined;
	readonly #onClose: (() => void) | undefined;
	readonly #shareable: ReadonlySet<string>;
	readonly #onShare: ((ids: readonly string[], format: WrappedShareFormat) => void) | undefined;
	/** When the shown card's timer started, moved forward by the time spent paused. */
	#shownAt: number;
	#pausedAt: number | undefined;
	#advance: Timer | undefined;
	#settle: Timer | undefined;
	#unsay: Timer | undefined;
	#disposed = false;

	constructor(cards: readonly WrappedCard[], options: WrappedDeckOptions = {}) {
		this.cards = cards;
		this.#now = options.now ?? Date.now;
		this.#music = options.music;
		this.#onClose = options.onClose;
		this.#shareable = options.shareable ?? new Set();
		this.#onShare = options.onShare;
		this.#muted.set(options.music?.muted ?? false);
		this.#shownAt = this.#now();
		this.#schedule();
	}

	/** Index of the card shown. */
	readonly index: Accessor<number> = () => this.#index();
	readonly paused: Accessor<boolean> = () => this.#paused();
	readonly muted: Accessor<boolean> = () => this.#muted();
	/** The card change animating, if any. */
	readonly transition: Accessor<WrappedTransition | undefined> = () => this.#transition();
	/** Ids of the cards starred for sharing. */
	readonly starred: Accessor<ReadonlySet<string>> = () => this.#starred();
	/** The passing notice, if one is up. */
	readonly notice: Accessor<string | undefined> = () => this.#notice();

	/** The card shown. */
	card(): WrappedCard {
		return this.cards[this.#index()]!;
	}

	/** How far the shown card's timer ran, 0–1 (1 on the last card once it ran out). */
	progress(now = this.#now()): number {
		const at = this.#pausedAt ?? now;
		return Math.max(0, Math.min(1, (at - this.#shownAt) / WRAPPED_CARD_MS));
	}

	/** When the shown card's timer started (ms, pauses excluded). */
	shownAt(): number {
		return this.#shownAt;
	}

	next(): void {
		this.go(this.#index() + 1);
	}

	prev(): void {
		this.go(this.#index() - 1);
	}

	/** Show card `to` (clamped); a change animates and restarts the timer. */
	go(to: number): void {
		if (this.#disposed) return;
		const from = this.#index();
		const target = Math.max(0, Math.min(this.cards.length - 1, to));
		if (target === from) return;
		const now = this.#now();
		this.#shownAt = now;
		if (this.#pausedAt !== undefined) this.#pausedAt = now;
		this.#transition.set({ from, to: target, dir: target > from ? 1 : -1, at: now });
		this.#index.set(target);
		clearTimeout(this.#settle);
		this.#settle = setTimeout(() => this.#transition.set(undefined), WRAPPED_TRANSITION_MS);
		this.#schedule();
	}

	togglePause(): void {
		if (this.#disposed) return;
		const now = this.#now();
		if (this.#pausedAt === undefined) {
			this.#pausedAt = now;
			this.#paused.set(true);
		} else {
			this.#shownAt += now - this.#pausedAt;
			this.#pausedAt = undefined;
			this.#paused.set(false);
		}
		this.#schedule();
	}

	toggleMute(): void {
		const muted = !this.#muted();
		this.#muted.set(muted);
		this.#music?.setMuted(muted);
	}

	/** Star the shown card for sharing, or unstar it; a card showing private text cannot be starred. */
	toggleStar(): void {
		const id = this.card().id;
		if (!this.#shareable.has(id)) {
			this.say("Your own words stay out of both GIFs and videos");
			return;
		}
		const starred = new Set(this.#starred());
		if (!starred.delete(id)) starred.add(id);
		this.#starred.set(starred);
		this.say(
			starred.size === 0
				? "No stars · save this card: g for GIF, v for video"
				: `★ ${starred.size} starred · g saves ${starred.size === 1 ? "it" : "them"} as a GIF, v as a video`,
		);
	}

	/** Save the starred cards, or the shown one when none is starred, as a GIF or a video. */
	share(format: WrappedShareFormat = "gif"): void {
		if (!this.#onShare) return;
		const starred = this.#starred();
		const ids = starred.size > 0 ? this.cards.filter(card => starred.has(card.id)).map(card => card.id) : [];
		if (ids.length === 0) {
			const id = this.card().id;
			if (!this.#shareable.has(id)) {
				this.say(
					`This card shows your own words: star others with s, then save them with ${format === "gif" ? "g" : "v"}`,
				);
				return;
			}
			ids.push(id);
		}
		this.#onShare(ids, format);
	}

	/** Show `text` as the deck's notice for a few seconds, or until the next notice when `hold`. */
	say(text: string, hold = false): void {
		if (this.#disposed) return;
		this.#notice.set(text);
		clearTimeout(this.#unsay);
		this.#unsay = hold ? undefined : setTimeout(() => this.#notice.set(undefined), WRAPPED_NOTICE_MS);
	}

	/** Run key `id`'s action; whether the key was the deck's. */
	key(id: string): boolean {
		const action = wrappedKeyAction(id);
		if (!action) return false;
		this.run(action);
		return true;
	}

	run(action: WrappedKeyAction): void {
		if (action === "next") this.next();
		else if (action === "prev") this.prev();
		else if (action === "pause") this.togglePause();
		else if (action === "mute") this.toggleMute();
		else if (action === "star") this.toggleStar();
		else if (action === "share") this.share();
		else if (action === "video") this.share("mp4");
		else this.#onClose?.();
	}

	/** Stop the timers; the deck no longer moves. */
	dispose(): void {
		this.#disposed = true;
		clearTimeout(this.#advance);
		clearTimeout(this.#settle);
		clearTimeout(this.#unsay);
	}

	#schedule(): void {
		clearTimeout(this.#advance);
		this.#advance = undefined;
		if (this.#disposed || this.#pausedAt !== undefined || this.#index() >= this.cards.length - 1) return;
		const left = Math.max(0, this.#shownAt + WRAPPED_CARD_MS - this.#now());
		this.#advance = setTimeout(() => this.next(), left);
	}
}
