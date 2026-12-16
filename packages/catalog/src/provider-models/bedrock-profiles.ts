/**
 * Bedrock model-id grammar shared by the Runtime catalog (models.dev rows) and
 * Mantle discovery: cross-region inference-profile geo prefixes
 * (`eu.anthropic.…`, `global.…`) and foundation-model revision suffixes
 * (`-v1:0`, `-20251001`).
 */

/** Display label per inference-profile geo prefix. */
const GEO_LABELS: Record<string, string> = {
	us: "US",
	eu: "EU",
	apac: "APAC",
	au: "AU",
	jp: "JP",
	ca: "Canada",
	in: "India",
	global: "Global",
	"us-gov": "GovCloud",
};

/** Geo decorations upstream catalogs append, spelled-out aliases included. */
const GEO_SUFFIX = /\s*\((?:US|EU|APAC|AU|JP|CA|Canada|IN|India|Global|GovCloud)\)$/;

/** Foundation-model revision suffixes: `-v1:0`, `-v1`, and a trailing `-YYYYMMDD` date. */
const REVISION_SUFFIX = /(?:-\d{8})?(?:-v\d+(?::\d+)?)?$/;

function profileGeo(id: string): string | undefined {
	const dot = id.indexOf(".");
	if (dot <= 0) return undefined;
	const geo = id.slice(0, dot);
	return Object.hasOwn(GEO_LABELS, geo) ? geo : undefined;
}

/**
 * Canonical `<model> (<GEO>)` name for a geo inference profile; foundation ids
 * keep `name`. models.dev spells one geo several ways (`Claude Opus 4.7 (AU)`,
 * AWS's own `AU Anthropic Claude Opus 4.6`, `(CA)` beside `(Canada)`).
 */
export function bedrockProfileName(id: string, name: string): string {
	const geo = profileGeo(id);
	if (geo === undefined) return name;
	const vendor = id.slice(geo.length + 1).split(".", 1)[0];
	const words = name.replace(GEO_SUFFIX, "").split(" ");
	const skip = words[0]?.toLowerCase() !== geo ? 0 : words[1]?.toLowerCase() === vendor ? 2 : 1;
	return `${words.slice(skip).join(" ")} (${GEO_LABELS[geo]})`;
}

/** A Bedrock display name without its geo label: `Claude Haiku 4.5 (Global)` → `Claude Haiku 4.5`. */
export function bedrockFoundationName(name: string): string {
	return name.replace(GEO_SUFFIX, "");
}

/**
 * Key shared by every Bedrock spelling of one foundation model:
 * `global.anthropic.claude-haiku-4-5-20251001-v1:0` → `anthropic.claude-haiku-4-5`.
 */
export function bedrockFoundationKey(id: string): string {
	const geo = profileGeo(id);
	return (geo === undefined ? id : id.slice(geo.length + 1)).replace(REVISION_SUFFIX, "");
}

/** Preference among rows sharing a foundation key: the foundation id, then `global.`, then any geo. */
export function bedrockProfileRank(id: string): number {
	const geo = profileGeo(id);
	return geo === undefined ? 0 : geo === "global" ? 1 : 2;
}
