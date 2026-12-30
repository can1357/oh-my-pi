/** Eval's media namespace. Both kernels and the reference index use the same session-specific action list. */
import * as path from "node:path";
import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { isRecord, prompt, truncate } from "@oh-my-pi/pi-utils";
import type { HostEvalPreludeDefinition } from "../../eval/preludes";
import audioGuide from "../../prompts/tools/media-audio.md" with { type: "text" };
import imageGuide from "../../prompts/tools/media-image.md" with { type: "text" };
import jobGuide from "../../prompts/tools/media-job.md" with { type: "text" };
import meshGuide from "../../prompts/tools/media-mesh.md" with { type: "text" };
import soundGuide from "../../prompts/tools/media-sound.md" with { type: "text" };
import speechGuide from "../../prompts/tools/media-speech.md" with { type: "text" };
import videoGuide from "../../prompts/tools/media-video.md" with { type: "text" };
import indexGuide from "../../prompts/tools/media.md" with { type: "text" };
import { resolveToCwd } from "../path-utils";
import { ternShowsMedia } from "../tern-media";
import { ToolError } from "../tool-errors";
import { audioOutputPath, MEDIA_AUDIO_ACTIONS, runMediaAudioAction } from "./audio";
import { imageOutputPath, MEDIA_IMAGE_ACTIONS, runMediaImageAction } from "./image";
import { MEDIA_JOB_ACTIONS, runMediaJobAction } from "./job";
import { MEDIA_MESH_ACTIONS, meshOutputPath, runMediaMeshAction } from "./mesh";
import mediaJavascript from "./prelude.js" with { type: "text" };
import mediaPython from "./prelude.py" with { type: "text" };
import { MEDIA_SOUND_ACTIONS, runMediaSoundAction, soundOutputPath } from "./sound";
import { MEDIA_SPEECH_ACTIONS, runMediaSpeechAction, speechOutputPath } from "./speech";
import { type MediaAvailability, type MediaContext, mediaOutputOption, offersMedia, unwrapFileInput } from "./types";
import { MEDIA_VIDEO_ACTIONS, runMediaVideoAction, videoOutputPath } from "./video";

/** Session dependencies; refresh on invocation or help reads, not in the hot prelude listing path. */
export interface MediaPreludeHost {
	available(options?: { refresh: boolean }): MediaAvailability;
	context(): MediaContext;
}

type Params = Record<string, unknown>;
type Runner<A> = (
	action: A,
	params: Params,
	available: MediaAvailability,
	callId: string,
	ctx: MediaContext,
	signal?: AbortSignal,
) => Promise<AgentToolResult<unknown>>;

interface Method {
	group: string;
	positions: readonly string[];
	/** The path the call saves to, read the way its runner reads it. */
	outputPath(params: Params): string | undefined;
	invoke(
		params: Params,
		available: MediaAvailability,
		callId: string,
		ctx: MediaContext,
		signal?: AbortSignal,
	): Promise<AgentToolResult<unknown>>;
}

const methods = new Map<string, Method>();

// Only the host interprets arguments. The kernels need no schema, option tables or knowledge of file wrappers.
function register<A extends string>(
	group: string,
	actions: readonly A[],
	positions: Record<NoInfer<A>, string[]>,
	run: Runner<A>,
	outputPath: (action: A, params: Params) => string | undefined,
): void {
	for (const action of actions) {
		methods.set(`${group}.${action}`, {
			group,
			positions: positions[action],
			outputPath: outputPath.bind(undefined, action),
			invoke: run.bind(undefined, action),
		});
	}
}

register(
	"image",
	MEDIA_IMAGE_ACTIONS,
	{
		gen: ["prompt"],
		edit: ["images", "prompt"],
		removeBg: ["image"],
		upscale: ["image"],
		inpaint: ["image", "mask", "prompt"],
		erase: ["image", "mask"],
		outpaint: ["image"],
		vectorize: ["image"],
	},
	runMediaImageAction,
	(_action, params) => imageOutputPath(params),
);
register(
	"speech",
	MEDIA_SPEECH_ACTIONS,
	{
		speak: ["text"],
		transcribe: ["audio"],
		dialogue: ["turns"],
		convert: ["audio"],
	},
	runMediaSpeechAction,
	(_action, params) => speechOutputPath(params),
);
register(
	"audio",
	MEDIA_AUDIO_ACTIONS,
	{
		sfx: ["prompt"],
		music: ["prompt"],
		separate: ["input"],
		isolate: ["input"],
		fromVideo: ["video"],
		edit: ["audio", "prompt"],
		extend: ["audio", "prompt"],
	},
	runMediaAudioAction,
	(_action, params) => audioOutputPath(params),
);
register(
	"sound",
	MEDIA_SOUND_ACTIONS,
	{
		gen: ["prompt"],
		extend: ["audio", "prompt"],
		voices: ["query"],
		preview: ["voice"],
		clips: [],
		fetch: ["id"],
	},
	(action, params, _available, callId, ctx, signal) => runMediaSoundAction(action, params, callId, ctx, signal),
	soundOutputPath,
);
register(
	"mesh",
	MEDIA_MESH_ACTIONS,
	{
		gen: ["input"],
		retexture: ["mesh", "image"],
		rig: ["mesh"],
		motion: ["prompt"],
	},
	runMediaMeshAction,
	(_action, params) => meshOutputPath(params),
);
register(
	"video",
	MEDIA_VIDEO_ACTIONS,
	{
		gen: ["prompt"],
		edit: ["video", "prompt"],
		extend: ["video", "prompt"],
		upscale: ["video"],
		lipsync: ["target", "audio"],
		interpolate: ["video"],
	},
	runMediaVideoAction,
	videoOutputPath,
);
register(
	"job",
	MEDIA_JOB_ACTIONS,
	{
		models: ["query"],
		schema: ["model"],
		run: ["model", "input"],
		submit: ["model", "input"],
		get: ["id"],
		cancel: ["id"],
	},
	(action, params, _available, _callId, ctx, signal) => runMediaJobAction(action, params, ctx, signal),
	// The others save nothing.
	(action, params) => (action === "run" || action === "get" ? mediaOutputOption(params) : undefined),
);

