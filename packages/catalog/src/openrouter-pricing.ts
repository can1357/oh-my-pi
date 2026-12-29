import type { ModelCost, ModelPriceCharge } from "./types";
import { isRecord } from "./utils";

export interface OpenRouterTokenPricing {
	cost: ModelCost;
	priceCharges: ModelPriceCharge[];
	variable: boolean;
}

export interface OpenRouterImageEndpointPricing {
	cost?: ModelCost;
	priceCharges: ModelPriceCharge[];
}

export interface OpenRouterModelPagePricing {
	cost: ModelCost;
	priceCharges: ModelPriceCharge[];
	variable: boolean;
}

function zeroCost(): ModelCost {
	return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
}

function finitePrice(value: unknown): number | undefined {
	if (value === undefined || value === null || value === "") return undefined;
	const number = typeof value === "number" ? value : Number(value);
	return Number.isFinite(number) && number >= 0 ? number : undefined;
}

function negativePrice(value: unknown): boolean {
	const number = typeof value === "number" ? value : Number(value);
	return Number.isFinite(number) && number < 0;
}

function discountFactor(value: unknown): number {
	const discount = finitePrice(value);
	return discount === undefined ? 1 : Math.max(0, 1 - Math.min(1, discount));
}

interface ChargeDefinition {
	unit: string;
	label: string;
	scale: number;
}

const BASE_RATE_DEFINITIONS: Record<string, ChargeDefinition> = {
	prompt: { unit: "M tokens", label: "input", scale: 1_000_000 },
	completion: { unit: "M tokens", label: "output", scale: 1_000_000 },
	input_cache_read: { unit: "M tokens", label: "cached input", scale: 1_000_000 },
	input_cache_write: { unit: "M tokens", label: "cache write", scale: 1_000_000 },
};

const ADDITIONAL_RATE_DEFINITIONS: Record<string, ChargeDefinition> = {
	input_cache_write_1h: { unit: "M tokens", label: "1h cache write", scale: 1_000_000 },
	image_token: { unit: "M image tokens", label: "image input tokens", scale: 1_000_000 },
	image_output: { unit: "M image tokens", label: "image output tokens", scale: 1_000_000 },
	image: { unit: "image", label: "input image", scale: 1 },
	audio: { unit: "M audio tokens", label: "audio input tokens", scale: 1_000_000 },
	audio_output: { unit: "M audio tokens", label: "audio output tokens", scale: 1_000_000 },
	input_audio_cache: { unit: "M audio tokens", label: "cached audio input tokens", scale: 1_000_000 },
	internal_reasoning: { unit: "M reasoning tokens", label: "reasoning tokens", scale: 1_000_000 },
	web_search: { unit: "web search", label: "web search", scale: 1 },
	request: { unit: "request", label: "request", scale: 1 },
};

function charge(
	key: string,
	value: unknown,
	definition: ChargeDefinition,
	discount: number,
	label = definition.label,
): ModelPriceCharge | undefined {
	const amount = finitePrice(value);
	if (amount === undefined || amount === 0) return undefined;
	return {
		key,
		amount: amount * definition.scale * discount,
		unit: definition.unit,
		label,
	};
}

export function mergeOpenRouterPriceCharges(
	...groups: readonly (readonly ModelPriceCharge[] | undefined)[]
): ModelPriceCharge[] {
	const charges = new Map<string, ModelPriceCharge>();
	for (const group of groups) {
		for (const item of group ?? []) if (item.amount > 0) charges.set(item.key, item);
	}
	return [...charges.values()];
}

function overrideLabel(index: number, entry: Record<string, unknown>, definition: ChargeDefinition): string {
	const conditions = Object.entries(entry)
		.filter(
			([key]) =>
				!Object.hasOwn(BASE_RATE_DEFINITIONS, key) &&
				!Object.hasOwn(ADDITIONAL_RATE_DEFINITIONS, key) &&
				key !== "discount",
		)
		.map(([key, value]) => `${key}=${String(value)}`)
		.join(", ");
	return `override ${index + 1} · ${definition.label}${conditions ? ` (${conditions})` : ""}`;
}

