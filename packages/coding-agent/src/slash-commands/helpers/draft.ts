import type { ImageContent } from "@oh-my-pi/pi-ai";
import type { RichText } from "@oh-my-pi/pi-wire";
import { shiftImageAtoms } from "../../atoms";
import type { ModeCommandResult } from "../../modes/types";
import type { Composer } from "../../ui/composer/composer";
import type { ParsedSlashCommand, TuiSlashCommandRuntime } from "../types";

/** Clear only text still owned by this submission, never a newer detached draft. */
export function clearSubmittedText(runtime: TuiSlashCommandRuntime): void {
	if (!runtime.inline && !runtime.draftDetached) runtime.ctx.composer.clearDraft({ recall: false });
}

/**
 * Return a submission that already left the editor without replacing a draft
 * typed while it awaited dispatch. Its image slots append after the newer
 * draft's, while its content goes first.
 */
export function restoreDetachedDraft(
	composer: Composer,
	rich: RichText,
	images: readonly ImageContent[] = [],
	imageLinks?: readonly (string | undefined)[],
): void {
	const current = composer.richText();
	const restored = shiftImageAtoms(rich, composer.pendingImages.length, images.length);
	const combined: RichText = [restored, restored.length && current.length ? "\n\n" : "", current];
	composer.setRichText(
		combined,
		[...composer.pendingImages, ...images],
		[...composer.pendingImageLinks, ...images.map((_, i) => imageLinks?.[i])],
	);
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
	run: () => Promise<ModeCommandResult>,
	options?: { restoreText?: boolean },
): Promise<boolean> {
	const { composer } = runtime.ctx;
	// Detached submissions may have the same text as a newer draft.
	if (!runtime.draftDetached) composer.clearDraft();
	try {
		const submitted = await run();
		const hasAttachments = (runtime.input?.images?.length ?? 0) > 0 || (runtime.input?.imageLinks?.length ?? 0) > 0;
		if (submitted !== true && runtime.draftDetached && hasAttachments) {
			restoreDetachedDraft(
				composer,
				runtime.input?.richText ?? command.text,
				runtime.input?.images,
				runtime.input?.imageLinks,
			);
			return false;
		}
		if (submitted !== false) return submitted === true;
		if (runtime.draftDetached || options?.restoreText) {
			if (!(hasAttachments || options?.restoreText || runtime.input?.onAccepted)) return false;
			// Newer typing may already sit in the editor: merge the submission
			// back beside it so each draft's image markers keep their images.
			restoreDetachedDraft(
				composer,
				runtime.input?.richText ?? command.text,
				runtime.input?.images,
				runtime.input?.imageLinks,
			);
			return false;
		}
		if (runtime.input?.onAccepted && !composer.text() && composer.pendingImages.length === 0) {
			composer.setRichText(
				runtime.input?.richText ?? command.text,
				runtime.input?.images ?? [],
				runtime.input?.imageLinks,
			);
			return false;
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
		return false;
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
		return false;
	}
}
