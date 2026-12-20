/**
 * Property: discovery sends no request under an id the endpoint did not list. A listing is
 * its own row, named and sent by the id the endpoint listed: one under the provider's prefix
 * is a row apart from the bare one, with no route or alias target of its own. The wire id of
 * every row it offers, each routed effort id and each authored alias's target, is one the
 * endpoint listed exactly as it listed it: a bare row's route or target goes out only when the
 * endpoint lists that bare id, never translated to the prefixed spelling. A route to an id the
 * endpoint does not list is dropped; an alias whose target it does not list is not offered.
 * An authored seed the endpoint does not list is served by a listing of its target, bare first,
 * else under the provider's prefix, and is sent under that listed id.
 *
 * Generator: for each family below, every combination of listing forms (absent, bare,
 * under the provider's prefix, both) for its two ids, beside an unrelated listing, in
 * the order each fixed shuffle seed gives. The named cases are the regressions the
 * property was written for.
 */
import { describe, expect, test } from "bun:test";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { getBundledModelReferenceIndex } from "@oh-my-pi/pi-catalog/identity/bundled";
import { resolveModelReference } from "@oh-my-pi/pi-catalog/identity/reference";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import {
	createBundledReferenceMap,
	createReferenceResolver,
} from "@oh-my-pi/pi-catalog/provider-models/bundled-references";
import { ollamaCloudModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/ollama";
import {
	aimlApiModelManagerOptions,
	commandCodeModelManagerOptions,
	fireworksModelManagerOptions,
	gmiCloudModelManagerOptions,
	litellmModelManagerOptions,
	nanoGptModelManagerOptions,
	opencodeZenModelManagerOptions,
	openaiModelManagerOptions,
	yoloAutoModelManagerOptions,
} from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import type { FetchImpl, ModelSpec } from "@oh-my-pi/pi-catalog/types";

const GATEWAY = "https://gateway.example/v1";
const SHUFFLE_SEEDS = [7, 21, 1987] as const;

type Form = "absent" | "bare" | "prefixed" | "both";
const FORMS: readonly Form[] = ["absent", "bare", "prefixed", "both"];

interface Family {
	name: string;
	provider: "aimlapi" | "openai";
	/** The row whose wire ids are checked, and the sibling it sends to. */
	row: string;
	sibling: string;
	/** `route`: the row routes thinking efforts to the sibling; `alias`: the row is sent as the sibling. */
	link: "route" | "alias" | "seed alias";
	/** A listing unrelated to the two ids. */
	unrelated: string;
	discover(fetch: FetchImpl): Promise<readonly ModelSpec[] | null | undefined>;
}

const families: readonly Family[] = [
	{
		name: "aimlapi effort variant",
		provider: "aimlapi",
		row: "baidu/ernie-4-5-21b-a3b",
		sibling: "baidu/ernie-4-5-21b-a3b-thinking",
		link: "route",
		unrelated: "gpt-4o",
		discover: fetch =>
			aimlApiModelManagerOptions({ apiKey: "k", baseUrl: GATEWAY, fetch }).fetchDynamicModels?.() ??
			Promise.resolve(undefined),
	},
	{
		name: "openai pro alias",
		provider: "openai",
		row: "gpt-5.6-sol-pro",
		sibling: "gpt-5.6-sol",
		link: "alias",
		unrelated: "gpt-4o",
		discover: fetch =>
			openaiModelManagerOptions({ apiKey: "k", baseUrl: GATEWAY, fetch }).fetchDynamicModels?.() ??
			Promise.resolve(undefined),
	},
	{
		name: "openai decisions alias",
		provider: "openai",
		row: "gpt-6-luna-decisions",
		sibling: "gpt-6-luna",
		link: "seed alias",
		unrelated: "gpt-4o",
		discover: fetch =>
			openaiModelManagerOptions({ apiKey: "k", baseUrl: GATEWAY, fetch }).fetchDynamicModels?.() ??
			Promise.resolve(undefined),
	},
];

/** Mulberry32: a small seeded generator, so each shuffle seed always gives the same order. */
function seededRandom(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

function shuffled<T>(items: readonly T[], seed: number): T[] {
	const random = seededRandom(seed);
	const result = [...items];
	for (let index = result.length - 1; index > 0; index--) {
		const swap = Math.floor(random() * (index + 1));
		[result[index], result[swap]] = [result[swap]!, result[index]!];
	}
	return result;
}

function listedForms(provider: string, id: string, form: Form): string[] {
	if (form === "absent") return [];
	if (form === "bare") return [id];
	if (form === "prefixed") return [`${provider}/${id}`];
	return [id, `${provider}/${id}`];
}

/** Whether `form` lists the id bare. */
function listsBare(form: Form): boolean {
	return form === "bare" || form === "both";
}

/** Whether `form` lists the id under the provider's prefix. */
function listsPrefixed(form: Form): boolean {
	return form === "prefixed" || form === "both";
}

interface Case {
	family: Family;
	rowForm: Form;
	siblingForm: Form;
	listing: string[];
}

function makeCase(family: Family, rowForm: Form, siblingForm: Form, seed: number): Case {
	const listing = shuffled(
		[
			family.unrelated,
			...listedForms(family.provider, family.row, rowForm),
			...listedForms(family.provider, family.sibling, siblingForm),
		],
		seed,
	);
	return { family, rowForm, siblingForm, listing };
}

/** What the model manager sends a discovered row as, the bundled row filling what discovery left out. */
function sentAs(provider: string, row: ModelSpec) {
	const bundled = getBundledModel(provider, row.id);
	const wire = "requestModelId" in row ? (row.requestModelId ?? row.id) : (bundled?.requestModelId ?? row.id);
	const routing = "thinking" in row ? row.thinking?.effortRouting : bundled?.thinking?.effortRouting;
	return { wire, routes: Object.values(routing ?? {}), high: routing?.high };
}

async function checkCase({ family, rowForm, siblingForm, listing }: Case): Promise<void> {
	const fetch: FetchImpl = async () => Response.json({ data: listing.map(id => ({ id })) });
	const rows = (await family.discover(fetch)) ?? [];
	const listed = new Set(listing);

	// Every offered row is sent only under listed ids.
	for (const row of rows) {
		const sent = sentAs(family.provider, row);
		expect({ row: row.id, wire: sent.wire, listed: listed.has(sent.wire) }).toEqual({
			row: row.id,
			wire: sent.wire,
			listed: true,
		});
		for (const route of sent.routes) {
			expect({ row: row.id, route, listed: route !== undefined && listed.has(route) }).toEqual({
				row: row.id,
				route,
				listed: true,
			});
		}
	}

	// A listing under the prefix is its own row, sent as it was listed, with no route or target.
	const prefixedId = `${family.provider}/${family.row}`;
	const prefixed = rows.find(candidate => candidate.id === prefixedId);
	expect({
		wire: prefixed && sentAs(family.provider, prefixed).wire,
		routes: prefixed ? sentAs(family.provider, prefixed).routes : [],
	}).toEqual({ wire: listsPrefixed(rowForm) ? prefixedId : undefined, routes: [] });

	// The bare row's link goes to the sibling only where the endpoint lists the sibling bare. An
	// authored seed is served by its target's listing, bare first, else under the provider's prefix.
	const row = rows.find(candidate => candidate.id === family.row);
	const siblingWire = listsBare(siblingForm) ? family.sibling : undefined;
	if (family.link !== "route") {
		// A discovered alias needs its own bare listing too; an authored seed needs only its target.
		const seedWire = siblingWire ?? (listsPrefixed(siblingForm) ? `${family.provider}/${family.sibling}` : undefined);
		const expected = family.link === "seed alias" ? seedWire : listsBare(rowForm) ? siblingWire : undefined;
		expect(row && sentAs(family.provider, row).wire).toBe(expected);
		return;
	}
	// A row is offered when it is listed bare; its effort route goes to the bare sibling, or is
	// dropped. An effort is offered only when the id it is routed to is listed: a row left with
	// no effort does not reason.
	expect(row && sentAs(family.provider, row).wire).toBe(listsBare(rowForm) ? family.row : undefined);
	if (row) {
		expect(sentAs(family.provider, row).high).toBe(siblingWire);
		const efforts =
			"thinking" in row
				? (row.thinking?.efforts ?? [])
				: (getBundledModel(family.provider, row.id)?.thinking?.efforts ?? []);
		expect({ high: efforts.includes(Effort.High), reasoning: row.reasoning }).toEqual({
			high: siblingWire !== undefined,
			reasoning: siblingWire !== undefined,
		});
	}
}

describe("discovery sends only ids the endpoint listed", () => {
	test("the fixtures hold the links the property needs", () => {
		expect(getBundledModel("aimlapi", "baidu/ernie-4-5-21b-a3b")?.thinking?.effortRouting?.high).toBe(
			"baidu/ernie-4-5-21b-a3b-thinking",
		);
		expect(getBundledModel("openai", "gpt-5.6-sol-pro")?.requestModelId).toBe("gpt-5.6-sol");
		expect(getBundledModel("openai", "gpt-6-luna-decisions")?.requestModelId).toBe("gpt-6-luna");
	});

	test.each([
		{
			name: "aimlapi base bare, its thinking variant only under the prefix",
			family: families[0]!,
			rowForm: "bare" as const,
			siblingForm: "prefixed" as const,
		},
		{
			name: "decisions judge bare, its target only under the prefix",
			family: families[2]!,
			rowForm: "bare" as const,
			siblingForm: "prefixed" as const,
		},
		{
			name: "pro alias alone under the prefix",
			family: families[1]!,
			rowForm: "prefixed" as const,
			siblingForm: "absent" as const,
		},
	])("named case: $name", async ({ family, rowForm, siblingForm }) => {
		await checkCase(makeCase(family, rowForm, siblingForm, SHUFFLE_SEEDS[0]));
	});

	const generated = families.flatMap(family =>
		FORMS.flatMap(rowForm =>
			FORMS.flatMap(siblingForm =>
				SHUFFLE_SEEDS.map(seed => ({ name: family.name, rowForm, siblingForm, seed, family })),
			),
		),
	);
	test.each(generated)(
		"$name: row $rowForm, sibling $siblingForm, seed $seed",
		async ({ family, rowForm, siblingForm, seed }) => {
			await checkCase(makeCase(family, rowForm, siblingForm, seed));
		},
	);
});

describe("at an endpoint whose list is the provider's roster, a listed alias keeps its authored target", () => {
	// `redirected`: the endpoint's list is the roster (served-roster). An alias it lists without its
	// target is offered and sent under its authored target, as upstream sends it: a gateway can serve
	// a target it does not list. An alias listed under the prefix is its own row and sends its own
	// listed id. Outside the roster the property above holds.
	test.each([
		{ listing: ["gpt-5.6-sol-pro"], id: "gpt-5.6-sol-pro", wire: "gpt-5.6-sol" },
		{ listing: ["openai/gpt-5.6-sol-pro"], id: "openai/gpt-5.6-sol-pro", wire: "openai/gpt-5.6-sol-pro" },
		{ listing: ["gpt-5.6-sol-pro", "gpt-5.6-sol"], id: "gpt-5.6-sol-pro", wire: "gpt-5.6-sol" },
	])("$listing sends $id as $wire", async ({ listing, id, wire }) => {
		const fetch: FetchImpl = async () => Response.json({ data: listing.map(listed => ({ id: listed })) });
		const rows =
			(await openaiModelManagerOptions({
				apiKey: "k",
				baseUrl: GATEWAY,
				fetch,
				redirected: true,
			}).fetchDynamicModels?.()) ?? [];
		const row = rows.find(candidate => candidate.id === id);
		expect({ offered: row !== undefined, wire: row && sentAs("openai", row).wire }).toEqual({ offered: true, wire });
	});
});

describe("a bundled reference from another provider lends no wire ids", () => {
	test.each([
		{ provider: "yolo-auto", options: yoloAutoModelManagerOptions },
		{ provider: "nanogpt", options: nanoGptModelManagerOptions },
	])("$provider offers a listed id it borrows Cursor's row for, sent as listed", async ({ provider, options }) => {
		// Cursor's row sends `gpt-5.6-sol-fast` as `gpt-5.6-sol-none-fast` and routes efforts to
		// its own wire ids; those belong to Cursor's endpoint, not to this one's listing.
		expect(getBundledModel("cursor", "gpt-5.6-sol-fast")?.requestModelId).toBe("gpt-5.6-sol-none-fast");
		expect(getBundledModel(provider, "gpt-5.6-sol-fast")).toBeUndefined();
		const fetch: FetchImpl = async () => Response.json({ data: [{ id: "gpt-5.6-sol-fast" }] });
		const rows = (await options({ apiKey: "k", fetch }).fetchDynamicModels?.()) ?? [];
		const row = rows.find(candidate => candidate.id === "gpt-5.6-sol-fast");
		expect(row && (row.requestModelId ?? row.id)).toBe("gpt-5.6-sol-fast");
		expect(row?.thinking?.effortRouting).toBeUndefined();
	});

	// Each case borrows a real bundled row of another provider that routes its efforts to that
	// provider's own ids, which this endpoint did not list. The row keeps the ladder, sent as listed.
	const FIVE_EFFORTS = [Effort.Minimal, Effort.Low, Effort.Medium, Effort.High, Effort.XHigh];
	const urlOf = (input: string | URL | Request) =>
		typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
	test.each([
		{
			provider: "gmi-cloud",
			listed: "arcee-ai/Trinity-Large",
			high: "arcee-ai/trinity-large-thinking",
			// GMI's shared-reference fallback.
			reference: () => resolveModelReference("arcee-ai/Trinity-Large", getBundledModelReferenceIndex()),
			discover: () =>
				gmiCloudModelManagerOptions({
					apiKey: "k",
					fetch: async () => Response.json({ data: [{ id: "arcee-ai/Trinity-Large" }] }),
				}).fetchDynamicModels?.(),
		},
		{
			provider: "fireworks",
			listed: "kimi-k2",
			high: "kimi-k2-thinking",
			// No models.dev row, so Fireworks falls back to the bundled references.
			reference: () => createReferenceResolver(() => createBundledReferenceMap("fireworks"))("kimi-k2"),
			discover: () =>
				fireworksModelManagerOptions({
					apiKey: "k",
					fetch: async input =>
						urlOf(input).includes("/v1/accounts/fireworks/models")
							? Response.json({
									models: [
										{
											name: "accounts/fireworks/models/kimi-k2",
											displayName: "Kimi K2",
											contextLength: 131072,
											supportsTools: true,
											supportsServerless: true,
											state: "READY",
										},
									],
								})
							: Response.json({}),
				}).fetchDynamicModels?.(),
		},
		{
			provider: "litellm",
			listed: "kimi-k2",
			high: "kimi-k2-thinking",
			// The management endpoint's row replaces the listed one; no models.dev row.
			reference: () => createReferenceResolver(new Map())("kimi-k2"),
			discover: () =>
				litellmModelManagerOptions({
					apiKey: "k",
					baseUrl: "http://proxy:4000/v1",
					fetch: async input => {
						const url = urlOf(input);
						if (url === "http://proxy:4000/v1/models") return Response.json({ data: [{ id: "kimi-k2" }] });
						if (url === "http://proxy:4000/model_group/info") {
							return Response.json({
								data: [
									{ model_group: "kimi-k2", mode: "chat", supports_vision: false, supports_reasoning: true },
								],
							});
						}
						return new Response("{}", { status: 404 });
					},
				}).fetchDynamicModels?.(),
		},
		{
			provider: "ollama-cloud",
			listed: "kimi-k2",
			high: "kimi-k2-thinking",
			// `/api/show` unavailable, so the reference supplies the capabilities.
			reference: () => createReferenceResolver(() => createBundledReferenceMap("ollama-cloud"))("kimi-k2"),
			discover: () =>
				ollamaCloudModelManagerOptions({
					apiKey: "k",
					fetch: async input =>
						urlOf(input).endsWith("/api/tags")
							? Response.json({ models: [{ name: "kimi-k2", model: "kimi-k2" }] })
							: new Response("{}", { status: 404 }),
				}).fetchDynamicModels?.(),
		},
	])(
		"$provider keeps the effort ladder of $listed but not another provider's routes",
		async ({ provider, listed, high, reference, discover }) => {
			const borrowed = reference();
			expect({
				foreign: borrowed !== undefined && borrowed.provider !== provider,
				high: borrowed?.thinking?.effortRouting?.high,
				efforts: borrowed?.thinking?.efforts,
			}).toEqual({ foreign: true, high, efforts: FIVE_EFFORTS });
			const rows: readonly ModelSpec[] = (await discover()) ?? [];
			const row = rows.find(candidate => candidate.id === listed);
			expect({
				wire: row && (row.requestModelId ?? row.id),
				routes: row?.thinking?.effortRouting,
				reasoning: row?.reasoning,
				efforts: row?.thinking?.efforts,
			}).toEqual({ wire: listed, routes: undefined, reasoning: true, efforts: FIVE_EFFORTS });
		},
	);
});

describe("an authored seed row at a redirected endpoint is offered only when listed", () => {
	const commandcode = (baseUrl: string | undefined, fetch: FetchImpl) =>
		commandCodeModelManagerOptions({ baseUrl, fetch }).fetchDynamicModels?.() ?? Promise.resolve(undefined);
	const opencodeZen = (baseUrl: string | undefined, fetch: FetchImpl) =>
		opencodeZenModelManagerOptions({ apiKey: "k", baseUrl, fetch }).fetchDynamicModels?.() ??
		Promise.resolve(undefined);
	/** Each offered row's id and the id it is sent under. */
	const wires = async (
		discover: (baseUrl: string | undefined, fetch: FetchImpl) => Promise<readonly ModelSpec[] | null | undefined>,
		baseUrl: string | undefined,
		listing: readonly string[],
	): Promise<Record<string, string | undefined>> => {
		const fetch: FetchImpl = async () => Response.json({ data: listing.map(id => ({ id })) });
		const rows = (await discover(baseUrl, fetch)) ?? [];
		return Object.fromEntries(rows.map(row => [row.id, row.requestModelId ?? row.id]));
	};

	test.each([
		{
			name: "Command Code's typesafe/jev, unlisted",
			discover: commandcode,
			listing: ["glm-5"],
			expected: { "glm-5": "glm-5" },
		},
		{
			name: "OpenCode Zen's jev-1.13, listed bare",
			discover: opencodeZen,
			listing: ["glm-5", "jev-1.13"],
			expected: { "glm-5": "glm-5", "jev-1.13": "jev-1.13" },
		},
		{
			name: "OpenCode Zen's jev-1.13, listed under the provider's prefix",
			discover: opencodeZen,
			listing: ["opencode-zen/jev-1.13"],
			expected: { "jev-1.13": "opencode-zen/jev-1.13" },
		},
	])("$name", async ({ discover, listing, expected }) => {
		expect(await wires(discover, "https://gateway.example", listing)).toEqual(expected);
	});

	test("every seed stays offered at the provider's own endpoint, listed or not", async () => {
		// Control: the vendor serves its seeds whether its `/models` lists them or not.
		expect(await wires(commandcode, undefined, ["glm-5"])).toEqual({
			"glm-5": "glm-5",
			"typesafe/jev": "typesafe/jev",
		});
		expect(await wires(opencodeZen, undefined, ["glm-5"])).toEqual({
			"glm-5": "glm-5",
			"jev-1.13": "jev-1.13",
			"jev-1.13-free": "jev-1.13-free",
			"jev-1.14": "jev-1.14",
			"gemini-decision-1": "gemini-decision-1",
			"gpt-6-luna-decision": "gpt-6-luna-decision",
		});
	});
});