/** `audio` includes speech models like Kokoro and Gemini TTS as well as sound and music. */
function surface({ image, speechTts, speechStt, openrouterVideo, sound, kinds }: MediaAvailability) {
	const hostedImage = kinds.includes("image");
	const hostedVideo = kinds.includes("video");
	const audio = kinds.includes("audio");
	const hostedTts = kinds.includes("tts") || audio;
	const hostedStt = kinds.includes("stt");
	const tts = speechTts.length > 0 || hostedTts;
	const stt = speechStt.length > 0 || hostedStt;
	const groups = {
		image: hostedImage ? MEDIA_IMAGE_ACTIONS : image ? ["gen", "edit"] : [],
		speech: MEDIA_SPEECH_ACTIONS.filter(action => {
			switch (action) {
				case "speak":
					return tts;
				case "transcribe":
					return stt;
				case "dialogue":
					return hostedTts;
				case "convert":
					return audio;
			}
		}),
		audio: audio ? MEDIA_AUDIO_ACTIONS : [],
		sound: sound ? MEDIA_SOUND_ACTIONS : [],
		mesh: kinds.includes("3d") ? MEDIA_MESH_ACTIONS : [],
		video: hostedVideo ? MEDIA_VIDEO_ACTIONS : openrouterVideo ? ["gen"] : [],
		job: kinds.length ? MEDIA_JOB_ACTIONS : [],
	};
	return {
		groups,
		flags: {
			image_model_required: image === "explicit" && !hostedImage,
			hosted_image: hostedImage,
			hosted_video: hostedVideo,
			openrouter_video: openrouterVideo,
			tts,
			stt,
			hosted_tts: hostedTts,
			hosted_stt: hostedStt,
			hosted_audio: audio,
			speech_local: speechTts.includes("local-inference"),
			stt_local: speechStt.includes("local-inference"),
			kinds: kinds.join(", "),
		},
	};
}

const guides: Record<string, string> = {
	image: imageGuide,
	speech: speechGuide,
	audio: audioGuide,
	sound: soundGuide,
	mesh: meshGuide,
	video: videoGuide,
	job: jobGuide,
};

function activeGroups(groups: Record<string, readonly string[]>): Record<string, readonly string[]> {
	const active: Record<string, readonly string[]> = {};
	for (const name in groups) if (groups[name]?.length) active[name] = groups[name]!;
	return active;
}

function bindArguments(op: string, method: Method, args: readonly unknown[], kwargs: Params): Params {
	const positional = method.positions;
	const params: Params = Object.create(null);
	function merge(options: Params): void {
		for (const key in options) {
			if (!Object.hasOwn(options, key) || options[key] === undefined) continue;
			// Only public options cross the language boundary. Model inputs and `extra` keep their own spelling.
			const name = key.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase());
			if (Object.hasOwn(params, name)) throw new ToolError(`media.${op}: ${name} supplied twice.`);
			params[name] = options[key];
		}
	}
	for (const [i, value] of args.entries()) {
		const key = positional[i];
		if (isRecord(value) && !Array.isArray(value)) {
			// A model's entire raw input is positional, as are files returned by earlier calls.
			const raw = method.group === "job" && key === "input";
			const file = key && ("path" in value || "url" in value || "data" in value);
			if (key === "id" && typeof value.jobId === "string") {
				params.id = value.jobId;
				continue;
			}
			if (key === "model" && typeof value.id === "string") {
				params.model = value.id;
				continue;
			}
			if (!raw && !file && !(key === "turns" && "text" in value)) {
				merge(value);
				continue;
			}
		}
		if (!key) throw new ToolError(`media.${op} takes ${positional.join(", ")} and an optional options object.`);
		if (value !== null && value !== undefined)
			params[key] = key === "turns" && isRecord(value) && !Array.isArray(value) ? [value] : value;
	}
	merge(kwargs);
	return params;
}

