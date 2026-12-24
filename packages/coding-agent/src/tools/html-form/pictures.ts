import * as path from "node:path";
import type { HtmlForm } from "./parse";

/** The local file an `<img src>` opens from the working directory `cwd`; undefined for an http(s) or `data:` URL. */
export function pictureFile(src: string, cwd: string): string | undefined {
	if (/^https?:/i.test(src) || src.startsWith("data:")) return undefined;
	return src.startsWith("file:") ? new URL(src).pathname : path.resolve(cwd, src);
}

/** The local files the pictures of `form` and of its cards open; a `file:` URL that is none opens nothing. */
export function pictureFiles({ sections, cards }: HtmlForm, cwd: string): string[] {
	const files: string[] = [];
	for (const { blocks } of [...sections, ...cards]) {
		for (const block of blocks) {
			if (block.kind !== "image" || (block.src.startsWith("file:") && !URL.canParse(block.src))) continue;
			const file = pictureFile(block.src, cwd);
			if (file !== undefined) files.push(file);
		}
	}
	return files;
}
