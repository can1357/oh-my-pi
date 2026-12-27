import type { AudioContent, ImageContent } from "@oh-my-pi/pi-ai";
import type { RichText, RichTextPart } from "@oh-my-pi/pi-wire";
import { shiftAudioAtoms, shiftImageAtoms } from "../../atoms";
import type { BtwSpanMessage } from "../../modes/controllers/btw-controller";
import type { InteractiveModeContext } from "../../modes/types";
import type { Composer } from "../../ui/composer/composer";
import type { ParsedSlashCommand, TuiSlashCommandRuntime } from "../types";

/** Clear only text still owned by this submission, never a newer detached draft or asides a stop returned since. */
export function clearSubmittedText(runtime: TuiSlashCommandRuntime): void {
	const { composer } = runtime.ctx;
	if (!runtime.inline && !runtime.draftDetached && !composer.holdsReturned) composer.clearDraft({ recall: false });
}

/** A piece of a composer draft, with the images and recordings its text refers to. */
export interface ComposerDraft {
	readonly richText: RichText;
	readonly images?: readonly ImageContent[];
	readonly links?: readonly (string | undefined)[];
	readonly audios?: readonly AudioContent[];
	readonly audioLinks?: readonly (string | undefined)[];
}

/** Everything a composer held at one time, and how it read. */
export interface HeldDraft extends Required<ComposerDraft> {
	readonly richText: readonly RichTextPart[];
	readonly text: string;
}

/** A returned message in a composer's text: where it starts and where what follows it does, counted from the end. */
export interface ReturnedPlace {
	readonly message: BtwSpanMessage;
	readonly start: number;
	readonly end: number;
}

/** What a composer held once asides went back to it. */
export interface ReturnedDraft extends HeldDraft {
	/** The asides in it, the last one first. */
	readonly places: readonly ReturnedPlace[];
	/** The length of the text behind those that went back together. */
	readonly behind: number;
}

/** What `composer` holds now. */
export function composerDraft(composer: Composer): HeldDraft {
	return {
		text: composer.text(),
		richText: composer.richText(),
		images: composer.pendingImages.slice(),
		links: composer.pendingImageLinks.slice(),
		audios: composer.pendingAudios.slice(),
		audioLinks: composer.pendingAudioLinks.slice(),
	};
}

/**
 * Whether `composer` still holds `draft`: nobody edited, sent or replaced it, and no attachment landed since. An
 * edited paste or a loaded recording keeps its chip's label, so the content counts. A link looked up for an image
 * since is no change; any other link is part of its chip.
 */
export function holdsDraft(composer: Composer, draft: HeldDraft): boolean {
	const same = <T>(held: readonly T[], now: readonly T[]) =>
		held.length === now.length && held.every((item, i) => item === now[i]);
	return (
		same(draft.images, composer.pendingImages) &&
		same(draft.audios, composer.pendingAudios) &&
		Bun.deepEquals(draft.richText, composer.richText())
	);
}

/**
 * Return a submission that already left the editor without replacing a draft
 * typed while it awaited dispatch. Its image and audio slots append after the
 * newer draft's, while its content goes first.
 */
export function restoreDetachedDraft(
	composer: Composer,
	rich: RichText,
	images: readonly ImageContent[] = [],
	imageLinks?: readonly (string | undefined)[],
	audios: readonly AudioContent[] = [],
	audioLinks?: readonly (string | undefined)[],
): void {
	const current = composer.richText();
	const restored = shiftAudioAtoms(
		shiftImageAtoms(rich, composer.pendingImages.length, images.length),
		composer.pendingAudios.length,
	);
	const combined: RichText = [restored, restored.length && current.length ? "\n\n" : "", current];
	composer.setRichText(
		combined,
		[...composer.pendingImages, ...images],
		[...composer.pendingImageLinks, ...images.map((_, i) => imageLinks?.[i])],
		[...composer.pendingAudios, ...audios],
		[...composer.pendingAudioLinks, ...audios.map((_, i) => audioLinks?.[i])],
	);
}

/**
 * Remembers the draft now, for a view that hides the composer; the result puts `text` in its place. Asides a stop
 * returned in the meantime stay in front, also those that went between asides already back and the rest of the draft.
 */
