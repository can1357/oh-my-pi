/**
 * Media an extension's provider generates itself: `speech` and `mediaJobs` of `pi.registerProvider()`.
 * The model registry loads this module, so it holds only the types, their validation and id lookup.
 */
import type { Api, FetchImpl, Model } from "@oh-my-pi/pi-ai";
import { SPEECH_FORMATS, type SpeechFormat, type Usage } from "@oh-my-pi/pi-catalog/types";
import { STENCIL_PROVIDER } from "@oh-my-pi/pi-catalog/wire/stencil-cloud";
import { isRecord } from "@oh-my-pi/pi-utils";
import type { ModelRegistry } from "../../config/model-registry";
import type { MediaKind } from "../../stencil/media-roster";

/** What every media hook of an extension receives beside its request. */
export interface MediaHookOptions {
	/** The provider's key; absent for a provider that needs none. */
	apiKey?: string;
	fetch: FetchImpl;
	/** Aborts on cancel and on timeout. */
	signal?: AbortSignal;
	sessionId?: string;
}

/** Speech options a provider can declare support for. */
export type SpeechOptionName = "voice" | "language" | "speed" | "sampleRate" | "bitRate" | "instructions";

/** What a provider's synthesis accepts; omp drops or replaces the rest and tells the agent. */
export interface SpeechCapabilities {
	/** Formats it can return, its default first. */
	formats: readonly SpeechFormat[];
	/** Options it reads; default: none. */
	options?: readonly SpeechOptionName[];
	/** Slowest and fastest `speed`. */
	speed?: readonly [min: number, max: number];
	/** Longest text of one request, when shorter than omp's own limit. */
	maxChars?: number;
}

/** One synthesis request, holding only options the provider declared. */
export interface ExtensionSpeechRequest {
	text: string;
	format: SpeechFormat;
	voice?: string;
	/** ISO code. */
	language?: string;
	speed?: number;
	sampleRate?: number;
	/** Bits per second. */
	bitRate?: number;
	instructions?: string;
}

export interface ExtensionSpeechResult {
	audio: Uint8Array;
	/** Format of `audio`. */
	format: SpeechFormat;
	usage?: Usage;
}

/** Speech synthesis for a provider's `kind: "tts"` models, whatever their `api`. */
export interface SpeechDefinition {
	capabilities: SpeechCapabilities;
	/** An error's numeric `status` is kept: 401 refreshes the key, and any status lets the next speech model try. */
	synthesize(
		model: Model<Api>,
		request: ExtensionSpeechRequest,
		options: MediaHookOptions,
	): Promise<ExtensionSpeechResult>;
}

/** A model `media.job` lists for the provider. */
export interface ExtensionMediaModel {
	/** The provider's own id; the agent sees `<provider>/<id>`. */
	id: string;
	name: string;
	kind: MediaKind;
	category?: string;
	description?: string;
	/** JSON Schema of the model's input; may be left out when the provider has {@link MediaJobsDefinition.schema}. */
	inputSchema?: Record<string, unknown>;
}

/** One file a finished job made: a public address, or the bytes when downloading them needs a key. */
export type ExtensionMediaOutput = ({ url: string; data?: undefined } | { data: Uint8Array; url?: undefined }) & {
	contentType?: string;
	fileName?: string;
	/** Where the output sits in the model's result (`images[0]`). */
	field?: string;
};

/** A job as the provider reports it, under the provider's own ids. */
export interface ExtensionMediaJob {
	id: string;
	model: string;
	status: "queued" | "running" | "succeeded" | "failed" | "cancelled";
	queuePosition?: number;
	outputs?: readonly ExtensionMediaOutput[];
	/** The answer of a model that returns no files. */
	result?: unknown;
	/** Why the job failed. */
	error?: string;
}

/** A provider's generation jobs, run through `media.job`. Errors keep their numeric `status`. */
export interface MediaJobsDefinition {
	models: readonly ExtensionMediaModel[];
	/** The provider works without a key; default: its models are offered only once it has one. */
	keyless?: boolean;
	/**
	 * Input JSON Schema of `model`, with `$ref`s inlined. Called when a model without `inputSchema` is first inspected
	 * or run, never at startup. A provider with it also takes ids missing from `models`, unless `<provider>/<id>` is
	 * the full id of a catalog model.
	 */
	schema?(model: string, options: MediaHookOptions): Promise<Record<string, unknown>>;
	/**
	 * Starts a job. Sent once, without `signal`: only status 401 repeats it, with another key. A 4xx status except 408
	 * means that nothing ran; after any other error, or no answer for two minutes, the agent is told that the job may
	 * still be billed.
	 */
	submit(
		request: { model: string; input: Record<string, unknown> },
		options: MediaHookOptions,
	): Promise<ExtensionMediaJob>;
	get(id: string, options: MediaHookOptions): Promise<ExtensionMediaJob>;
	/** Without it `media.job.cancel` is refused. */
	cancel?(id: string, options: MediaHookOptions): Promise<ExtensionMediaJob>;
	/** Uploads a local input file and returns the address to send in its place. Without it only URLs are accepted. */
	upload?(file: { path: string; contentType: string; size: number }, options: MediaHookOptions): Promise<string>;
}

