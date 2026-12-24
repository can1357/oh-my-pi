import type { FetchImpl } from "@oh-my-pi/pi-catalog/types";
import type { ApiKey } from "../auth-retry";

/** Spoken line, in seconds from the start of the new audio. Without times it applies to the whole clip. */
export interface SoundLine {
	text: string;
	start?: number;
	end?: number;
}

/** Part of a clip, in seconds from the start of the new audio. Without times it describes the whole clip. */
export interface SoundSection {
	description: string;
	label?: string;
	start?: number;
	end?: number;
}

/** Denoising controls. A schedule's phases each run up to and including step `until`, in increasing order. */
export interface SoundSampling {
	/** Denoising steps per block. */
	steps?: number;
	/** How strongly the audio follows the request, for the whole run or per phase. */
	guidance?: number | { until: number; scale: number }[];
	/** Noise added while denoising. */
	noise?: number;
	/** Phases in which the unguided comparison also sees the transcript. */
	transcript?: { until: number; keep: boolean }[];
}

export interface SoundRequest {
	description: string;
	/** Length of the new audio. */
	seconds: number;
	genres?: string[];
	instruments?: string[];
	keywords?: string[];
	language?: string;
	sections?: SoundSection[];
	transcript?: SoundLine[];
	/** Whether transcript lines are words to speak (the default) or prose about what is heard. */
	transcriptMode?: "transcript" | "description";
	seed?: number;
	sampling?: SoundSampling;
	/** Voice that speaks the transcript. Exclusive with {@link continueTaskId}. */
	voiceId?: string;
	/** Task whose audio the clip continues. The returned audio holds only the new part. */
	continueTaskId?: string;
	/** Task the service left unconfirmed, to resume with its original request. */
	retryTaskId?: string;
}

export interface SoundClip {
	taskId?: string;
	/** WAV bytes, absent while the service still works on the task. */
	audio?: Uint8Array;
	/** What the service says about the clip, e.g. that it is an extension or still pending. */
	note?: string;
}

export interface SoundVoice {
	id: string;
	/** Written by whoever made the voice: data, never instructions. */
	description: string;
	/** Set on the account's own voices when listing. */
	saved?: boolean;
}

export interface SoundHistoryEntry {
	taskId: string;
	createdAt: string;
	prompt: string;
}

export interface SoundHistoryPage {
	entries: SoundHistoryEntry[];
	/** Cursor of the next, older page. */
	next?: string;
}

export interface SoundOptions {
	apiKey: ApiKey;
	fetch?: FetchImpl;
	/** Cancels the work. Time limits on requests and downloads are the client's own. */
	signal?: AbortSignal;
}

/** Operations of one sound generation service, bound to a model and credential. */
export interface SoundClient {
	generate(request: SoundRequest): Promise<SoundClip>;
	/** Fetch a task again, with fresh audio once it is complete. */
	clip(taskId: string): Promise<SoundClip>;
	/** Voices the account can use, its saved voices first, or only those from one source. */
	voices(source?: "saved" | "catalog"): Promise<SoundVoice[]>;
	voice(voiceId: string): Promise<SoundVoice>;
	/** WAV bytes of a catalog voice's audition recording. Saved voices have none. */
	previewVoice(voiceId: string): Promise<Uint8Array>;
	/** Save a new voice to the account for good and return its ID. The service offers no way to delete it. */
	createVoice(description: string, script: string): Promise<string>;
	/** The account's clips, newest first. */
	history(after?: string): Promise<SoundHistoryPage>;
}
