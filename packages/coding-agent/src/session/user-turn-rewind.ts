import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { isFsError, isRecord, logger } from "@oh-my-pi/pi-utils";
import { type LocalProtocolOptions, resolveLocalUrlToPath } from "../internal-urls/local-protocol";
import { imageAttachmentSource, tagImageAttachmentSource } from "../utils/image-source";
import { restoreModelMentionDraft } from "./model-mentions";
import { IMAGE_ATTACHMENT_TYPE, isUserCompanionNotice, VIDEO_ATTACHMENT_TYPE } from "./queued-messages";
import type { SessionManager } from "./session-manager";
import {
	imageContent,
	isUserRequestEntry,
	type TranscriptEntryLike,
	transcriptEntryMessage,
	userTurnDraft,
} from "./transcript/transcript-entry";

/** The branch ends before the request's first prelude. Source paths travel back to the editor
 * on the images they describe, not as messages in the conversation preceding the draft. */
export function userTurnForRewind(session: SessionManager, entry: TranscriptEntryLike) {
	const request = transcriptEntryMessage(entry);
	const images: ImageContent[] =
		request?.role === "user" || request?.role === "custom" ? imageContent(request.content) : [];
	let parentId = entry.parentId;
	let cursor = parentId;
	while (cursor !== null) {
		const row = session.getEntry(cursor);
		if (!row) break;
		cursor = row.parentId;
		// Non-message bookkeeping may land between a prelude and its user. Never cross a
		// conversation boundary, an earlier request, or a known trailer of the previous turn.
		if (
			row.type === "message" ||
			row.type === "reset_boundary" ||
			row.type === "compaction" ||
			row.type === "branch_summary"
		)
			break;
		if (row.type !== "custom_message" || row.excludeFromContext) continue;
		if (row.display || row.promptPrelude === false || (row.attribution === "user" && isUserRequestEntry(row))) break;
		// Queued requests and older transcripts have typed companions. Other hidden rows
		// (e.g. catalog notices between an attachment and its user) do not move the cut alone.
		if (!row.promptPrelude && !isUserCompanionNotice(row)) continue;
		parentId = row.parentId;
		if (row.customType !== IMAGE_ATTACHMENT_TYPE && row.customType !== VIDEO_ATTACHMENT_TYPE) continue;
		// An older, already-rewound journal can have two notices for image #1. Never attach
		// a stale path to a replacement whose image had no source of its own.
		if (Date.parse(row.timestamp) !== request?.timestamp) continue;
		const details = row.details;
		if (!isRecord(details) || typeof details.index !== "number" || typeof details.path !== "string") continue;
		const index = details.index - 1;
		const image = images[index];
		if (image && !imageAttachmentSource(image)) {
			const kind = row.customType === VIDEO_ATTACHMENT_TYPE ? "video" : "image";
			images[index] = tagImageAttachmentSource(image, details.path, kind);
		}
	}
	return { parentId, text: restoreModelMentionDraft(session, entry, userTurnDraft(entry) ?? ""), images };
}

/** A retry can keep a clipboard original even when it branches before the very first entry,
 * or when local:// lives outside the journal directory (--no-session or a long Windows path).
 * Transfer only the files belonging to the restored draft. */
export async function carryDraftImageFiles(
	images: ImageContent[],
	previous: LocalProtocolOptions,
	current: SessionManager,
): Promise<void> {
	const next = { getSessionId: () => current.getSessionId(), getArtifactsDir: () => current.getArtifactsDir() };
	let ready = false;
	for (const [index, image] of images.entries()) {
		const url = imageAttachmentSource(image)?.path;
		if (!url?.startsWith("local://")) continue;
		const from = resolveLocalUrlToPath(url, previous);
		const to = resolveLocalUrlToPath(url, next);
		if (from === to) continue;
		if (!ready) {
			// A non-root fork may already be copying this file with its retained artifacts.
			await current.flush();
			ready = true;
		}
		try {
			await fs.mkdir(path.dirname(to), { recursive: true });
			await fs.copyFile(from, to, fs.constants.COPYFILE_EXCL);
		} catch (error) {
			if (!isFsError(error)) throw error;
			if (error.code === "EEXIST") continue;
			// The branch already switched. A missing or unreadable original must not cost the user the draft.
			if (error.code !== "ENOENT")
				logger.warn("Could not carry the rewound attachment's source file", { url, code: error.code });
			images[index] = { type: "image", data: image.data, mimeType: image.mimeType };
		}
	}
}
