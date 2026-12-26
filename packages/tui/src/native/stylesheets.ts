/**
 * Program stylesheets for native surfaces (TSP `s`, feature `styles`): CSS a
 * component installs once by name, for the `el` nodes it describes. Every
 * native surface sends the registered sheets it has not sent yet before its
 * next frame, so a sheet reaches surfaces opened later and terminals whose
 * `styles` feature arrives after the first frame.
 */

const sheets = new Map<string, string>();

/** Register (or replace) stylesheet `name` (1–64 of `A–Z a–z 0–9 _ -`) for every native surface. */
export function installNativeStylesheet(name: string, css: string): void {
	sheets.set(name, css);
}

/** The registered stylesheets, by name. */
export function nativeStylesheets(): ReadonlyMap<string, string> {
	return sheets;
}