const MEDIA_KIND_NAMES: Readonly<Record<MediaKind, true>> = {
	image: true,
	video: true,
	audio: true,
	tts: true,
	"3d": true,
	stt: true,
};
const SPEECH_OPTION_NAMES: Readonly<Record<SpeechOptionName, true>> = {
	voice: true,
	language: true,
	speed: true,
	sampleRate: true,
	bitRate: true,
	instructions: true,
};
/** First segments of hosted model ids: a provider of that name would take their calls over. */
const RESERVED_PROVIDERS: Readonly<Record<string, true>> = { fal: true, "fal-ai": true, [STENCIL_PROVIDER]: true };

function validateSpeech(fail: (reason: string) => never, { capabilities, synthesize }: SpeechDefinition): void {
	if (typeof synthesize !== "function") fail('"speech.synthesize" is required.');
	const formats = capabilities?.formats;
	if (!Array.isArray(formats) || formats.length === 0 || !formats.every(format => SPEECH_FORMATS.includes(format))) {
		fail(`"speech.capabilities.formats" needs at least one of ${SPEECH_FORMATS.join(", ")}.`);
	}
	const { options = [], speed, maxChars } = capabilities;
	const unknown = options.find(option => !Object.hasOwn(SPEECH_OPTION_NAMES, option));
	if (unknown !== undefined) {
		fail(`unknown speech option "${unknown}"; choose from ${Object.keys(SPEECH_OPTION_NAMES).join(", ")}.`);
	}
	if (speed !== undefined && !(speed[0] > 0 && speed[0] <= speed[1])) {
		fail('"speech.capabilities.speed" needs a positive [min, max].');
	}
	if (maxChars !== undefined && !(maxChars > 0)) fail('"speech.capabilities.maxChars" must be positive.');
}

function validateMediaJobs(fail: (reason: string) => never, provider: string, jobs: MediaJobsDefinition): void {
	if (provider.includes("/") || Object.hasOwn(RESERVED_PROVIDERS, provider.toLowerCase())) {
		fail('"mediaJobs" cannot use this provider name: its model ids would read as built-in ones.');
	}
	if (typeof jobs.submit !== "function" || typeof jobs.get !== "function") {
		fail('"mediaJobs" needs "submit" and "get".');
	}
	if (!Array.isArray(jobs.models) || jobs.models.length === 0) fail('"mediaJobs.models" needs at least one model.');
	const ids = new Set<string>();
	for (const { id, name, kind, inputSchema } of jobs.models) {
		if (!id || !name) fail('every media model needs an "id" and a "name".');
		if (ids.has(id)) fail(`media model "${id}" is listed twice.`);
		ids.add(id);
		if (!Object.hasOwn(MEDIA_KIND_NAMES, kind)) {
			fail(`media model "${id}" has kind "${kind}"; choose from ${Object.keys(MEDIA_KIND_NAMES).join(", ")}.`);
		}
		if (inputSchema === undefined ? !jobs.schema : !isRecord(inputSchema)) {
			fail(`media model "${id}" needs an "inputSchema" object, or the provider a "schema" function.`);
		}
	}
}

/** @throws When a provider's media registration is incomplete or claims a built-in name. */
export function validateMediaDefinitions(
	provider: string,
	{ speech, mediaJobs }: { speech?: SpeechDefinition; mediaJobs?: MediaJobsDefinition },
): void {
	const fail = (reason: string): never => {
		throw new Error(`Provider ${provider}: ${reason}`);
	};
	if (speech) validateSpeech(fail, speech);
	if (mediaJobs) validateMediaJobs(fail, provider, mediaJobs);
}

/** The extension provider a public model or job id (`<provider>/<own id>`) belongs to. */
export interface ExtensionTarget {
	provider: string;
	jobs: MediaJobsDefinition;
	/** The provider's own id. */
	id: string;
}

/** Splits a public id of an extension's provider; `undefined` for every other id. */
export function extensionTarget(
	registry: { getProviderMediaJobs(provider: string): MediaJobsDefinition | undefined },
	publicId: string,
): ExtensionTarget | undefined {
	const selector = publicId.trim();
	const slash = selector.indexOf("/");
	if (slash <= 0) return undefined;
	const provider = selector.slice(0, slash);
	const jobs = registry.getProviderMediaJobs(provider);
	return jobs && { provider, jobs, id: selector.slice(slash + 1) };
}

/**
 * The extension provider that runs model `selector`. An id it does not list belongs to the catalog model of that full
 * id, if there is one: OpenRouter's ids start with a vendor's name, which can also be a provider's.
 */
export function extensionModelTarget(
	registry: Pick<ModelRegistry, "getProviderMediaJobs" | "getAll">,
	selector: string,
): ExtensionTarget | undefined {
	const target = extensionTarget(registry, selector);
	if (!target || target.jobs.models.some(model => model.id === target.id)) return target;
	const fullId = `${target.provider}/${target.id}`;
	return registry.getAll("all").some(model => model.id === fullId) ? undefined : target;
}
