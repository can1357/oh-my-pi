import type { AudioContent, ImageContent } from "@oh-my-pi/pi-ai";
import type { TypedRequest } from "../session/typed-request";
import type { Args } from "./args";

export interface InitialMessageInput {
	parsed: Args;
	fileText?: string;
	fileImages?: ImageContent[];
	fileAudios?: AudioContent[];
	stdinContent?: string;
}

export interface InitialMessageResult {
	initialMessage?: string;
	initialImages?: ImageContent[];
	initialAudios?: AudioContent[];
	/** Offset where the first positional message begins; preceding text is attachment or stdin data. */
	commandStart?: number;
	/**
	 * What of `initialMessage` the user typed (`PromptOptions.typedRequest`): the positional text, or stdin when it is
	 * the whole prompt (`echo "..." | omp -p`). `@file` text, and stdin beside anything else, is attached.
	 */
	typedRequest?: TypedRequest;
}

/** Combine startup prompt sources while retaining where positional text begins. */
export function buildInitialMessage({
	parsed,
	fileText,
	fileImages,
	fileAudios,
	stdinContent,
}: InitialMessageInput): InitialMessageResult {
	const hasMedia = (fileImages?.length ?? 0) > 0 || (fileAudios?.length ?? 0) > 0;
	const hasInitialContext = stdinContent !== undefined || fileText !== undefined || hasMedia;
	if (!hasInitialContext) {
		return {
			initialImages: undefined,
			initialAudios: undefined,
		};
	}

	let body = "";
	if (fileText !== undefined) {
		body += fileText;
	}

	const commandText = parsed.messages.shift();
	if (commandText !== undefined) {
		body += commandText;
	}

	const initialMessage =
		stdinContent !== undefined
			? body.length > 0
				? `${stdinContent}\n${body}`
				: stdinContent
			: body.length > 0
				? body
				: hasMedia
					? ""
					: undefined;

	const typed = commandText ?? (fileText ? undefined : stdinContent) ?? "";
	return {
		initialMessage,
		typedRequest: typed === initialMessage ? true : typed,
		commandStart: (initialMessage?.length ?? 0) - (commandText?.length ?? 0),
		initialImages: fileImages && fileImages.length > 0 ? fileImages : undefined,
		initialAudios: fileAudios && fileAudios.length > 0 ? fileAudios : undefined,
	};
}
