/**
 * Local models that are selected but not on disk. Inference never downloads
 * one: the client reports the model here, and the user gets the command that
 * downloads it, once per process and model.
 *
 * Subagent and memory worker threads have their own copy of this module; they
 * pass their reports to the main thread, which owns the once-only state.
 */
import { isMainThread } from "node:worker_threads";
import { logger } from "@oh-my-pi/pi-utils";

/** `notice` source of missing-model hints; print mode writes these to stderr. */
export const LOCAL_MODEL_NOTICE_SOURCE = "Local models";

/** A selected local model whose files are not (completely) on disk. */
export interface MissingLocalModel {
	/** Identity for the once-only rule, unique across model kinds. */
	id: string;
	label: string;
	/** The command that downloads it. */
	command: string;
}

/** User-facing text naming the model and the command that downloads it. */
export function missingLocalModelMessage(model: MissingLocalModel): string {
	return `${model.label} is not downloaded. Run \`${model.command}\` to download it.`;
}

/** Thrown by a load that may not download when the model's files are not on disk. */
export class LocalModelMissingError extends Error {
	override readonly name = "LocalModelMissingError";

	constructor(model: MissingLocalModel) {
		super(missingLocalModelMessage(model));
	}
}

/** Thrown by an explicit download that ended while a file the model needs is still missing. */
export class IncompleteModelDownloadError extends Error {
	override readonly name = "IncompleteModelDownloadError";

	constructor(label: string) {
		super(`${label} was not downloaded completely: a required file is missing. Run the download again.`);
	}
}

type Listener = (message: string) => void;

const CHANNEL = "omp.missing-local-model";
const claimed = new Set<string>();
const listeners: Listener[] = [];
let channel: BroadcastChannel | undefined;

/** Take the one chance to tell the user about `model`; false when this process already did. */
export function claimMissingLocalModel(model: MissingLocalModel): boolean {
	if (claimed.has(model.id)) return false;
	claimed.add(model.id);
	logger.warn("Selected local model is not downloaded", { model: model.label, command: model.command });
	return true;
}

/**
 * Tell the user, once per process, that `model` is selected but not
 * downloaded. A host without a listener only gets the log line.
 */
export function reportMissingLocalModel(model: MissingLocalModel): void {
	if (!isMainThread) {
		const sender = new BroadcastChannel(CHANNEL);
		sender.postMessage(model);
		sender.close();
		return;
	}
	const listener = listeners.at(-1);
	if (listener) {
		if (claimMissingLocalModel(model)) listener(missingLocalModelMessage(model));
	} else if (!claimed.has(model.id)) {
		// Not claimed: a mode that starts listening later still tells the user.
		logger.debug("Selected local model is not downloaded", { model: model.label, command: model.command });
	}
}

/**
 * Show missing-model hints through `listener`; with several listeners the
 * newest one shows a hint. Returns the unsubscribe function.
 */
export function onMissingLocalModel(listener: Listener): () => void {
	listeners.push(listener);
	if (!channel) {
		channel = new BroadcastChannel(CHANNEL);
		channel.onmessage = event => reportMissingLocalModel(event.data);
		// Listening for hints must not keep the process alive.
		channel.unref();
	}
	return () => {
		const index = listeners.indexOf(listener);
		if (index >= 0) listeners.splice(index, 1);
		if (listeners.length > 0) return;
		channel?.close();
		channel = undefined;
	};
}

/** Show missing-model hints on stderr: the default for CLI commands, where stdout is the result. */
export function printMissingLocalModels(): () => void {
	return onMissingLocalModel(message => void process.stderr.write(`${message}\n`));
}

/**
 * Collect missing-model hints while a terminal app owns the screen. The returned
 * function stops collecting and passes them on to the listener below.
 */
export function holdMissingLocalModels(): () => void {
	const held: string[] = [];
	const stop = onMissingLocalModel(message => held.push(message));
	return () => {
		stop();
		for (const message of held) listeners.at(-1)?.(message);
	};
}

/** Forget which models the user was told about. */
export function resetMissingLocalModelsForTests(): void {
	claimed.clear();
}
