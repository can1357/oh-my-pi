import { describe, expect, it } from "bun:test";
import {
	buildCompactionV2Request,
	requestCompactionV2Streaming,
	requestOpenAiRemoteCompaction,
} from "@oh-my-pi/pi-agent-core/compaction/openai";
import { NO_AUTH_SENTINEL } from "@oh-my-pi/pi-ai/auth-retry";
import { clearAwsCredentialCache } from "@oh-my-pi/pi-ai/providers/aws-credentials";
import { sha256Hex, signRequest } from "@oh-my-pi/pi-ai/providers/aws-sigv4";
import type { FetchImpl, Model } from "@oh-my-pi/pi-ai/types";
import { transportFetch } from "@oh-my-pi/pi-ai/utils/transport-fetch";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { TempDir } from "@oh-my-pi/pi-utils/temp";
import { withEnvValues as withEnv } from "./helpers/uagent2";

/**
 * Bedrock Mantle compaction through the real provider preparation and the real SigV4 signer: the request's
 * credentials come from a web-identity token exchanged at STS, which this fixture answers with dummy credentials and
 * can hold while the test changes what the request's admission checks.
 */
const REGION = "us-west-2";
const STS_URL = `https://sts.${REGION}.amazonaws.com/`;
const MANTLE_ORIGIN = `https://bedrock-mantle.${REGION}.api.aws`;
const DUMMY_CREDENTIALS = {
	accessKeyId: "ASIAWEBIDENTITYEXAMPLE",
	secretAccessKey: "s",
	sessionToken: "web-identity-session-token",
};
/** Every ambient AWS source, cleared so only the fixture's web identity resolves credentials (no IMDS, no profiles). */
const CLEAN_AWS_ENV = {
	AWS_BEARER_TOKEN_BEDROCK: undefined,
	AWS_ACCESS_KEY_ID: undefined,
	AWS_SECRET_ACCESS_KEY: undefined,
	AWS_SESSION_TOKEN: undefined,
	AWS_PROFILE: undefined,
	AWS_DEFAULT_REGION: undefined,
	AWS_SDK_LOAD_CONFIG: undefined,
	AWS_ROLE_SESSION_NAME: undefined,
	AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: undefined,
	AWS_CONTAINER_CREDENTIALS_FULL_URI: undefined,
	AWS_CONTAINER_AUTHORIZATION_TOKEN: undefined,
	AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE: undefined,
	AWS_EC2_METADATA_SERVICE_ENDPOINT: undefined,
	AWS_EC2_METADATA_SERVICE_ENDPOINT_MODE: undefined,
	AWS_EC2_METADATA_DISABLED: "true",
};

const model: Model<"openai-responses"> = buildModel({
	id: "openai.gpt-6-sol",
	name: "GPT-6 Sol",
	api: "openai-responses",
	provider: "bedrock-mantle",
	baseUrl: "https://bedrock-mantle.{region}.api.aws/openai/v1",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 400_000,
	maxTokens: 128_000,
});

/** Runs `run` with only the fixture's web identity as an AWS credential source and an empty credential cache. */
async function withWebIdentity<T>(run: () => Promise<T>): Promise<T> {
	await using dir = await TempDir.create("bedrock-compaction-admission-");
	const tokenFile = dir.join("web-identity-token");
	await Bun.write(tokenFile, "web-identity-token");
	const env: Record<string, string | undefined> = {
		...CLEAN_AWS_ENV,
		AWS_REGION: REGION,
		AWS_CONFIG_FILE: dir.join("missing-config"),
		AWS_SHARED_CREDENTIALS_FILE: dir.join("missing-credentials"),
		AWS_WEB_IDENTITY_TOKEN_FILE: tokenFile,
		AWS_ROLE_ARN: "arn:aws:iam::123456789012:role/compaction",
	};
	return await withEnv(env, run, clearAwsCredentialCache);
}

function stsResponse(expiration: Date): Response {
	const { accessKeyId, secretAccessKey, sessionToken } = DUMMY_CREDENTIALS;
	return new Response(
		`<AssumeRoleWithWebIdentityResponse><AssumeRoleWithWebIdentityResult><Credentials><AccessKeyId>${accessKeyId}</AccessKeyId><SecretAccessKey>${secretAccessKey}</SecretAccessKey><SessionToken>${sessionToken}</SessionToken><Expiration>${expiration.toISOString()}</Expiration></Credentials></AssumeRoleWithWebIdentityResult></AssumeRoleWithWebIdentityResponse>`,
		{ headers: { "content-type": "text/xml" } },
	);
}

