/**
 * omp Wrapped: one calendar year of the stats database folded into a {@link WrappedReport}.
 *
 * Every figure comes from the rollups (`message_rollup`, `tool_rollup`, `session_rollup`), indexed ranges of
 * `user_messages` / `messages`, one JS pass over the year's human prompts, and `history.db` session titles.
 *
 * "Human prompts" are `user_messages` rows of main session files (nested files are subagent and advisor
 * assignments) outside temp/test locations. Agent-sent and synthetic user messages never reach the table: the
 * parser drops them at ingest. Prompts a harness sends through RPC/SDK are indistinguishable from typed ones.
 */
import { Database } from "bun:sqlite";
import * as os from "node:os";
import * as path from "node:path";
import { classifyModel } from "@oh-my-pi/pi-catalog/compat/taxonomy";
import {
	bareModelId,
	getBundledModelReferenceIndex,
	resolveModelReference,
	stripBracketedModelIdAffixes,
} from "@oh-my-pi/pi-catalog/identity";
import { getHistoryDbPath, logger } from "@oh-my-pi/pi-utils";
import { initDb } from "./db";
import { refreshRollups } from "./rollup";
import type { WrappedDayCount, WrappedReport, WrappedSpan } from "./shared-types";
import { PROFANITY } from "./user-metrics";

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
/** Idle gap that still joins two activities into one sitting. */
const SITTING_GAP_MS = 15 * 60_000;
/** Prompts longer than this are pastes, not typing. */
const TYPED_MAX_CHARS = 1000;
/** A month needs this many prompts for a median. */
const MEDIAN_MIN_PROMPTS = 20;
/** Longest prompt quoted on a card. */
const QUOTE_MAX_CHARS = 40;
const MILESTONES = [1, 1000, 10_000, 25_000, 50_000, 75_000, 100_000, 250_000, 500_000, 1_000_000];
const COMEBACK_MIN_DAYS = 14;
/** A model counts as a quick champion when it led a day within this many days of its first prompt. */
const QUICK_CHAMPION_DAYS = 2;
const SESSIONS_MARKER = "/sessions/";

const PROFANITY_RE = new RegExp(String.raw`\b(?:${PROFANITY.join("|")})\b`, "gi");
const PLEASE_RE = /\b(?:please|pls|plz)\b/i;
const THANKS_RE = /\b(?:thanks|thank you|thx|ty|tysm)\b/i;
const SORRY_RE = /\bsorry\b/i;
/** Credentials vocabulary and key-shaped runs: a prompt matching either is never quoted. */
const SECRET_WORD_RE = /\b(?:pass(?:word|wd|phrase)?|secret|token|api[-_ ]?key|bearer|ssh-\w+|sk-\w+)/i;
const SECRET_RUN_RE = /[A-Za-z0-9+/=_-]{20,}|\d{6,}|@\S+\.\S/;
const LEADING_GLYPHS_RE = /^[\p{Co}\s]+/u;
/** A numbered copy of a folder (`name.variant_3`, `name_12`), folded into its stem. */
const NUMBERED_COPY_RE = /[._-]\d+$/;

/** Temp roots whose transcripts and folders are test or scratch runs. */
const TEMP_ROOTS = [
	...new Set(["/tmp/", "/private/tmp/", "/var/folders/", "/private/var/", `${path.resolve(os.tmpdir())}/`]),
];

interface PromptRow {
	timestamp: number;
	session_file: string;
	folder: string;
	model: string | null;
	provider: string | null;
	chars: number;
	words: number;
	profanity: number;
	prose: string;
}

interface RollupRow {
	bucket: number;
	model: string;
	provider: string;
	folder: string;
	conv: number;
	requests: number;
	cost_total: number;
	no_cache_input_cost: number;
	cached_prompt_cost: number;
	cache_read_tokens: number;
	input_tokens: number;
	first_ts: number;
	last_ts: number;
}

interface SessionRow {
	session_file: string;
	started_at: number;
	ended_at: number;
	tool_calls: number;
	total_tokens: number;
}

/** Catalog identity of one wire (provider, model) pair. */
interface ModelInfo {
	/** Identity key shared by every provider and variant of the model; null for junk/test models. */
	key: string | null;
	lab: string;
	/** Effort or thinking variant: a worse source for the display name. */
	variant: boolean;
	/** Affix-stripped wire id, for name lookup. */
	id: string;
}

