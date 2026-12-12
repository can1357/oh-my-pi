const words = (list: string): string[] => list.split(" ");

/** 3D models Tern also opens gzip-compressed (`<ext>.gz`). */
const TERN_MODEL_GZ_EXTENSIONS = new Set(words("obj ply wrl vrml x3dv stl gltf glb fbx usd usda usdc 3ds"));

const TERN_VIDEO_EXTENSIONS = new Set(words("mp4 m4v mov webm"));
const TERN_AUDIO_EXTENSIONS = new Set(words("mp3 m4a wav aac flac ogg oga opus"));

/**
 * File extensions Tern's media viewer shows, mirrored from Tern's `crates/editor/src/kind.rs`
 * (IMAGE, SVG, MODEL, MODEL_GZ, PLATFORM). A read of such a disk file names it to a native
 * TSP host as a `media` node by path (`ReadToolDetails.mediaPath`); what the model receives is
 * unaffected. Sidecars (`.mtl`, textures) are absent: the model viewer loads them itself,
 * relative to the model's path.
 */
const TERN_MEDIA_EXTENSIONS = new Set([
	...words("png apng jpg jpeg jpe jfif gif webp"), // raster images
	"svg",
	...TERN_MODEL_GZ_EXTENSIONS,
	...words("wrz x3dvz usdz"), // 3D models
	"pdf",
	...TERN_VIDEO_EXTENSIONS,
	...TERN_AUDIO_EXTENSIONS,
]);

export type TernMediaKind = "video" | "audio" | "other";

/** A file name's extension as Rust's `Path::extension` reads it: after the last dot, none for `.hidden`. */
function extensionOf(name: string): string | undefined {
	const dot = name.lastIndexOf(".");
	return dot > 0 ? name.slice(dot + 1) : undefined;
}

/** Classify whether `filePath` is a video, audio, or other file for Tern preview sizing. */
export function ternMediaKind(filePath: string): TernMediaKind {
	const name = filePath.slice(Math.max(filePath.lastIndexOf("/"), filePath.lastIndexOf("\\")) + 1).toLowerCase();
	const ext = extensionOf(name);
	if (!ext) return "other";
	if (TERN_VIDEO_EXTENSIONS.has(ext)) return "video";
	if (TERN_AUDIO_EXTENSIONS.has(ext)) return "audio";
	return "other";
}

/** Whether Tern's media viewer shows the file at `filePath`, judged by its extension as Tern does. */
export function ternShowsMedia(filePath: string): boolean {
	const name = filePath.slice(Math.max(filePath.lastIndexOf("/"), filePath.lastIndexOf("\\")) + 1).toLowerCase();
	const ext = extensionOf(name);
	if (ext !== "gz") return ext !== undefined && TERN_MEDIA_EXTENSIONS.has(ext);
	const inner = extensionOf(name.slice(0, name.lastIndexOf(".")));
	return inner !== undefined && TERN_MODEL_GZ_EXTENSIONS.has(inner);
}