interface InferenceRequest {
	url: string;
	headers: Headers;
	body: Uint8Array;
}

interface SignerWire {
	fetch: FetchImpl;
	/** Credential traffic: one entry per STS exchange. */
	sts: string[];
	/** Inference traffic: one entry per compaction request that reached the wire. */
	inference: InferenceRequest[];
}

/**
 * The network beneath the signer. STS exchanges are counted apart from inference requests; `hold` can keep the Nth
 * exchange unanswered until it resolves. Credentials expire inside the cache's refresh skew by default, so every send
 * exchanges the token again.
 */
function signerWire(
	protocol: Protocol,
	options: {
		hold?: (exchange: number) => Promise<void> | undefined;
		respond?: (attempt: number) => Response | undefined;
		expiration?: () => Date;
	} = {},
): SignerWire {
	const sts: string[] = [];
	const inference: InferenceRequest[] = [];
	const fetch: FetchImpl = async (input, init) => {
		const url = String(input);
		if (url === STS_URL) {
			sts.push(typeof init?.body === "string" ? init.body : "");
			await options.hold?.(sts.length);
			return stsResponse(options.expiration?.() ?? new Date(Date.now() + 30_000));
		}
		const body = init?.body instanceof Uint8Array ? init.body : new TextEncoder().encode(String(init?.body ?? ""));
		inference.push({ url, headers: new Headers(init?.headers), body });
		return options.respond?.(inference.length) ?? protocol.response();
	};
	return { fetch, sts, inference };
}

interface SendOptions {
	fetch: FetchImpl;
	beforeDispatch?: () => void;
	onDispatchRefusal?: (error: unknown) => void;
	signal?: AbortSignal;
	apiKey?: string;
	memory?: string;
	retryWait?: (delayMs: number, signal?: AbortSignal) => Promise<void>;
}

interface Protocol {
	readonly name: string;
	readonly path: string;
	readonly encrypted: string;
	response(): Response;
	send(options: SendOptions): Promise<unknown>;
}

const V1: Protocol = {
	name: "V1",
	path: "/openai/v1/responses/compact",
	encrypted: "enc-v1",
	response: () => Response.json({ output: [{ type: "compaction", encrypted_content: "enc-v1" }] }),
	send: ({ apiKey = NO_AUTH_SENTINEL, memory = "MEMORY generation 1", signal, retryWait: _, ...options }) =>
		requestOpenAiRemoteCompaction(
			model,
			apiKey,
			[{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }],
			memory,
			signal,
			options,
		),
};

const V2: Protocol = {
	name: "V2",
	path: "/openai/v1/responses",
	encrypted: "enc-v2",
	response: () =>
		new Response(
			[
				{
					type: "response.output_item.done",
					output_index: 0,
					item: { type: "compaction", encrypted_content: "enc-v2" },
				},
				{
					type: "response.completed",
					response: { id: "response-enc-v2", usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } },
				},
			]
				.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
				.join(""),
			{ headers: { "content-type": "text/event-stream" } },
		),
	send: ({ apiKey = NO_AUTH_SENTINEL, memory = "MEMORY generation 1", signal, ...options }) =>
		requestCompactionV2Streaming(
			model,
			apiKey,
			buildCompactionV2Request(model, {
				model: model.id,
				input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }],
				instructions: memory,
				stream: true,
				store: false,
			}),
			signal,
			options,
		),
};

const PROTOCOLS = [V1, V2] as const;

/**
 * The memory publication a compaction's admission captures, as session memory's admission does: once a newer
 * publication replaces it, the admission refuses the request with `refusal`.
 */
class Publication {
	#generation = 1;

	get memory(): string {
		return `MEMORY generation ${this.#generation}`;
	}

	publish(): void {
		this.#generation++;
	}

