// `compare` runs offline. `measure FILE [argon|hydrogen]` sends one paid request.
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { countTokens, Encoding } from "@oh-my-pi/pi-natives";
import { isRecord } from "@oh-my-pi/pi-utils";

const fixtures = path.resolve(import.meta.dir, "../../fixtures");
const reference = path.join(fixtures, "gemini4-openrouter.json");
type Reading = {
	name: string;
	text: string;
	prompt: number;
	completion: number;
	cost: number;
	created: number;
	split?: string;
	comparisonPrompt?: number;
};
type Route = { model: string; endpoint: string; provider: string };
type Evidence = Route & { rows: Reading[]; comparisonModel?: string };

function nonnegativeInteger(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

async function measure({ model, endpoint, provider }: Route, text: string): Promise<Omit<Reading, "name" | "text">> {
	const key = process.env.OPENROUTER_API_KEY;
	if (!key) throw new Error("Set OPENROUTER_API_KEY to collect billed prompt counts");
	const response = await fetch("https://openrouter.ai/api/v1/chat/completions", {
		method: "POST",
		redirect: "error",
		headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
		body: JSON.stringify({
			model,
			messages: [{ role: "user", content: text }],
			max_tokens: 1,
			provider: { only: [endpoint], allow_fallbacks: false },
		}),
		signal: AbortSignal.timeout(60_000),
	});
	if (!response.ok) throw new Error(`OpenRouter HTTP ${response.status}; stopped, not retried`);
	const result = await response.json();
	const usage = isRecord(result) ? result.usage : undefined;
	if (
		!isRecord(result) ||
		!isRecord(usage) ||
		result.model !== model ||
		result.provider !== provider ||
		!nonnegativeInteger(usage.prompt_tokens) ||
		usage.prompt_tokens === 0 ||
		!nonnegativeInteger(usage.completion_tokens) ||
		typeof usage.cost !== "number" ||
		usage.cost < 0 ||
		!nonnegativeInteger(result.created)
	)
		throw new Error("OpenRouter returned an unexpected model, provider or missing usage; stopped");
	return {
		prompt: usage.prompt_tokens,
		completion: usage.completion_tokens,
		cost: usage.cost,
		created: result.created,
	};
}

async function record(destination: string, probeFile = reference): Promise<void> {
	// Only the explicitly selected file supplies probe texts. It cannot change the billed route.
	const { model, provider, endpoint }: Evidence = await Bun.file(reference).json();
	const input: unknown = await Bun.file(probeFile).json();
	if (!isRecord(input) || !Array.isArray(input.rows) || input.rows.length < 2 || input.rows.length > 8) {
		throw new Error("Expected an anchor and up to seven probe texts");
	}
	const probes = input.rows.map((row: unknown) => {
		if (
			!isRecord(row) ||
			typeof row.name !== "string" ||
			typeof row.text !== "string" ||
			!row.text ||
			Buffer.byteLength(row.text) > 8192
		) {
			throw new Error("Each named probe must contain 1–8192 bytes of text");
		}
		return { name: row.name, text: row.text };
	});
	if (
		probes[0].name !== "anchor" ||
		probes[0].text !== "a" ||
		new Set(probes.map(row => row.name)).size !== probes.length
	) {
		throw new Error("Expected unique probe names starting with the 'a' anchor");
	}
	const rows: Reading[] = [];
	const report: Evidence = { model, endpoint, provider, rows };
	const out = await fs.open(destination, "wx");
	try {
		for (const { name, text } of probes) {
			const usage = await measure(report, text);
			rows.push({ name, text, ...usage });
			await Bun.write(destination, `${JSON.stringify(report, null, 2)}\n`);
			console.log(`${name}: ${usage.prompt} prompt tokens; $${usage.cost}`);
		}
	} finally {
		await out.close();
		if (!rows.length) await fs.unlink(destination);
	}
}

function compareSplits(anchor: Reading, probes: Reading[], comparisonModel: string): void {
	const groups = Map.groupBy(probes, row => row.split);
	if (groups.has(undefined)) throw new Error("Expected an evaluation split for every non-anchor row");
	if (anchor.comparisonPrompt === undefined) throw new Error("Missing comparison-model anchor");
	let paired = 0;
	let matches = 0;
	for (const row of probes) {
		if (row.comparisonPrompt === undefined) continue;
		paired++;
		if (row.prompt - anchor.prompt === row.comparisonPrompt - anchor.comparisonPrompt) matches++;
	}
	console.log(`${comparisonModel}: ${matches}/${paired} non-anchor prompt deltas match`);
	const encodings: Record<string, Encoding> = Encoding;
	console.log("split\tencoding\texact\tMAE\tmax under\tmax over");
	for (const [split, rows] of groups) {
		for (const key in encodings) {
			const encoding = encodings[key];
			const offset = countTokens(anchor.text, encoding);
			let exact = 0;
			let absolute = 0;
			let under = 0;
			let over = 0;
			for (const row of rows) {
				const error = countTokens(row.text, encoding) - offset - (row.prompt - anchor.prompt);
				if (error === 0) exact++;
				absolute += Math.abs(error);
				under = Math.max(under, -error);
				over = Math.max(over, error);
			}
			console.log(
				[split, encoding, `${exact}/${rows.length}`, (absolute / rows.length).toFixed(2), under, over].join("\t"),
			);
		}
	}
}

async function compare(file: string): Promise<void> {
	const { rows, model, endpoint, comparisonModel }: Evidence = await Bun.file(file).json();
	const anchor = rows.find(row => row.name === "anchor");
	if (!anchor) throw new Error("No anchor witness recorded");
	const probes = rows.filter(row => row !== anchor);
	if (comparisonModel) {
		console.log(`${model} @ ${endpoint}; prompt-token differences relative to ${JSON.stringify(anchor.text)}`);
		return compareSplits(anchor, probes, comparisonModel);
	}
	const holdout: { model: string; rows: { text: string; tokens: number }[] } = await Bun.file(
		path.join(fixtures, "gemini4-language-tax.json"),
	).json();
	if (model !== `google/${holdout.model}`) throw new Error("Holdout model differs from probe model");
	console.log(`${model} @ ${endpoint}; prompt-token differences relative to ${JSON.stringify(anchor.text)}`);
	console.log(
		["tokenizer", ...probes.map(p => p.name), "holdout exact", "holdout mean abs error", "source error"].join("\t"),
	);
	console.log(["measured", ...probes.map(p => p.prompt - anchor.prompt)].join("\t"));
	const source: { model: string; endpoint: string; file: string; sha256: string; promptTokens: number } =
		await Bun.file(path.join(fixtures, "gemini4-source-count.json")).json();
	// Do not score the old source-file label against a later edit or a different endpoint.
	const sourceFile = Bun.file(path.resolve(fixtures, "../../..", source.file));
	const sourceBytes = await sourceFile.bytes();
	const sameSource =
		source.model === model &&
		source.endpoint === endpoint &&
		new Bun.CryptoHasher("sha256").update(sourceBytes).digest("hex") === source.sha256;
	const sourceText = sameSource ? new TextDecoder().decode(sourceBytes) : undefined;
	const encodings: Record<string, Encoding> = Encoding;
	for (const key in encodings) {
		const enc = encodings[key];
		const offset = countTokens(anchor.text, enc);
		let exact = 0;
		let error = 0;
		for (const row of holdout.rows) {
			const delta = Math.abs(countTokens(row.text, enc) - row.tokens);
			if (delta === 0) exact++;
			error += delta;
		}
		console.log(
			[
				enc,
				...probes.map(p => countTokens(p.text, enc) - offset),
				`${exact}/${holdout.rows.length}`,
				(error / holdout.rows.length).toFixed(2),
				sourceText === undefined
					? "n/a"
					: countTokens(sourceText, enc) - offset - (source.promptTokens - anchor.prompt),
			].join("\t"),
		);
	}
}

if (import.meta.main) {
	const [command, file, probes] = process.argv.slice(2);
	if (command === "measure" && file) {
		if (probes && probes !== "argon" && probes !== "hydrogen") throw new Error("Expected argon or hydrogen");
		const route: Route = await Bun.file(
			probes === "hydrogen" ? path.join(fixtures, "gemini4-hydrogen.json") : reference,
		).json();
		const text = await Bun.file(file).text();
		const { prompt, cost } = await measure(route, text);
		console.log(JSON.stringify({ model: route.model, endpoint: route.endpoint, promptTokens: prompt, cost }));
	} else if (command === "record" && file) await record(file, probes);
	else if (command === "compare") await compare(file ?? reference);
	else
		throw new Error(
			"Usage: bun openrouter.ts compare [measurements.json] | measure FILE [argon|hydrogen] | record NEW.json [probes.json]",
		);
}
