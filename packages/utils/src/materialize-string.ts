/**
 * Copy text into independent backing storage before a bounded substring outlives its source.
 *
 * Text that fits Latin-1 is copied through Latin-1 so it stays an 8-bit string;
 * a UTF-16 copy would store ASCII at two bytes per character. Anything else, lone
 * surrogates included, takes the lossless UTF-16 round trip that a UTF-8 round
 * trip would not be.
 */
export function materializeString(text: string): string {
	if (text.length === 0) return "";
	const narrow = Buffer.from(text, "latin1").toString("latin1");
	return narrow === text ? narrow : Buffer.from(text, "utf16le").toString("utf16le");
}