	admission(name: string, log: string[], refusal: unknown): () => void {
		const captured = this.#generation;
		return () => {
			log.push(name);
			if (this.#generation !== captured) throw refusal;
		};
	}
}

type Composition = (
	wire: FetchImpl,
	publication: Publication,
	log: string[],
	refusal: unknown,
) => Pick<SendOptions, "fetch" | "beforeDispatch">;

/**
 * Where the request's admission lives: its own `beforeDispatch`, an admission its fetch retained from an earlier pass,
 * or both (the retained one a plain permit, the request's own checking the publication). The last column is every
 * admission call one inference send makes, in order.
 */
const COMPOSITIONS: readonly (readonly [string, Composition, readonly string[]])[] = [
	[
		"its own admission",
		(wire, publication, log, refusal) => ({
			fetch: wire,
			beforeDispatch: publication.admission("own", log, refusal),
		}),
		["own"],
	],
	[
		"an admission its fetch retained",
		(wire, publication, log, refusal) => ({
			fetch: transportFetch(model, wire, publication.admission("retained", log, refusal)),
		}),
		["retained"],
	],
	[
		"both",
		(wire, publication, log, refusal) => ({
			fetch: transportFetch(model, wire, () => {
				log.push("retained");
			}),
			beforeDispatch: publication.admission("own", log, refusal),
		}),
		["retained", "own"],
	],
];

const PROTOCOL_COMPOSITIONS = PROTOCOLS.flatMap(protocol =>
	COMPOSITIONS.map(
		([composition, compose, admitted]) => [protocol.name, composition, protocol, compose, admitted] as const,
	),
);

const REFUSALS = [
	["an Error", new RangeError("memory publication withdrawn")],
	["a string", "memory publication withdrawn"],
	["undefined", undefined],
] as const;

type Outcome = { rejected: false; value: unknown } | { rejected: true; error: unknown };

function settle(pending: Promise<unknown>): Promise<Outcome> {
	return pending.then(
		value => ({ rejected: false as const, value }),
		(error: unknown) => ({ rejected: true as const, error }),
	);
}

/** `x-amz-date` (`YYYYMMDDTHHMMSSZ`) as a Date. */
function amzDate(value: string): Date {
	return new Date(
		`${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6, 8)}T${value.slice(9, 11)}:${value.slice(11, 13)}:${value.slice(13, 15)}Z`,
	);
}

/** Asserts the request went to the regional Mantle endpoint, carrying `memory`, SigV4-signed over its body. */
async function expectSignedRequest(request: InferenceRequest | undefined, protocol: Protocol, memory: string) {
	if (!request) throw new Error("no inference request reached the wire");
	const url = new URL(request.url);
	expect(`${url.origin}${url.pathname}`).toBe(`${MANTLE_ORIGIN}${protocol.path}`);
	expect(new TextDecoder().decode(request.body)).toContain(memory);
	const date = request.headers.get("x-amz-date") ?? "";
	const expected = await signRequest({
		method: "POST",
		host: url.host,
		path: url.pathname,
		query: url.search.slice(1),
		body: request.body,
		region: REGION,
		service: "bedrock-mantle",
		credentials: DUMMY_CREDENTIALS,
		headers: { "content-type": request.headers.get("content-type") ?? "application/json" },
		date: amzDate(date),
	});
	expect({
		authorization: request.headers.get("authorization"),
		contentSha256: request.headers.get("x-amz-content-sha256"),
		securityToken: request.headers.get("x-amz-security-token"),
	}).toEqual({
		authorization: expected.authorization,
		contentSha256: await sha256Hex(request.body),
		securityToken: DUMMY_CREDENTIALS.sessionToken,
	});
	expect(request.headers.get("authorization")).toStartWith(
		`AWS4-HMAC-SHA256 Credential=${DUMMY_CREDENTIALS.accessKeyId}/${date.slice(0, 8)}/${REGION}/bedrock-mantle/aws4_request`,
	);
}

/** A gate on the Nth STS exchange: `held` resolves once that exchange is waiting, which stays unanswered until `release`. */
function credentialGate(exchange = 1) {
	const held = Promise.withResolvers<void>();
	const released = Promise.withResolvers<void>();
	return {
		held: held.promise,
		release: () => released.resolve(),
		hold: (call: number) => {
			if (call !== exchange) return undefined;
			held.resolve();
			return released.promise;
		},
	};
}

describe("Bedrock Mantle compaction admission beneath SigV4 signing", () => {
	// Failure mode: the admission runs above Bedrock's asynchronous signer, so a memory publication that changes while
	// credentials resolve is never checked again and the stale compaction prompt is signed and sent; or an admission
	// the fetch retained also admits the STS credential exchange, spending itself on traffic that is not the payload.
	it.each(
		PROTOCOLS.flatMap(protocol =>
			COMPOSITIONS.flatMap(([composition, compose, admitted]) =>
				REFUSALS.map(
					([value, refusal]) => [protocol.name, composition, value, protocol, compose, admitted, refusal] as const,
				),
			),
		),
	)(
		"%s: refuses a request whose memory changed while credentials resolved, through %s, with %s: nothing stale sent",
		async (_name, _composition, _value, protocol, compose, admitted, refusal) => {
			await withWebIdentity(async () => {
				const gate = credentialGate();
				const wire = signerWire(protocol, { hold: gate.hold });
				const publication = new Publication();
				const log: string[] = [];
				const told: unknown[] = [];
				const pending = settle(
					protocol.send({
						...compose(wire.fetch, publication, log, refusal),
						memory: publication.memory,
						onDispatchRefusal: error => told.push(error),
					}),
				);
				await gate.held;
				publication.publish();
				gate.release();
				const outcome = await pending;
				expect({
					inference: wire.inference.length,
					sts: wire.sts.length,
					admissions: log,
					told: told.length,
					rejected: outcome.rejected,
				}).toEqual({ inference: 0, sts: 1, admissions: [...admitted], told: 1, rejected: true });
				expect(outcome.rejected && outcome.error).toBe(refusal);
				expect(told[0]).toBe(refusal);

				// A later explicit request, admitted at the new publication, is signed and sent once.
				const repaired: string[] = [];
				const result = await protocol.send({
					...compose(wire.fetch, publication, repaired, refusal),
					memory: publication.memory,
				});
				expect(result).toMatchObject({ compactionItem: { encrypted_content: protocol.encrypted } });
				expect(repaired).toEqual([...admitted]);
				expect(wire.inference).toHaveLength(1);
				await expectSignedRequest(wire.inference[0], protocol, publication.memory);
			});
		},
	);

	// Failure mode: an admission the request's fetch retained admits the credential exchange too, so one signed send
	// spends two admissions; or the signed request on the wire is not the one the admission let through.
	it.each(PROTOCOL_COMPOSITIONS)(
		"%s: sends a valid SigV4-signed compaction through %s, admitted once and only at the inference send",
		async (_name, _composition, protocol, compose, admitted) => {
			await withWebIdentity(async () => {
				const wire = signerWire(protocol);
				const publication = new Publication();
				const log: string[] = [];
				const told: unknown[] = [];
				const result = await protocol.send({
					...compose(wire.fetch, publication, log, new RangeError("unexpected refusal")),
					memory: publication.memory,
					onDispatchRefusal: error => told.push(error),
				});
				expect({ inference: wire.inference.length, sts: wire.sts.length, admissions: log, told }).toEqual({
					inference: 1,
					sts: 1,
					admissions: [...admitted],
					told: [],
				});
				expect(result).toMatchObject({ compactionItem: { encrypted_content: protocol.encrypted } });
				await expectSignedRequest(wire.inference[0], protocol, publication.memory);
			});
		},
	);

	// Failure mode: a refusal the admission recorded first is replaced by a cancellation that arrives after it, so the
	// owner reports a cancellation (or, with the admission above signing, nothing is refused and the stale prompt goes).
	it.each(
		PROTOCOLS.flatMap(protocol =>
			REFUSALS.map(([value, refusal]) => [protocol.name, value, protocol, refusal] as const),
		),
	)(
		"%s: keeps a refusal recorded beneath the signer, %s, when the caller cancels right after it",
		async (_name, _value, protocol, refusal) => {
			await withWebIdentity(async () => {
				const gate = credentialGate();
				const wire = signerWire(protocol, { hold: gate.hold });
				const publication = new Publication();
				const controller = new AbortController();
				const cancellation = new Error("compaction cancelled after the refusal");
				const log: string[] = [];
				const told: unknown[] = [];
				const pending = settle(
					protocol.send({
						fetch: wire.fetch,
						beforeDispatch: publication.admission("own", log, refusal),
						memory: publication.memory,
						signal: controller.signal,
						onDispatchRefusal: error => {
							told.push(error);
							controller.abort(cancellation);
						},
					}),
				);
				await gate.held;
				publication.publish();
				gate.release();
				const outcome = await pending;
				expect({
					inference: wire.inference.length,
					told: told.length,
					rejected: outcome.rejected,
					aborted: controller.signal.aborted,
				}).toEqual({ inference: 0, told: 1, rejected: true, aborted: true });
				expect(outcome.rejected && outcome.error).toBe(refusal);
			});
		},
	);

	// Failure mode: a cancellation that came first is recorded as a refusal once the admission, reached after the
	// signer, throws: the caller is told a refusal for a request it cancelled.
	it.each(PROTOCOLS.map(protocol => [protocol.name, protocol] as const))(
		"%s: ends a request cancelled while credentials resolve as that cancellation, telling no refusal",
		async (_name, protocol) => {
			await withWebIdentity(async () => {
				const gate = credentialGate();
				const wire = signerWire(protocol, { hold: gate.hold });
				const publication = new Publication();
				const controller = new AbortController();
				const cancellation = new Error("compaction cancelled");
				const told: unknown[] = [];
				const pending = settle(
					protocol.send({
						fetch: wire.fetch,
						beforeDispatch: publication.admission("own", [], new RangeError("memory publication withdrawn")),
						memory: publication.memory,
						signal: controller.signal,
						onDispatchRefusal: error => told.push(error),
					}),
				);
				await gate.held;
				controller.abort(cancellation);
				publication.publish();
				gate.release();
				const outcome = await pending;
				expect({ inference: wire.inference.length, told, rejected: outcome.rejected }).toEqual({
					inference: 0,
					told: [],
					rejected: true,
				});
				expect(outcome.rejected && outcome.error).toBe(cancellation);
			});
		},
	);

	// Failure mode: a V2 transient retry is admitted above the signer, so the retry signs and sends the stale prompt
	// after the memory changed while its credentials resolved.
	it("V2: admits each transient retry once, beneath the signer, and refuses the retry whose memory changed", async () => {
		await withWebIdentity(async () => {
			const gate = credentialGate(2);
			const wire = signerWire(V2, {
				hold: gate.hold,
				respond: attempt => (attempt === 1 ? new Response("overloaded", { status: 503 }) : undefined),
			});
			const publication = new Publication();
			const refusal = new RangeError("memory publication withdrawn");
			const log: string[] = [];
			const told: unknown[] = [];
			const pending = settle(
				V2.send({
					fetch: wire.fetch,
					beforeDispatch: publication.admission("own", log, refusal),
					memory: publication.memory,
					onDispatchRefusal: error => told.push(error),
					retryWait: async () => {},
				}),
			);
			await gate.held;
			publication.publish();
			gate.release();
			const outcome = await pending;
			expect({
				inference: wire.inference.length,
				sts: wire.sts.length,
				admissions: log,
				told: told.length,
				rejected: outcome.rejected,
			}).toEqual({ inference: 1, sts: 2, admissions: ["own", "own"], told: 1, rejected: true });
			expect(outcome.rejected && outcome.error).toBe(refusal);
		});
	});

	// Failure mode: moving the admission beneath the signer loses the signer's own 401 handling, so stale cached
	// credentials keep signing later requests, or a provider 401 is reported as a refusal.
	it.each(PROTOCOLS.map(protocol => [protocol.name, protocol] as const))(
		"%s: still drops cached credentials after an actual 401 and reports it as no refusal",
		async (_name, protocol) => {
			await withWebIdentity(async () => {
				const wire = signerWire(protocol, {
					respond: attempt => (attempt === 1 ? new Response("expired", { status: 401 }) : undefined),
					expiration: () => new Date(Date.now() + 3_600_000),
				});
				const publication = new Publication();
				const log: string[] = [];
				const told: unknown[] = [];
				const send = () =>
					protocol.send({
						fetch: wire.fetch,
						beforeDispatch: publication.admission("own", log, new RangeError("unexpected refusal")),
						memory: publication.memory,
						onDispatchRefusal: error => told.push(error),
					});
				const first = await settle(send());
				expect(first).toMatchObject({ rejected: true, error: { status: 401 } });
				await send();
				expect({ inference: wire.inference.length, sts: wire.sts.length, admissions: log, told }).toEqual({
					inference: 2,
					sts: 2,
					admissions: ["own", "own"],
					told: [],
				});
				await expectSignedRequest(wire.inference[1], protocol, publication.memory);
			});
		},
	);

	// Failure mode: the bearer route, which signs nothing, loses its admission or runs it twice once the admission
	// moves into the transport.
	it.each(PROTOCOL_COMPOSITIONS)(
		"%s: admits a bearer-token compaction through %s once, at its send",
		async (_name, _composition, protocol, compose, admitted) => {
			await withWebIdentity(async () => {
				const wire = signerWire(protocol);
				const publication = new Publication();
				const log: string[] = [];
				const result = await protocol.send({
					...compose(wire.fetch, publication, log, new RangeError("unexpected refusal")),
					apiKey: "k",
					memory: publication.memory,
				});
				expect(result).toMatchObject({ compactionItem: { encrypted_content: protocol.encrypted } });
				expect({ inference: wire.inference.length, sts: wire.sts.length, admissions: log }).toEqual({
					inference: 1,
					sts: 0,
					admissions: [...admitted],
				});
				expect(wire.inference[0]?.headers.get("authorization")).toBe("Bearer k");
			});
		},
	);
});