/** Normalize OpenRouter's flat pricing object without losing non-token rates. */
export function openRouterTokenPricing(
	raw: unknown,
	options: { imageOutputAsOutput?: boolean; requestAsImage?: boolean; requestUnit?: string } = {},
): OpenRouterTokenPricing {
	const pricing = isRecord(raw) ? raw : {};
	const discount = discountFactor(pricing.discount);
	const cost = zeroCost();
	let variable = false;
	for (const [key, target] of [
		["prompt", "input"],
		["completion", "output"],
		["input_cache_read", "cacheRead"],
		["input_cache_write", "cacheWrite"],
	] as const) {
		const value = finitePrice(pricing[key]);
		if (value !== undefined) cost[target] = value * 1_000_000 * discount;
		else if (negativePrice(pricing[key])) variable = true;
	}
	const imageOutput = finitePrice(pricing.image_output);
	if (options.imageOutputAsOutput && imageOutput !== undefined && imageOutput > 0) {
		cost.output = imageOutput * 1_000_000 * discount;
	}
	if (options.requestAsImage) {
		const request = finitePrice(pricing.request);
		if (request !== undefined && request > 0) cost.image = { output: request * discount, unit: "request" };
	}
	const priceCharges: ModelPriceCharge[] = [];
	for (const [key, baseDefinition] of Object.entries(ADDITIONAL_RATE_DEFINITIONS)) {
		if (key === "image_output" && options.imageOutputAsOutput) continue;
		if (key === "request" && options.requestAsImage) continue;
		const definition =
			key === "request" && options.requestUnit ? { ...baseDefinition, unit: options.requestUnit } : baseDefinition;
		if (negativePrice(pricing[key])) variable = true;
		const item = charge(key, pricing[key], definition, discount);
		if (item) priceCharges.push(item);
	}
	const overrides = Array.isArray(pricing.overrides) ? pricing.overrides : [];
	if (overrides.length > 0) variable = true;
	for (const [index, rawEntry] of overrides.entries()) {
		if (!isRecord(rawEntry)) continue;
		const entryDiscount = discountFactor(rawEntry.discount) * discount;
		for (const [key, baseDefinition] of Object.entries({
			...BASE_RATE_DEFINITIONS,
			...ADDITIONAL_RATE_DEFINITIONS,
		})) {
			if (key === "image_output" && options.imageOutputAsOutput) continue;
			if (key === "request" && options.requestAsImage) continue;
			const definition =
				key === "request" && options.requestUnit
					? { ...baseDefinition, unit: options.requestUnit }
					: baseDefinition;
			const item = charge(
				`overrides[${index}].${key}`,
				rawEntry[key],
				definition,
				entryDiscount,
				overrideLabel(index, rawEntry, definition),
			);
			if (item) priceCharges.push(item);
		}
	}
	return { cost, priceCharges, variable };
}

/** Normalize OpenRouter image endpoint rows, retaining variants and secondary charges. */
export function openRouterImageEndpointPricing(payload: unknown): OpenRouterImageEndpointPricing {
	if (!isRecord(payload)) return { priceCharges: [] };
	const endpoints = Array.isArray(payload.endpoints)
		? payload.endpoints
		: isRecord(payload.data) && Array.isArray(payload.data.endpoints)
			? payload.data.endpoints
			: [];
	const prices = new Map<string, { base: number[]; variants: number[] }>();
	const rows: { billable: string; unit: string; cost: number; variant?: string }[] = [];
	for (const endpoint of endpoints) {
		if (!isRecord(endpoint) || !Array.isArray(endpoint.pricing)) continue;
		const endpointDiscount = discountFactor(endpoint.discount);
		for (const item of endpoint.pricing) {
			if (!isRecord(item) || typeof item.billable !== "string" || typeof item.unit !== "string") continue;
			const cost = finitePrice(item.cost_usd);
			if (cost === undefined) continue;
			const row = {
				billable: item.billable,
				unit: item.unit,
				cost: cost * endpointDiscount,
				...(typeof item.variant === "string" && item.variant.length > 0 ? { variant: item.variant } : {}),
			};
			rows.push(row);
			const key = `${row.billable}\u0000${row.unit}`;
			const group = prices.get(key) ?? { base: [], variants: [] };
			prices.set(key, group);
			if (row.variant === undefined) group.base.push(row.cost);
			else group.variants.push(row.cost);
		}
	}
	const median = (values: readonly number[]): number => {
		const sorted = [...values].sort((left, right) => left - right);
		const middle = Math.floor(sorted.length / 2);
		return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
	};
	const priceOf = (billable: string, unit: string): number | undefined => {
		const values = prices.get(`${billable}\u0000${unit}`);
		if (!values) return undefined;
		return values.base.length > 0 ? median(values.base) : Math.min(...values.variants);
	};
	let cost: ModelCost | undefined;
	const used = new Set<string>();
	for (const unit of ["image", "megapixel", "request"] as const) {
		const output = priceOf("output_image", unit);
		const inputImage = priceOf("input_image", unit);
		const inputReference = priceOf("input_reference", unit);
		const input =
			inputImage === undefined
				? inputReference
				: inputReference === undefined
					? inputImage
					: Math.max(inputImage, inputReference);
		if (output === undefined && input === undefined) continue;
		cost = {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			image: { ...(output !== undefined && { output }), ...(input !== undefined && { input }), unit },
		};
		used.add(`output_image\u0000${unit}`);
		if (inputImage !== undefined) used.add(`input_image\u0000${unit}`);
		if (inputReference !== undefined) used.add(`input_reference\u0000${unit}`);
		break;
	}
	if (!cost) {
		const outputToken = priceOf("output_image", "token");
		const inputToken = Math.max(
			priceOf("input_text", "token") ?? 0,
			priceOf("input_image", "token") ?? 0,
			priceOf("input_reference", "token") ?? 0,
		);
		if ((outputToken ?? 0) > 0 || inputToken > 0) {
			cost = {
				input: inputToken * 1_000_000,
				output: (outputToken ?? 0) * 1_000_000,
				cacheRead: 0,
				cacheWrite: 0,
			};
			used.add("output_image\u0000token");
			used.add("input_text\u0000token");
			used.add("input_image\u0000token");
			used.add("input_reference\u0000token");
		}
	}
	const priceCharges: ModelPriceCharge[] = [];
	for (const row of rows) {
		if (row.cost === 0 || (row.variant === undefined && used.has(`${row.billable}\u0000${row.unit}`))) continue;
		const unit = row.unit === "token" ? (row.billable.includes("image") ? "M image tokens" : "M tokens") : row.unit;
		priceCharges.push({
			key: `${row.billable}:${row.unit}${row.variant ? `(${row.variant})` : ""}`,
			amount: row.unit === "token" ? row.cost * 1_000_000 : row.cost,
			unit,
			label: row.variant ? `${row.billable} (${row.variant})` : row.billable,
		});
	}
	return { ...(cost ? { cost } : {}), priceCharges };
}

