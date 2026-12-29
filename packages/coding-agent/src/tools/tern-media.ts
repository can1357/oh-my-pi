const words = (list: string): string[] => list.split(" ");

/** 3D models Tern also opens gzip-compressed (`<ext>.gz`). */
const TERN_MODEL_GZ_EXTENSIONS = new Set(words("obj ply wrl vrml x3dv stl gltf glb fbx usd usda usdc 3ds"));

/**
 * File extensions Tern's media viewer shows, mirrored from Tern's `lib/editor/src/kind.rs`
 * (IMAGE, SVG, MODEL, MODEL_GZ, PLATFORM). A read of such a disk file names it to a native
 * TSP host as a `media` node by path (`ReadToolDetails.mediaPath`); what the model receives is
 * unaffected. Sidecars (`.mtl`, textures) are absent: the model viewer loads them itself,
 * relative to the model's path.
 */
const TERN_RASTER_EXTENSIONS = new Set(words("png apng jpg jpeg jpe jfif gif webp"));
const TERN_MEDIA_EXTENSIONS = new Set([
	"svg",
	...TERN_MODEL_GZ_EXTENSIONS,
	...words("wrz x3dvz usdz"), // 3D models
	...words("pdf mp4 m4v mov webm mp3 m4a wav aac flac ogg oga opus"), // platform reader/player
]);

/** A file name's extension as Rust's `Path::extension` reads it: after the last dot, none for `.hidden`. */
function extensionOf(name: string): string | undefined {
	const dot = name.lastIndexOf(".");
	return dot > 0 ? name.slice(dot + 1) : undefined;
}

/** Whether Tern's media viewer shows the file at `filePath`, judged by its extension as Tern does. */
export function ternShowsMedia(filePath: string, options?: { excludeRaster?: boolean }): boolean {
	const name = filePath.slice(Math.max(filePath.lastIndexOf("/"), filePath.lastIndexOf("\\")) + 1).toLowerCase();
	const ext = extensionOf(name);
	if (ext === undefined) return false;
	if (ext !== "gz")
		return TERN_MEDIA_EXTENSIONS.has(ext) || (!options?.excludeRaster && TERN_RASTER_EXTENSIONS.has(ext));
	const inner = extensionOf(name.slice(0, name.lastIndexOf(".")));
	return inner !== undefined && TERN_MODEL_GZ_EXTENSIONS.has(inner);
}