/** Methods that only look something up; every other one may spend credits or write files. */
const READ_METHODS: ReadonlySet<unknown> = new Set(["job.models", "job.schema", "sound.voices", "sound.clips"]);

/** Absolute path of a file a call names; `undefined` when it names none or an internal URL, which is no local file. */
function localPath(named: string | undefined, cwd: string): string | undefined {
	if (named === undefined) return undefined;
	try {
		return resolveToCwd(named, cwd);
	} catch {
		return undefined;
	}
}

function describeCall(parameters: unknown): string {
	if (!isRecord(parameters) || typeof parameters.op !== "string") return "media";
	const method = methods.get(parameters.op);
	if (!method) return "media";
	const first = Array.isArray(parameters.args) ? parameters.args[0] : undefined;
	const named = isRecord(first) ? first : parameters.kwargs;
	const value = typeof first === "string" ? first : isRecord(named) ? named[method.positions[0]!] : undefined;
	const argument = typeof value === "string" ? JSON.stringify(truncate(value, 60)) : "";
	return `media.${parameters.op}(${argument})`;
}

/** Install only runnable methods and recheck permissions even for functions captured before a logout. */
export function createMediaPrelude(host: MediaPreludeHost): HostEvalPreludeDefinition {
	let last: MediaAvailability | undefined;
	let javascript: string;
	let python: string;
	function prepareSources(): void {
		const available = host.available();
		if (available === last) return;
		last = available;
		const manifest = JSON.stringify(activeGroups(surface(available).groups));
		javascript = `(${mediaJavascript.trim().replace(/;$/, "")})(${manifest});`;
		python = `${mediaPython.trim()}\n\nmedia = _make_media(${manifest})\ndel _make_media\n`;
	}
	return {
		name: "media",
		summary: "Generate and edit images, speech, audio, video and meshes; discover models and schedule jobs.",
		enabled: () => offersMedia(host.available()),
		get documentation() {
			const groups = activeGroups(surface(host.available({ refresh: true })).groups);
			const namespaces = [];
			for (const name in groups) namespaces.push({ name, actions: groups[name]!.join(", ") });
			return prompt.render(indexGuide, { namespaces, hosted: !!groups.job });
		},
		get topics() {
			const { groups, flags } = surface(host.available());
			const topics: Record<string, string> = {};
			for (const name in activeGroups(groups)) topics[name] = prompt.render(guides[name]!, flags);
			return topics;
		},
		get javascript() {
			prepareSources();
			return javascript;
		},
		get python() {
			prepareSources();
			return python;
		},
		exports: ["media"],
		approval: parameters => (isRecord(parameters) && READ_METHODS.has(parameters.op) ? "read" : "write"),
		approvalRestrictionPaths(parameters) {
			if (!isRecord(parameters) || typeof parameters.op !== "string" || !Array.isArray(parameters.args)) return;
			const { op, args, kwargs } = parameters;
			const method = methods.get(op);
			if (!method || READ_METHODS.has(op)) return;
			const params = bindArguments(op, method, args, isRecord(kwargs) ? kwargs : {});
			const cwd = host.context().sessionManager.getCwd();
			const output = localPath(method.outputPath(params), cwd);
			// Saving over a symlink replaces the link itself, so its own folder counts as well as the one it points to.
			const paths = output === undefined ? [] : [output, path.dirname(output)];
			// The hosted groups do not report the files they read.
			const input = method.group === "sound" ? localPath(unwrapFileInput(params.audio), cwd) : undefined;
			if (input !== undefined) paths.push(input);
			return paths;
		},
		async invoke(parameters, { signal, toolCallId, onMedia }) {
			if (!isRecord(parameters) || typeof parameters.op !== "string" || !Array.isArray(parameters.args))
				throw new ToolError("Expected a media method and arguments.");
			const { op, args, kwargs = {} } = parameters;
			const method = methods.get(op);
			const available = host.available({ refresh: true });
			const groups: Record<string, readonly string[]> = surface(available).groups;
			if (!method || !groups[method.group]?.includes(op.slice(method.group.length + 1))) {
				throw new ToolError(`media.${op} is not available. Read help://eval/media for this session's actions.`);
			}
			if (!isRecord(kwargs) || Array.isArray(kwargs)) throw new ToolError(`media.${op} expects named options.`);
			const params = bindArguments(op, method, args, kwargs);
			const silent = params.silent === true;
			delete params.silent;
			const result = await method.invoke(params, available, toolCallId, host.context(), signal);
			// Only actual saved outputs, never caller input paths, schema examples or URLs from the provider.
			const files = isRecord(result.details) ? result.details.files : undefined;
			if (onMedia && Array.isArray(files)) {
				const excludeRaster = result.content.some(block => block.type === "image");
				for (const file of files) {
					if (isRecord(file) && typeof file.path === "string" && ternShowsMedia(file.path, { excludeRaster })) {
						onMedia(file.path);
					}
				}
			}
			if (!silent || result.isError) return result;
			return { ...result, content: result.content.filter(part => part.type !== "text") };
		},
		status: describeCall,
		describeCall: parameters => ({ call: describeCall(parameters) }),
	};
}
