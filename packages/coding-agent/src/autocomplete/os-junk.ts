/**
 * OS-generated metadata (Finder, Spotlight, Explorer, trash folders), lowercased:
 * never a path a user means to mention. Mirrors `OS_JUNK_NAMES` in
 * `crates/natives/src/fd.rs`, which keeps the same entries out of `fuzzyFind`.
 */
const OS_JUNK_NAMES: Record<string, true> = {
	".ds_store": true,
	".appledouble": true,
	".lsoverride": true,
	".localized": true,
	".spotlight-v100": true,
	".trashes": true,
	".fseventsd": true,
	".temporaryitems": true,
	".documentrevisions-v100": true,
	"icon\r": true,
	"thumbs.db": true,
	"ehthumbs.db": true,
	"desktop.ini": true,
	"$recycle.bin": true,
};

/**
 * Whether a file name is OS metadata that file autocomplete leaves out: a listed
 * name (case-insensitive) or a macOS `._*` AppleDouble sidecar.
 */
export function isOsJunkName(name: string): boolean {
	// `=== true` keeps inherited keys such as `constructor` from matching.
	return name.startsWith("._") || OS_JUNK_NAMES[name.toLowerCase()] === true;
}