function videoUnit(key: string): string {
	if (key.includes("megapixel_second")) return "megapixel-second";
	if (key.includes("video_tokens")) return "video token";
	if (key.includes("second")) return "second";
	if (key.includes("image")) return "image";
	if (key.includes("generation") || key.includes("minimum")) return "generation";
	return "unit";
}

function videoLabel(key: string): string {
	return key.replace(/^cents_per_/, "").replaceAll("_", " ");
}

/** Normalize OpenRouter video pricing_skus, including cents and resolution/audio variants. */
export function openRouterVideoPricing(raw: unknown): { priceCharges: ModelPriceCharge[]; variable: boolean } {
	const skus = isRecord(raw) ? raw : {};
	const discount = discountFactor(skus.discount);
	const priceCharges: ModelPriceCharge[] = [];
	let variable = false;
	for (const [key, value] of Object.entries(skus)) {
		if (key === "discount") continue;
		if (negativePrice(value)) {
			variable = true;
			continue;
		}
		const item = charge(
			key,
			value,
			{ unit: videoUnit(key), label: videoLabel(key), scale: key.includes("cents") ? 0.01 : 1 },
			discount,
		);
		if (item) priceCharges.push(item);
	}
	return { priceCharges, variable };
}

/** Parse OpenRouter model /llms.txt pricing lines for modalities without structured units. */
export function openRouterModelPagePricing(markdown: string): OpenRouterModelPagePricing {
	const section = markdown.split("## Pricing")[1]?.split(/\n## /)[0] ?? "";
	const cost = zeroCost();
	const priceCharges: ModelPriceCharge[] = [];
	const tokenRates = new Map<"input" | "output", number[]>();
	let variable = false;
	for (const line of section.split("\n")) {
		if (!line.startsWith("- ") || !line.includes("$")) continue;
		let provider = "";
		for (const [index, segment] of line.slice(2).split(",").entries()) {
			let text = segment.trim();
			if (index === 0) {
				const colon = text.indexOf(":");
				if (colon < 0) continue;
				provider = text.slice(0, colon).trim();
				text = text.slice(colon + 1).trim();
			}
			const match = /\$([0-9]+(?:\.[0-9]+)?)\/([a-zA-Z0-9][a-zA-Z0-9 _-]*?)(?:\s+(input|output))?\s*(?=\(|,|$)/.exec(
				text,
			);
			if (!match) {
				variable = true;
				continue;
			}
			const amount = Number(match[1]);
			const unit = match[2]!.replaceAll(/\s+/g, " ");
			const direction = match[3] as "input" | "output" | undefined;
			if (unit === "M tokens" && direction) {
				const rates = tokenRates.get(direction) ?? [];
				rates.push(amount);
				tokenRates.set(direction, rates);
			} else {
				priceCharges.push({
					key: `page:${provider}:${direction ?? "rate"}:${priceCharges.length}`,
					amount,
					unit,
					label: `${provider}${direction ? ` ${direction}` : ""}`,
				});
			}
		}
	}
	const median = (values: readonly number[]): number => {
		const sorted = [...values].sort((left, right) => left - right);
		const middle = Math.floor(sorted.length / 2);
		return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
	};
	for (const [direction, rates] of tokenRates) cost[direction] = median(rates);
	if (tokenRates.size === 0 && priceCharges.length === 0) variable = true;
	return { cost, priceCharges, variable };
}