export function draftReplacer(ctx: Pick<InteractiveModeContext, "composer" | "returnedDraft">): (text: string) => void {
	const { composer } = ctx;
	const before = composer.text();
	const returned = ctx.returnedDraft;
	const held = returned && holdsDraft(composer, returned) ? returned : undefined;
	/** Where the old draft is in `now`, counted from the end, last part first; the first part is what ends it. */
	const oldParts = (now: string): readonly Pick<ReturnedPlace, "start" | "end">[] => {
		const latest = ctx.returnedDraft;
		if (held && latest && now.endsWith(latest.text)) {
			const back = new Set(held.places.filter(({ end }) => end >= held.behind).map(({ message }) => message));
			const places = latest.places.filter(({ message }) => back.has(message));
			if (places.length === back.size) return [{ start: held.behind, end: 0 }, ...places];
		}
		return [{ start: now.endsWith(before) ? before.length : 0, end: 0 }];
	};
	return text => {
		const now = composer.text();
		if (now === before || !composer.holdsReturned) {
			composer.setText(text);
			return;
		}
		const parts = oldParts(now);
		const rich: (readonly RichTextPart[])[] = [];
		let from = 0;
		for (const { start, end } of parts.toReversed()) {
			rich.push(composer.sliceRichText(from, now.length - start));
			from = now.length - end;
		}
		// Every message has its separator behind it, except one that ends the text.
		const separate = text && parts[0]!.start === 0 && rich.at(-1)!.length > 0;
		composer.setRichText([...rich, separate ? "\n\n" : "", text]);
	};
}

/** A text-only command gives a draft with images back instead of running without them; returns whether it refused. */
export function refuseImages(command: ParsedSlashCommand, runtime: TuiSlashCommandRuntime): boolean {
	const images = runtime.input?.images;
	if (!images?.length) return false;
	restoreDetachedDraft(
		runtime.ctx.composer,
		runtime.input?.richText ?? command.text,
		images,
		runtime.input?.imageLinks,
	);
	runtime.ctx.showWarning(`/${command.name} takes text only; remove the images to run it`);
	return true;
}

/**
 * Run a command that takes its whole draft, images included. An unsent draft gets
 * its attachments back, and with `restoreText` its text too; a `run` that throws on
 * a detached draft is left to the caller, which already took the draft out.
 */
export async function runWithDetachedDraft(
	command: ParsedSlashCommand,
	runtime: TuiSlashCommandRuntime,
	run: () => Promise<boolean>,
	options?: { restoreText?: boolean },
): Promise<void> {
	const { composer } = runtime.ctx;
	if (!runtime.draftDetached) composer.clearDraft();
	try {
		const submitted = await run();
		const hasAttachments = (runtime.input?.images?.length ?? 0) > 0 || (runtime.input?.imageLinks?.length ?? 0) > 0;
		if (submitted || !(hasAttachments || options?.restoreText)) return;
		if (runtime.draftDetached || options?.restoreText) {
			restoreDetachedDraft(
				composer,
				runtime.input?.richText ?? command.text,
				runtime.input?.images,
				runtime.input?.imageLinks,
			);
			return;
		}
		const images = runtime.input?.images;
		if (images?.length) {
			restoreDetachedDraft(
				composer,
				images.flatMap((_, i): RichText[] => [{ type: "image", n: i + 1 }, " "]),
				images,
				runtime.input?.imageLinks,
			);
		}
	} catch (error) {
		if (runtime.draftDetached) {
			// The caller already took this draft out of the editor before
			// dispatch (Ctrl+Enter's `handleFollowUp`, or `onSubmit` for these
			// commands); it owns restoring the submission and reporting the
			// error so a submission that failed after newer text was typed
			// merges with it once, instead of being silently dropped here.
			throw error;
		}
		if (!composer.text() && composer.pendingImages.length === 0) {
			composer.setRichText(
				runtime.input?.richText ?? command.text,
				runtime.input?.images ?? [],
				runtime.input?.imageLinks,
			);
		}
		runtime.ctx.showError(error instanceof Error ? error.message : String(error));
	}
}
