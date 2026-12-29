/** A field value the page rewrote without changing what was asked for; see {@link isFormattedValue}. */
export interface FormattedField {
	requested: string;
	/** The value as the page shows it. */
	shown: string;
}

/** A currency as locales write it: a symbol (`€`, `CA$`, `$US`), an ISO code, or a local abbreviation. */
const CURRENCY = `\\p{Lu}{0,3}\\p{Sc}(?:\\s?\\p{Lu}{2,3})?|${Intl.supportedValuesOf("currency").join("|")}|kr\\.?|zł|Kč|Ft|Fr\\.?|lei|Rp|RM|R`;

/**
 * A whole amount: sign, currency, integer (plain, or grouped in one locale's way), decimals, unit. One comma before
 * three digits groups them (`1,234`); one point before three digits is a decimal point (`1.234`), so an integer that
 * comes back as `1.234` is not read as grouped. One or two digits after a group are decimals even behind the mark that
 * groups (`1.234.56`).
 */
const AMOUNT = new RegExp(
	`^\\s*(?<sign>[-−]?)\\s?(?<currency>(?:${CURRENCY})?)\\s?(?<inner>[-−]?)(?:` +
		"(?<grouped>[1-9]\\d{0,2}(?:(?:,\\d{3})+(?!,)|(?:\\.\\d{3})+(?=,)|(?<mark>[.,])\\d{3}(?:\\k<mark>\\d{3})*(?=\\k<mark>\\d{1,2}(?!\\d))|(?:\\.\\d{3}){2,}(?!\\.)|(?:['’\\s]\\d{3})+)" +
		"|[1-9]\\d?(?:,\\d{2})+,\\d{3}(?!,))" +
		`|(?<plain>\\d*))(?:[.,](?<decimals>\\d+))?\\s?(?<unit>(?:${CURRENCY}|%)?)\\s*$`,
	"u",
);

interface Amount {
	sign: string;
	unit: string;
	grouped: boolean;
	integer: string;
	decimals: string;
}

function readAmount(text: string): Amount | undefined {
	const parts = AMOUNT.exec(text)?.groups;
	if (!parts) return undefined;
	const integer = (parts.grouped ?? parts.plain ?? "").replace(/\D/g, "");
	const decimals = parts.decimals ?? "";
	if (!integer && !decimals) return undefined;
	return {
		sign: (parts.sign + parts.inner).replace("−", "-"),
		unit: parts.currency + parts.unit,
		grouped: parts.grouped !== undefined,
		integer,
		decimals,
	};
}

/**
 * The same number: the page may add a currency or `%`, grouping, a zero before a bare decimal, or zeros after the
 * decimals. Zeros that make three decimals are refused where they could be a thousand: `459.000` is 459,000 to a page
 * that groups with points.
 */
function isSameAmount(wanted: Amount, actual: Amount): boolean {
	if (actual.decimals.length === 3 && wanted.decimals.length < 3 && /^[1-9]\d{0,2}$/.test(actual.integer))
		return false;
	return (
		actual.sign === wanted.sign &&
		(!wanted.unit || actual.unit === wanted.unit) &&
		(!wanted.grouped || actual.grouped) &&
		(actual.integer === wanted.integer || (!wanted.integer && actual.integer === "0")) &&
		actual.decimals.startsWith(wanted.decimals) &&
		/^0*$/.test(actual.decimals.slice(wanted.decimals.length))
	);
}

/**
 * Marks that only separate characters: blanks, brackets around a leading area code, `-`, `/` or `:` between two
 * characters, and two or more points in one run of digits (`25.12.2026`). A minus before a number, brackets around a
 * whole one (`(50)`, a negative amount) and a single point, which marks decimals, are not among them.
 */
const SEPARATOR = new RegExp(
	[
		"\\s",
		"\\((?=\\d{1,5}\\)[\\s-]{0,3}[\\p{L}\\p{N}])",
		"(?<=\\(\\d{1,5})\\)(?=[\\s-]{0,3}[\\p{L}\\p{N}])",
		"(?<=[\\p{L}\\p{N})])[-/:](?=[\\p{L}\\p{N}])",
		"(?<=[\\p{L}\\p{N})]\\s)[-/:](?=\\s[\\p{L}\\p{N}])",
		"(?<=\\d)\\.(?=\\d+\\.\\d)",
		"(?<=\\d\\.\\d+)\\.(?=\\d)",
	].join("|"),
	"gu",
);

/** Split `text` into its characters and the separators before each index of them. */
function splitSeparators(text: string): { characters: string; separators: Map<number, string> } {
	const separators = new Map<number, string>();
	let characters = "";
	let end = 0;
	for (const { 0: mark, index } of text.matchAll(SEPARATOR)) {
		characters += text.slice(end, index);
		end = index + mark.length;
		// The bracket that closes an area code is the separator; the one that opens it stands before nothing.
		if (mark !== "(") separators.set(characters.length, (separators.get(characters.length) ?? "") + mark);
	}
	return { characters: characters + text.slice(end), separators };
}

/**
 * The same characters in the same order: the page may change their case and add separators, or restyle one between
 * digits. Digits asked for with separators between them keep their groups: `12/2026` cut to `12/20/26` is another date.
 */
function isSameText(requested: string, shown: string): boolean {
	const wanted = splitSeparators(requested);
	const actual = splitSeparators(shown);
	if (!wanted.characters || actual.characters.toLowerCase() !== wanted.characters.toLowerCase()) return false;
	const betweenDigits = (index: number) => /^\d\d$/.test(wanted.characters.slice(Math.max(0, index - 1), index + 1));
	let grouped = false;
	for (const [index, separator] of wanted.separators) {
		const now = actual.separators.get(index);
		if (now === undefined) return false;
		if (betweenDigits(index)) grouped = true;
		else if (now !== separator) return false;
	}
	if (!grouped) return true;
	for (const index of actual.separators.keys()) {
		if (!wanted.separators.has(index) && betweenDigits(index)) return false;
	}
	return true;
}

/** Longest text read as a formatted value: no card, phone, date or amount comes near it, and the patterns backtrack. */
const MAX_FORMATTED_CHARS = 200;

/**
 * Whether a field shows `requested` with nothing but formatting the page added, as card, phone, date and amount fields
 * do. A digit, sign or decimal point that was dropped, added, moved or reordered is a different value.
 */
export function isFormattedValue(kind: string, { requested, shown }: FormattedField): boolean {
	if (Math.max(requested.length, shown.length) > MAX_FORMATTED_CHARS) return false;
	switch (kind) {
		case "text":
		case "tel":
		case "search": {
			const wanted = readAmount(requested);
			const actual = wanted && readAmount(shown);
			if (actual) return isSameAmount(wanted, actual);
			// Behind a currency only blanks and case may differ (`R12345678`, an id, as `R 1234 5678`): as text, the minus
			// in `CHF - 50` would pass for a separator.
			const [asked, now] = [requested, shown].map(text => text.replace(/\s/g, "").toLowerCase());
			return (!wanted?.unit || asked === now) && isSameText(requested, shown);
		}
		case "email":
			return shown !== "" && shown.toLowerCase() === requested.toLowerCase();
		default:
			return false;
	}
}
