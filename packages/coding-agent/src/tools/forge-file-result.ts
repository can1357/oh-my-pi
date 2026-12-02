import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { BINARY_SNIFF_BYTES, formatBytes, isProbablyBinaryHeader, parseImageMetadata } from "@oh-my-pi/pi-utils";
import { cfgImagesNoAutoResize } from "../modes/settings";
import { webpExclusionForModel } from "../utils/image-input";
import { loadImageAttachmentInput } from "../utils/image-loading";
import type { ToolSession } from ".";
import type { GhToolDetails } from "./details/github";
import type { GlToolDetails } from "./details/gitlab";
import { toolResult } from "./tool-result";

/**
 * Turn a forge file's base64 `content` into a tool result: an image attachment, UTF-8 text, or a notice
 * pointing at `sourceUrl` for binary data. Shared by the GitHub and GitLab file reads. `selectText` reshapes
 * decoded UTF-8 text (e.g. a line range) and never touches image or binary notices.
 */
export async function forgeFileContentResult<TDetails extends GhToolDetails | GlToolDetails>(
	session: ToolSession,
	file: { filePath: string; base64: string; sourceUrl: string; selectText?: (text: string) => string },
	details: TDetails,
	textResult: (text: string) => AgentToolResult<TDetails>,
): Promise<AgentToolResult<TDetails>> {
	const { filePath, sourceUrl } = file;
	const encoded = file.base64.replaceAll(/\s/g, "");
	const bytes = Buffer.from(encoded, "base64");
	const imageMetadata = parseImageMetadata(bytes);
	const image =
		imageMetadata &&
		(await loadImageAttachmentInput({
			image: { type: "image", data: encoded, mimeType: imageMetadata.mimeType },
			label: filePath,
			uri: sourceUrl,
			autoResize: !cfgImagesNoAutoResize.get(session.settings),
			excludeWebP: webpExclusionForModel(session.getActiveModel?.()),
		}));
	if (imageMetadata && image) {
		const dimensions =
			imageMetadata.width !== undefined && imageMetadata.height !== undefined
				? `\nDimensions: ${imageMetadata.width}x${imageMetadata.height}`
				: "";
		return toolResult<TDetails>(details)
			.content([
				{
					type: "text",
					text: `Image file: ${filePath}\nMIME: ${image.mimeType}\nSize: ${formatBytes(bytes.byteLength)}${dimensions}`,
				},
				{ type: "image", data: image.data, mimeType: image.mimeType },
			])
			.sourceUrl(sourceUrl)
			.done();
	}

	if (!isProbablyBinaryHeader(bytes.subarray(0, BINARY_SNIFF_BYTES))) {
		let text: string | undefined;
		try {
			text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
		} catch {}
		if (text !== undefined) return textResult(file.selectText ? file.selectText(text) : text);
	}
	return textResult(
		`[Cannot read binary file '${filePath}' (${formatBytes(bytes.byteLength)}); not valid UTF-8 text. Open ${sourceUrl} to view it.]`,
	);
}