interface ModelTally {
	key: string;
	lab: string;
	prompts: number;
	firstDay: number;
	/** Prompts per day of the year. */
	days: Uint32Array;
}

interface ProjectTally {
	prompts: number;
	days: Uint8Array;
	latestTs: number;
	latestFile: string;
	folder: string;
}

interface SessionTally {
	prompts: number;
	first: number;
}

/** Local calendar of one year: day boundaries, keys and months. */
class YearCalendar {
	readonly start: number;
	readonly stop: number;
	/** Local midnights from Jan 1 through Jan 1 of the next year. */
	readonly #midnights: number[] = [];
	readonly #months: number[] = [];

	constructor(readonly year: number) {
		for (let d = 0; ; d++) {
			const date = new Date(year, 0, 1 + d);
			this.#midnights.push(date.getTime());
			if (date.getFullYear() !== year) break;
			this.#months.push(date.getMonth());
		}
		this.start = this.#midnights[0];
		this.stop = this.#midnights[this.#midnights.length - 1];
	}

	get days(): number {
		return this.#months.length;
	}

	/** Day of the year (0-based) holding `ts`; `ts` must lie in the year. */
	dayOf(ts: number): number {
		const last = this.#months.length - 1;
		let day = Math.min(last, Math.max(0, Math.floor((ts - this.start) / DAY_MS)));
		while (day > 0 && this.#midnights[day] > ts) day--;
		while (day < last && this.#midnights[day + 1] <= ts) day++;
		return day;
	}

	monthOfDay(day: number): number {
		return this.#months[day];
	}

	midnight(day: number): number {
		return this.#midnights[day];
	}

	/** `YYYY-MM-DD` of a day of the year. */
	key(day: number): string {
		const date = new Date(this.year, 0, 1 + day);
		return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
	}

	span(from: number, to: number): WrappedSpan {
		return { from: this.key(from), to: this.key(to), days: to - from + 1 };
	}
}

/**
 * The Wrapped report of `year` from the stats database, or null when the year has no human prompts.
 * Expects sessions already synced; rolls any dirty rollup hours first.
 */
export async function computeWrappedReport(year: number): Promise<WrappedReport | null> {
	const db = await initDb();
	await refreshRollups();
	return computeWrappedReportFrom(db, year, getHistoryDbPath());
}

/** {@link computeWrappedReport} over an open stats database, reading it (and `historyDbPath`) only. */
export async function computeWrappedReportFrom(
	db: Database,
	year: number,
	historyDbPath: string,
): Promise<WrappedReport | null> {
	const cal = new YearCalendar(year);
	const prompts = (
		db
			.query(
				`SELECT timestamp, session_file, folder, model, provider, chars, words, profanity, prose
				FROM user_messages
				WHERE timestamp >= ? AND timestamp < ? AND session_file NOT GLOB '*/sessions/*/*/*'
				ORDER BY timestamp, entry_id`,
			)
			.all(cal.start, cal.stop) as PromptRow[]
	).filter(row => !isTempFolder(row.folder) && !isTempPath(row.session_file));
	if (prompts.length === 0) return null;

	const models = new ModelCatalog();
	const homeKey = trimFolder(os.homedir().replaceAll(path.sep, "-"));
	const projectKeys = new Map<string, string | null>();
	const projectOf = (folder: string): string | null => {
		let key = projectKeys.get(folder);
		if (key === undefined) {
			key = projectKey(folder, homeKey);
			projectKeys.set(folder, key);
		}
		return key;
	};

	// --- One pass over the human prompts. ---
	const daily = new Uint32Array(cal.days);
	const promptsByHour = Array.from({ length: 24 }, () => 0);
	const promptsByMonth = Array.from({ length: 12 }, () => 0);
	const wordsByMonth: number[][] = Array.from({ length: 12 }, () => []);
	const swearWords = new Map<string, number>();
	const modelTallies = new Map<string, ModelTally>();
	const attributedByDay = new Uint32Array(cal.days);
	const projects = new Map<string, ProjectTally>();
	const sessions = new Map<string, SessionTally>();
	const milestones: WrappedReport["projects"]["milestones"] = [];
	const promptTimes = new Float64Array(prompts.length);
	let typedWords = 0;
	let pastedChars = 0;
	let swears = 0;
	let please = 0;
	let thanks = 0;
	let sorry = 0;
	let milestoneIndex = 0;

	for (let i = 0; i < prompts.length; i++) {
		const row = prompts[i];
		const ts = row.timestamp;
		const day = cal.dayOf(ts);
		const month = cal.monthOfDay(day);
		promptTimes[i] = ts;
		daily[day]++;
		promptsByHour[new Date(ts).getHours()]++;
		promptsByMonth[month]++;
		wordsByMonth[month].push(row.words);
		if (row.chars <= TYPED_MAX_CHARS) typedWords += row.words;
		else pastedChars += row.chars;

		const prose = row.prose;
		if (row.profanity > 0) {
			swears += row.profanity;
			for (const match of prose.matchAll(PROFANITY_RE)) {
				const word = match[0].toLowerCase();
				swearWords.set(word, (swearWords.get(word) ?? 0) + 1);
			}
		}
		if (PLEASE_RE.test(prose)) please++;
		if (THANKS_RE.test(prose)) thanks++;
		if (SORRY_RE.test(prose)) sorry++;

		if (milestoneIndex < MILESTONES.length && MILESTONES[milestoneIndex] === i + 1) {
			milestones.push({ n: i + 1, at: ts, text: quotable(row) });
			milestoneIndex++;
		}

		if (row.model) {
			const info = models.identify(row.provider ?? "", row.model, 1);
			if (info.key !== null) {
				let tally = modelTallies.get(info.key);
				if (!tally) {
					tally = { key: info.key, lab: info.lab, prompts: 0, firstDay: day, days: new Uint32Array(cal.days) };
					modelTallies.set(info.key, tally);
				}
				tally.prompts++;
				tally.days[day]++;
				attributedByDay[day]++;
			}
		}

		const project = projectOf(row.folder);
		if (project !== null) {
			let tally = projects.get(project);
			if (!tally) {
				tally = { prompts: 0, days: new Uint8Array(cal.days), latestTs: 0, latestFile: "", folder: row.folder };
				projects.set(project, tally);
			}
			tally.prompts++;
			tally.days[day] = 1;
			tally.latestTs = ts;
			tally.latestFile = row.session_file;
			tally.folder = row.folder;
		}

		const session = sessions.get(row.session_file);
		if (session) session.prompts++;
		else sessions.set(row.session_file, { prompts: 1, first: ts });
	}
	const firstRow = prompts[0];
	const lastRow = prompts[prompts.length - 1];
	if (milestones[milestones.length - 1]?.n !== prompts.length) {
		milestones.push({ n: prompts.length, at: lastRow.timestamp, text: quotable(lastRow) });
	}

	// --- Requests, cost and main conversation activity from the request rollup. ---
	const rollup = db
		.query(
			`SELECT bucket, model, provider, folder, agent_type = 'main' AND purpose IS NULL AS conv, requests,
				cost_total, no_cache_input_cost, cached_prompt_cost, cache_read_tokens, input_tokens, first_ts, last_ts
			FROM message_rollup WHERE bucket >= ? AND bucket < ?`,
		)
		.all(cal.start, cal.stop) as RollupRow[];
	const tempFolders = new Map<string, boolean>();
	const requestsByMonth = Array.from({ length: 12 }, () => 0);
	const trafficModels = new Set<string>();
	const providers = new Set<string>();
	const convStarts: number[] = [];
	const convEnds: number[] = [];
	let requests = 0;
	let apiCost = 0;
	let noCacheInputCost = 0;
	let cachedPromptCost = 0;
	let cacheRead = 0;
	let input = 0;
	for (const row of rollup) {
		let temp = tempFolders.get(row.folder);
		if (temp === undefined) {
			temp = isTempFolder(row.folder);
			tempFolders.set(row.folder, temp);
		}
		if (temp) continue;
		if (row.conv) {
			convStarts.push(row.first_ts);
			convEnds.push(Math.min(row.last_ts, cal.stop - 1));
		}
		requests += row.requests;
		requestsByMonth[cal.monthOfDay(cal.dayOf(row.bucket))] += row.requests;
		apiCost += row.cost_total;
		noCacheInputCost += row.no_cache_input_cost;
		cachedPromptCost += row.cached_prompt_cost;
		cacheRead += row.cache_read_tokens;
		input += row.input_tokens;
		const info = models.identify(row.provider, row.model, row.requests);
		if (info.key === null) continue;
		trafficModels.add(info.key);
		providers.add(row.provider);
	}
	for (const key of modelTallies.keys()) trafficModels.add(key);

	// --- Time. ---
	const sittings = mergeSittings(convStarts, convEnds, promptTimes);
	const hoursByMonth = Array.from({ length: 12 }, () => 0);
	let hours = 0;
	let end = lastRow.timestamp;
	for (const sitting of sittings) {
		const span = (sitting.end - sitting.start) / HOUR_MS;
		hours += span;
		hoursByMonth[cal.monthOfDay(cal.dayOf(sitting.start))] += span;
		if (sitting.end > end) end = sitting.end;
	}
	const endDay = cal.dayOf(end);
	const activeDays: number[] = [];
	for (let d = 0; d < cal.days; d++) if (daily[d] > 0) activeDays.push(d);
	const streaks = runs(activeDays);
	let longestStreak: WrappedSpan | null = null;
	let currentStreak: WrappedSpan | null = null;
	for (const run of streaks) {
		if (!longestStreak || run.to - run.from + 1 > longestStreak.days) longestStreak = cal.span(run.from, run.to);
		if (run.to === endDay) currentStreak = cal.span(run.from, run.to);
	}

	// --- Voice: Esc presses. ---
	const escByDay = new Uint32Array(cal.days);
	let esc = 0;
	const aborted = db
		.query(
			`SELECT timestamp, folder FROM messages
			WHERE stop_reason = 'aborted' AND timestamp >= ? AND timestamp < ? AND agent_type = 'main' AND purpose IS NULL`,
		)
		.all(cal.start, cal.stop) as { timestamp: number; folder: string }[];
	for (const row of aborted) {
		let temp = tempFolders.get(row.folder);
		if (temp === undefined) {
			temp = isTempFolder(row.folder);
			tempFolders.set(row.folder, temp);
		}
		if (temp) continue;
		esc++;
		escByDay[cal.dayOf(row.timestamp)]++;
	}
	let escPeak: WrappedDayCount | null = null;
	for (let d = 0; d < cal.days; d++) {
		if (escByDay[d] > (escPeak?.count ?? 0)) escPeak = { day: cal.key(d), count: escByDay[d] };
	}

	// --- Agent: tools and sessions. ---
	const tools = db
		.query(
			`SELECT tool_name AS name, sum(calls) AS calls, sum(result_chars) AS chars
			FROM tool_rollup WHERE bucket >= ? AND bucket < ? GROUP BY tool_name ORDER BY calls DESC`,
		)
		.all(cal.start, cal.stop) as { name: string; calls: number; chars: number }[];
	let toolCalls = 0;
	let toolOutputChars = 0;
	for (const tool of tools) {
		toolCalls += tool.calls;
		toolOutputChars += tool.chars;
	}
	const sessionRows = db
		.query(
			`SELECT session_file, started_at, ended_at, tool_calls, total_tokens
			FROM session_rollup WHERE started_at >= ? AND started_at < ?`,
		)
		.all(cal.start, cal.stop) as SessionRow[];
	const swarms = new Map<string, { size: number; first: number }>();
	const mainStarts = new Map<string, number>();
	let subagents = 0;
	let marathonRow: SessionRow | null = null;
	for (const row of sessionRows) {
		const at = row.session_file.lastIndexOf(SESSIONS_MARKER);
		if (at < 0 || isTempPath(row.session_file)) continue;
		const rel = row.session_file.slice(at + SESSIONS_MARKER.length);
		const slash = rel.indexOf("/");
		if (slash < 0 || isTempFolder(rel.slice(0, slash))) continue;
		const second = rel.indexOf("/", slash + 1);
		if (second < 0) {
			mainStarts.set(rel.slice(0, -".jsonl".length), row.started_at);
			if (!marathonRow || row.tool_calls > marathonRow.tool_calls) marathonRow = row;
			continue;
		}
		if (rel.endsWith("/__advisor.jsonl")) continue;
		subagents++;
		const root = rel.slice(0, second);
		const swarm = swarms.get(root);
		if (swarm) {
			swarm.size++;
			swarm.first = Math.min(swarm.first, row.started_at);
		} else {
			swarms.set(root, { size: 1, first: row.started_at });
		}
	}
	let swarmRoot: string | null = null;
	for (const [root, swarm] of swarms) {
		if (!swarmRoot || swarm.size > (swarms.get(swarmRoot)?.size ?? 0)) swarmRoot = root;
	}

	// --- Titles from history.db. ---
	const titleIds = new Set<string>();
	for (const file of sessions.keys()) titleIds.add(sessionIdOf(file));
	if (swarmRoot) titleIds.add(sessionIdOf(swarmRoot));
	if (marathonRow) titleIds.add(sessionIdOf(marathonRow.session_file));
	const titles = readTitles(historyDbPath, titleIds);
	const titleOf = (fileOrRoot: string): string | null => titles.get(sessionIdOf(fileOrRoot)) ?? null;

	const monthTitles = Array.from({ length: 12 }, (): string | null => null);
	const monthBest = Array.from({ length: 12 }, () => 0);
	for (const [file, session] of sessions) {
		const month = cal.monthOfDay(cal.dayOf(session.first));
		if (session.prompts <= monthBest[month]) continue;
		const title = titleOf(file);
		if (title === null || title.split(/\s+/).length < 3 || SORRY_RE.test(title)) continue;
		monthBest[month] = session.prompts;
		monthTitles[month] = title;
	}

	// --- Models. ---
	const tallies = [...modelTallies.values()];
	let top: ModelTally | null = null;
	for (const tally of tallies) if (!top || tally.prompts > top.prompts) top = tally;
	const attributed = tallies.reduce((sum, tally) => sum + tally.prompts, 0);
	const champion = Array.from({ length: cal.days }, (): ModelTally | null => null);
	for (let d = 0; d < cal.days; d++) {
		for (const tally of tallies) {
			if (tally.days[d] > (champion[d]?.days[d] ?? 0)) champion[d] = tally;
		}
	}
	const firstLead = new Map<ModelTally, number>();
	for (let d = 0; d < cal.days; d++) {
		const lead = champion[d];
		if (lead && !firstLead.has(lead)) firstLead.set(lead, d);
	}
	let quickChampions = 0;
	for (const [tally, day] of firstLead) if (day - tally.firstDay <= QUICK_CHAMPION_DAYS) quickChampions++;

	let topSummary: WrappedReport["models"]["top"] = null;
	let topRun: WrappedSpan | null = null;
	if (top) {
		let since = 0;
		let daysSince = 0;
		let daysWith = 0;
		for (let d = top.firstDay; d < cal.days; d++) {
			since += attributedByDay[d];
			if (daily[d] > 0) daysSince++;
			if (top.days[d] > 0) daysWith++;
		}
		topSummary = {
			model: models.name(top.key),
			prompts: top.prompts,
			share: top.prompts / attributed,
			met: cal.key(top.firstDay),
			shareSince: top.prompts / since,
			daysSince,
			daysWith,
		};
		const led: number[] = [];
		for (let d = 0; d < cal.days; d++) if (champion[d] === top) led.push(d);
		for (const run of runs(led)) {
			if (!topRun || run.to - run.from + 1 > topRun.days) topRun = cal.span(run.from, run.to);
		}
	}

	const eras: WrappedReport["models"]["eras"] = [];
	let eraLead: ModelTally | null = null;
	let eraLeadPrompts = 0;
	let eraPrompts = 0;
	for (let month = 0; month < 12; month++) {
		const byModel = new Map<ModelTally, number>();
		let monthPrompts = 0;
		for (let d = 0; d < cal.days; d++) {
			if (cal.monthOfDay(d) !== month || attributedByDay[d] === 0) continue;
			monthPrompts += attributedByDay[d];
			for (const tally of tallies)
				if (tally.days[d] > 0) byModel.set(tally, (byModel.get(tally) ?? 0) + tally.days[d]);
		}
		if (monthPrompts === 0) continue;
		let lead: ModelTally | null = null;
		for (const [tally, count] of byModel) if (!lead || count > (byModel.get(lead) ?? 0)) lead = tally;
		if (!lead) continue;
		const era = eras[eras.length - 1];
		if (era && lead === eraLead) {
			era.to = month + 1;
			eraLeadPrompts += byModel.get(lead) ?? 0;
			eraPrompts += monthPrompts;
		} else {
			eraLead = lead;
			eraLeadPrompts = byModel.get(lead) ?? 0;
			eraPrompts = monthPrompts;
			eras.push({ model: models.name(lead.key), from: month + 1, to: month + 1, share: 0 });
		}
		eras[eras.length - 1].share = eraLeadPrompts / eraPrompts;
	}

	const labMap = new Map<string, { lab: string; models: number; prompts: number }>();
	for (const tally of tallies) {
		const lab = labMap.get(tally.lab);
		if (lab) {
			lab.models++;
			lab.prompts += tally.prompts;
		} else {
			labMap.set(tally.lab, { lab: tally.lab, models: 1, prompts: tally.prompts });
		}
	}

	// --- Projects. ---
	const counted = [...projects.values()]
		.map(tally => ({ tally, days: tally.days.reduce((sum, day) => sum + day, 0) }))
		.filter(project => project.days >= 2);
	counted.sort((a, b) => b.days - a.days || b.tally.prompts - a.tally.prompts);
	const projectPrompts = counted.reduce((sum, project) => sum + project.tally.prompts, 0);
	let comebackTally: ProjectTally | null = null;
	let comebackGap = { from: 0, to: 0 };
	for (const { tally } of counted) {
		let previous = -1;
		for (let d = 0; d < cal.days; d++) {
			if (!tally.days[d]) continue;
			if (previous >= 0 && d - previous > comebackGap.to - comebackGap.from) {
				comebackTally = tally;
				comebackGap = { from: previous, to: d };
			}
			previous = d;
		}
	}
	const topProjects = counted.slice(0, 5);
	const names = await Promise.all(
		[...topProjects.map(project => project.tally), comebackTally].map(tally => (tally ? projectName(tally) : null)),
	);

	const swarm = swarmRoot ? swarms.get(swarmRoot) : undefined;
	return {
		year,
		start: cal.start,
		end,
		days: endDay + 1,
		time: {
			hours,
			hoursByMonth,
			activeDays: activeDays.length,
			longestStreak,
			currentStreak,
			daily: activeDays.map(d => ({ day: cal.key(d), count: daily[d] })),
			promptsByHour,
			latestNight: latestNight(cal, promptTimes),
		},
		voice: {
			prompts: prompts.length,
			typedWords,
			pastedChars,
			medianWordsByMonth: wordsByMonth.map(words => {
				if (words.length < MEDIAN_MIN_PROMPTS) return null;
				words.sort((a, b) => a - b);
				return words[Math.floor(words.length / 2)];
			}),
			swears,
			topSwears: [...swearWords]
				.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
				.slice(0, 3)
				.map(([word, count]) => ({ word, count })),
			please,
			thanks,
			sorry,
			esc,
			escPeak,
			first: { at: firstRow.timestamp, text: quotable(firstRow) },
		},
		models: {
			models: trafficModels.size,
			providers: providers.size,
			prompted: tallies.length,
			top: topSummary,
			eras,
			labs: [...labMap.values()].sort((a, b) => b.prompts - a.prompts || b.models - a.models),
			champions: firstLead.size,
			quickChampions,
			topRun,
			apiCost,
			cacheSaved: noCacheInputCost - cachedPromptCost,
			cacheHitRate: cacheRead + input > 0 ? cacheRead / (cacheRead + input) : 0,
			requests,
		},
		agent: {
			toolCalls,
			toolOutputChars,
			topTools: tools.slice(0, 5).map(tool => ({ name: tool.name, calls: tool.calls })),
			subagents,
			swarm:
				swarmRoot && swarm
					? { size: swarm.size, title: titleOf(swarmRoot), at: mainStarts.get(swarmRoot) ?? swarm.first }
					: null,
			marathon: marathonRow
				? {
						toolCalls: marathonRow.tool_calls,
						title: titleOf(marathonRow.session_file),
						at: marathonRow.started_at,
						hours: (marathonRow.ended_at - marathonRow.started_at) / HOUR_MS,
						tokens: marathonRow.total_tokens,
					}
				: null,
		},
		projects: {
			milestones,
			projects: counted.length,
			top: topProjects.map((project, i) => ({
				name: names[i] ?? "",
				days: project.days,
				prompts: project.tally.prompts,
			})),
			topShare: topProjects.length > 0 ? topProjects[0].tally.prompts / projectPrompts : 0,
			titles: monthTitles,
			comeback:
				comebackTally && comebackGap.to - comebackGap.from >= COMEBACK_MIN_DAYS
					? {
							project: names[topProjects.length] ?? "",
							from: cal.key(comebackGap.from),
							to: cal.key(comebackGap.to),
							days: comebackGap.to - comebackGap.from,
						}
					: null,
			requestsByMonth,
			promptsByMonth,
		},
	};
}

/** Catalog identities of wire model ids, one key per model across providers and variants. */
class ModelCatalog {
	readonly #infos = new Map<string, ModelInfo>();
	/** Per identity key: the wire id named on cards and its traffic weight. */
	readonly #best = new Map<string, { info: ModelInfo; weight: number }>();
	readonly #index = getBundledModelReferenceIndex();

	/** Identity of a (provider, model) pair seen `weight` times. */
	identify(provider: string, model: string, weight: number): ModelInfo {
		const cacheKey = `${provider}\u0000${model}`;
		let info = this.#infos.get(cacheKey);
		if (!info) {
			info = this.#classify(provider, model);
			this.#infos.set(cacheKey, info);
		}
		if (info.key !== null) {
			const best = this.#best.get(info.key);
			if (!best) this.#best.set(info.key, { info, weight });
			else if (best.info === info) best.weight += weight;
			else if (
				(best.info.variant && !info.variant) ||
				(best.info.variant === info.variant && weight > best.weight)
			) {
				this.#best.set(info.key, { info, weight });
			}
		}
		return info;
	}

	/** Readable name of an identity key: the catalog name, else the logical id. */
	name(key: string): string {
		const best = this.#best.get(key);
		if (!best) return key;
		return resolveModelReference(best.info.id, this.#index)?.name ?? best.info.id;
	}

	#classify(provider: string, model: string): ModelInfo {
		const id = stripBracketedModelIdAffixes(model) ?? model;
		const identity = classifyModel(provider, id, { lenient: true });
		const variant = identity.effort !== undefined || identity.thinkingVariant === true;
		const lab = identity.class === "unknown" ? "other" : identity.class;
		if (identity.class !== "unknown" && identity.family !== undefined) {
			return { key: `${identity.class}/${identity.family}/${identity.revision ?? ""}`, lab, variant, id };
		}
		const reference = resolveModelReference(id, this.#index);
		// Neither classified nor in the catalog: test doubles, placeholders and internal routing ids.
		if (identity.class === "unknown" && !reference) return { key: null, lab, variant, id };
		const logical = identity.logicalId ?? bareModelId(reference?.id ?? id);
		return { key: `${identity.class}//${logical.toLowerCase()}`, lab, variant, id: identity.logicalId ?? id };
	}
}

/** Session id of a transcript path or swarm root: the file name after `_`, without `.jsonl`. */
function sessionIdOf(fileOrRoot: string): string {
	const base = fileOrRoot.slice(fileOrRoot.lastIndexOf("/") + 1);
	const id = base.slice(base.indexOf("_") + 1);
	return id.endsWith(".jsonl") ? id.slice(0, -".jsonl".length) : id;
}

/** Titles of `ids` from history.db, leading icon glyphs stripped; empty when the database is unreadable. */
function readTitles(historyDbPath: string, ids: Set<string>): Map<string, string> {
	const titles = new Map<string, string>();
	if (ids.size === 0) return titles;
	let history: Database | undefined;
	try {
		history = new Database(historyDbPath, { readonly: true });
		const rows = history
			.query("SELECT session_id, title FROM session_titles WHERE session_id IN (SELECT value FROM json_each(?))")
			.all(JSON.stringify([...ids])) as { session_id: string; title: string }[];
		for (const row of rows) {
			const title = row.title.replace(LEADING_GLYPHS_RE, "").trim();
			if (title) titles.set(row.session_id, title);
		}
	} catch (error) {
		logger.warn("Wrapped: session titles unavailable", { path: historyDbPath, error: String(error) });
	} finally {
		history?.close();
	}
	return titles;
}

/** `folder` without its encoding's leading/trailing `/` and `-`. */
function trimFolder(folder: string): string {
	let from = 0;
	let to = folder.length;
	while (from < to && (folder[from] === "/" || folder[from] === "-")) from++;
	while (to > from && (folder[to - 1] === "/" || folder[to - 1] === "-")) to--;
	return folder.slice(from, to);
}

/** Whether an encoded session folder is a temp/test directory: `/tmp…`, `~/tmp…`, `/var/folders…`, `/private/var…`. */
function isTempFolder(folder: string): boolean {
	const key = `${trimFolder(folder)}-`;
	return key.startsWith("tmp-") || key.startsWith("var-folders-") || key.startsWith("private-var-");
}

/** Whether a transcript lives under a temp root (test agents with an isolated agent dir). */
function isTempPath(file: string): boolean {
	for (const root of TEMP_ROOTS) if (file.startsWith(root)) return true;
	return false;
}

/**
 * Project of an encoded folder, or null for the home directory, scratch (`…/tmp/…`) and omp-internal locations
 * (session dirs, worktrees, hashed paths). Numbered copies of one folder (`name.variant_3`) share their stem.
 */
function projectKey(folder: string, homeKey: string): string | null {
	const key = trimFolder(folder);
	if (key === "" || key === homeKey || key.startsWith("abs-") || key.includes("----")) return null;
	const segments = `-${key}-`;
	if (segments.includes("-.omp-") || segments.includes("-.tree-") || segments.includes("-tmp-")) return null;
	if (!NUMBERED_COPY_RE.test(key)) return key;
	for (let i = 1; i < key.length; i++) {
		const ch = key[i];
		if ((ch === "." || ch === "_") && key[i - 1] !== "-") return key.slice(0, i);
	}
	return key;
}

/** Display name of a project: the basename of its latest session's cwd, else the folder's last segment. */
async function projectName(tally: ProjectTally): Promise<string> {
	try {
		const head = await Bun.file(tally.latestFile).slice(0, 16_384).text();
		for (const line of head.split("\n")) {
			if (!line.includes('"type":"session"')) continue;
			const header = JSON.parse(line) as { type?: unknown; cwd?: unknown };
			if (header.type === "session" && typeof header.cwd === "string" && header.cwd) {
				return path.basename(header.cwd);
			}
		}
	} catch (error) {
		logger.debug("Wrapped: session header unreadable", { path: tally.latestFile, error: String(error) });
	}
	const key = trimFolder(tally.folder);
	return key.slice(key.lastIndexOf("-") + 1) || key;
}

/** The prompt's text when it is short, one line, unaltered by markup stripping, and not credential-like. */
function quotable(row: PromptRow): string | null {
	const text = row.prose;
	if (row.chars > QUOTE_MAX_CHARS || text.length !== row.chars || text.includes("\n")) return null;
	if (SECRET_WORD_RE.test(text) || SECRET_RUN_RE.test(text)) return null;
	return text;
}

/** Maximal runs of consecutive integers in an ascending list. */
function runs(days: number[]): { from: number; to: number }[] {
	const out: { from: number; to: number }[] = [];
	for (const day of days) {
		const last = out[out.length - 1];
		if (last && day === last.to + 1) last.to = day;
		else out.push({ from: day, to: day });
	}
	return out;
}

interface Sitting {
	start: number;
	end: number;
	prompts: number;
}

/**
 * Sittings over one timeline: conversation intervals (`starts[i]..ends[i]`, any order) and prompt instants
 * (ascending), joined across idle gaps up to {@link SITTING_GAP_MS}.
 */
function mergeSittings(starts: number[], ends: number[], prompts: Float64Array): Sitting[] {
	const order = Array.from(starts.keys()).sort((a, b) => starts[a] - starts[b]);
	const out: Sitting[] = [];
	let current: Sitting | null = null;
	const add = (start: number, end: number, prompt: number) => {
		if (current && start <= current.end + SITTING_GAP_MS) {
			if (end > current.end) current.end = end;
			current.prompts += prompt;
			return;
		}
		current = { start, end, prompts: prompt };
		out.push(current);
	};
	let i = 0;
	let p = 0;
	while (i < order.length || p < prompts.length) {
		if (p >= prompts.length || (i < order.length && starts[order[i]] < prompts[p])) {
			add(starts[order[i]], ends[order[i]], 0);
			i++;
		} else {
			add(prompts[p], prompts[p], 1);
			p++;
		}
	}
	return out;
}

/** The prompt-only sitting begun after 18:00 that ended latest before noon the next day. */
function latestNight(cal: YearCalendar, prompts: Float64Array): WrappedReport["time"]["latestNight"] {
	let best: Sitting | null = null;
	let bestClock = -1;
	for (const sitting of mergeSittings([], [], prompts)) {
		if (new Date(sitting.start).getHours() < 18) continue;
		const endDay = cal.dayOf(sitting.end);
		if (endDay !== cal.dayOf(sitting.start) + 1 || new Date(sitting.end).getHours() >= 12) continue;
		const clock = sitting.end - cal.midnight(endDay);
		if (clock > bestClock) {
			best = sitting;
			bestClock = clock;
		}
	}
	return best ? { start: best.start, end: best.end, prompts: best.prompts } : null;
}
