/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * What a turn's `read` calls showed the agent, on a native host: the images as a grid of
 * thumbnails (`omp.reads.images`), each named at its foot, shown larger in its hover card
 * (`omp.reads.peek`) and in the lightbox on a click, stepping through the grid; other files (a
 * PDF, a model) as attachment chips that open them, else previews by path. An image file whose
 * result kept no pixels (a resumed session) shows from the file. A file read twice shows once.
 * The images a reply itself shows stay whole (`ImageNode`, the reply's `<img>` embeds).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { type JSXNode, nativeSupports, untrack } from "@oh-my-pi/pi-tui";
import type { TspPropNode } from "@oh-my-pi/pi-wire";
import { readImageHeaderDimensions } from "../../../utils/image-resize";
import { shortenPath } from "../../../utils/render-utils";
import type { ToolResultMedia } from "./assistant-message";
import { imageBlob, InlineMedia, openableImage } from "./image";

/** An image a read returned, keyed in the turn; `path` is the file read, if one stands behind it. */
interface Picture {
	readonly key: string;
	readonly path?: string;
	readonly image: ImageContent;
}

/** See the module docs. `media`: what each read call (by id) showed. */
export function ReadGallery(props: {
	readonly nodeKey: string;
	readonly media: () => ReadonlyMap<string, ToolResultMedia>;
}): JSXNode {
	return (
		<col key={props.nodeKey} role="omp.reads" gap="sm">
			{() => {
				const pictures: Picture[] = [];
				const files: { key: string; path: string }[] = [];
				const seen = new Set<string>();
				const showsFiles = nativeSupports("attachment") || nativeSupports("media");
				for (const [id, { images, mediaPath }] of props.media()) {
					if (mediaPath) {
						if (seen.has(mediaPath)) continue;
						seen.add(mediaPath);
					}
					const kept = images.filter(image => image.data && image.mimeType);
					const fromFile = kept.length === 0 && mediaPath ? fileImage(mediaPath) : undefined;
					const drawn = fromFile ? [fromFile] : kept;
					drawn.forEach((image, n) => pictures.push({ key: `${id}:${n}`, path: mediaPath, image }));
					if (drawn.length === 0 && mediaPath && showsFiles) files.push({ key: id, path: mediaPath });
				}
				return untrack(() => [
					pictures.length > 0 ? (
						<row key="images" role="omp.reads.images" wrap>
							{pictures.map(Thumbnail)}
						</row>
					) : undefined,
					files.length > 0 ? (
						<row key="files" role="omp.reads.files" gap="sm" wrap>
							{files.map(file => FileShown(file.key, file.path))}
						</row>
					) : undefined,
				]);
			}}
		</col>
	);
}

/** Image file extensions the gallery draws from the file, by their MIME type. */
const IMAGE_TYPES: Readonly<Record<string, string>> = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".webp": "image/webp",
};

/** Files past this many bytes keep their chip rather than load whole into a thumbnail. */
const FILE_IMAGE_LIMIT = 16 * 1024 * 1024;

/** Image file `file` as a picture; `undefined` for other files, missing or oversized ones. */
function fileImage(file: string): ImageContent | undefined {
	const mimeType = IMAGE_TYPES[path.extname(file).toLowerCase()];
	if (!mimeType) return undefined;
	try {
		if (fs.statSync(file).size > FILE_IMAGE_LIMIT) return undefined;
		return { type: "image", data: fs.readFileSync(file).toString("base64"), mimeType };
	} catch {
		return undefined;
	}
}

/** An image of the grid: its name on the picture, the whole of it in its hover card. */
function Thumbnail(picture: Picture): JSXNode {
	const size = readImageHeaderDimensions(Buffer.from(picture.image.data, "base64"));
	const blob = imageBlob(picture.image);
	const name = picture.path ? path.basename(picture.path) : "Image";
	const open = openableImage(picture.path);
	const peek: TspPropNode = {
		k: "col",
		p: { role: "omp.reads.peek" },
		c: [
			{ k: "image", p: { blob, w: size?.width, h: size?.height, alt: name } },
			{ k: "text", p: { text: picture.path ? shortenPath(picture.path) : name, truncate: "middle" } },
		],
	};
	return (
		<image
			key={picture.key}
			role="omp.reads.image"
			blob={blob}
			w={size?.width}
			h={size?.height}
			alt={name}
			href={open.href}
			actions={open.actions}
			hovercard={peek}
		>
			<text key="name" text={name} truncate="middle" />
		</image>
	);
}

/** A file read for its look rather than its pixels (a PDF, a model): a chip that opens it, else its preview. */
function FileShown(key: string, file: string): JSXNode {
	if (!nativeSupports("attachment")) return <InlineMedia nodeKey={key} path={file} />;
	return <attachment key={key} name={path.basename(file)} path={file} size={Bun.file(file).size || undefined} />;
}
