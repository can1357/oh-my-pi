import type { ToolIOTransform } from "../session/session-history-format";
import type { SecretObfuscator } from "./obfuscator";

/**
 * Tool-I/O redaction for transcript rendering: masks the tool input and output
 * that `formatSessionHistoryMarkdown` expands, and tells it how far a one-line
 * preview can read before a secret straddles the cut. `sharedRegexSecretValues`
 * ties regex secrets found across several renders (one advisor batch) together.
 */
export function secretToolIOTransform(
	obfuscator: Pick<SecretObfuscator, "obfuscate"> & Partial<Pick<SecretObfuscator, "redactionPrefixEnd">>,
	sharedRegexSecretValues?: ReadonlySet<string>,
): ToolIOTransform {
	const transform: ToolIOTransform = text => obfuscator.obfuscate(text, sharedRegexSecretValues);
	if (obfuscator.redactionPrefixEnd) {
		transform.redactionPrefixEnd = (text, limit) =>
			obfuscator.redactionPrefixEnd!(text, limit, sharedRegexSecretValues);
	}
	return transform;
}
