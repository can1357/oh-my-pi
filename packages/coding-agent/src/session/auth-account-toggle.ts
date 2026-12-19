import { withTimeout } from "@oh-my-pi/pi-utils";
import type { AuthStorage } from "./auth-storage";
import { type DisabledCredentialSummary, MANUAL_DISABLED_CAUSE, type SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";
import { getOAuthCredentialProvider } from "@oh-my-pi/pi-ai/oauth";
import {
	type AccountIdentity,
	accountIdentifiers,
	accountIdentityLabel,
} from "../slash-commands/helpers/usage-accounts";
import { sanitizeDisplayLine } from "../extensibility/inventory/display-text";

/** Whether a disabled row is an OAuth login the user parked with `omp auth disable`. */
export function isManuallyDisabledOAuthAccount(summary: DisabledCredentialSummary): boolean {
	return summary.type === "oauth" && summary.cause === MANUAL_DISABLED_CAUSE;
}

export const PARKED_LOGINS_TIMEOUT_MS = 1_500;

/** A slow or unavailable broker must not hide active accounts from usage or logout. */
export async function listParkedLogins(auth: AuthStorage, provider?: string): Promise<DisabledCredentialSummary[]> {
	try {
		const rows = await withTimeout(
			auth.credentials.listDisabled(provider),
			PARKED_LOGINS_TIMEOUT_MS,
			"Disabled-account lookup timed out",
		);
		return rows.filter(isManuallyDisabledOAuthAccount);
	} catch {
		return [];
	}
}

/** One display line for a manually disabled OAuth login: provider, account label, and `disabled (manual)`. */
export function formatManuallyDisabledOAuthAccount(summary: DisabledCredentialSummary): string {
	return `${sanitizeDisplayLine(summary.provider)} · ${accountChoice(summary.id, summary).label} — disabled (manual)`;
}

/** One stored OAuth account that `omp auth disable|enable` can pick. */
interface AuthAccountChoice {
	/** Database row id of the credential. */
	id: number;
	label: string;
	/** Strings a selector matches: account identifiers and `#<row id>`. */
	identities: string[];
}

/** Store operations `omp auth disable|enable` uses. */
type AuthAccountToggleStore = Pick<
	SqliteAuthCredentialStore,
	"listAuthCredentials" | "listDisabledCredentials" | "disableAuthCredentialManually" | "enableAuthCredential"
>;

/** What {@link toggleAuthAccount} did, with the text to show the user. */
export interface AuthAccountToggleResult {
	/** True when one account was disabled or enabled. */
	changed: boolean;
	message: string;
}

function accountChoice(id: number, identity: AccountIdentity): AuthAccountChoice {
	return {
		id,
		label: sanitizeDisplayLine(accountIdentityLabel(identity, undefined, `OAuth login #${id}`)),
		identities: [...accountIdentifiers(identity), `#${id}`],
	};
}

/**
 * Accounts that `selector` names: a 1-based position in `choices`, an exact
 * email, account id, org or `#<row id>` (case ignored), or else a prefix of one.
 * A `#<row id>` selector matches exactly or not at all.
 */
function matchAuthAccounts(choices: readonly AuthAccountChoice[], selector: string): AuthAccountChoice[] {
	const wanted = selector.trim().toLowerCase();
	if (!wanted) return [];
	if (/^\d+$/.test(wanted)) {
		const positioned = choices[Number(wanted) - 1];
		if (positioned) return [positioned];
	}
	const exact = choices.filter(choice => choice.identities.some(value => value.trim().toLowerCase() === wanted));
	if (exact.length > 0) return exact;
	// `#<row id>` names one row only: `#1` must not fall through to `#10`.
	if (/^#\d+$/.test(wanted)) return [];
	return choices.filter(choice => choice.identities.some(value => value.trim().toLowerCase().startsWith(wanted)));
}

function listAccounts(choices: readonly AuthAccountChoice[]): string {
	return choices.map((choice, index) => `  ${index + 1}. ${choice.label}`).join("\n");
}

/**
 * `omp auth disable|enable <provider> [account]`. Disable marks one active
 * OAuth account of `provider` with {@link MANUAL_DISABLED_CAUSE}, so omp stops
 * picking it but keeps its login; enable clears that mark. Accounts disabled
 * for another cause (a revoked or invalid token) cannot be enabled: they need a
 * new login. Without a selector, or when it matches no single account, nothing
 * changes and the message lists the accounts to pick from. A login alias
 * (`openai-codex-device`) addresses the provider that stores its logins.
 */
export async function toggleAuthAccount(
	store: AuthAccountToggleStore,
	action: "disable" | "enable",
	loginProvider: string,
	selector?: string,
	command = "omp auth",
): Promise<AuthAccountToggleResult> {
	const provider = getOAuthCredentialProvider(loginProvider);
	const providerLabel = sanitizeDisplayLine(provider);
	const choices =
		action === "disable"
			? store
					.listAuthCredentials(provider)
					.flatMap(row => (row.credential.type === "oauth" ? [accountChoice(row.id, row.credential)] : []))
			: (await store.listDisabledCredentials(provider))
					.filter(isManuallyDisabledOAuthAccount)
					.map(row => accountChoice(row.id, row));
	if (choices.length === 0) {
		return {
			changed: false,
			message:
				action === "disable"
					? `No active ${providerLabel} OAuth accounts to disable.`
					: `No ${providerLabel} accounts were disabled with \`${command} disable\`.`,
		};
	}
	const invocation = `${command} ${action} ${providerLabel}`;
	const pick = `${invocation} <number|email|account id|prefix>`;
	if (selector === undefined || selector.trim() === "") {
		const heading =
			action === "disable" ? `Active ${providerLabel} accounts:` : `Disabled ${providerLabel} accounts:`;
		return { changed: false, message: `${heading}\n${listAccounts(choices)}\nPick one: ${pick}` };
	}
	const matches = matchAuthAccounts(choices, selector);
	if (matches.length !== 1) {
		const problem =
			matches.length === 0
				? `No ${providerLabel} account to ${action} matches "${sanitizeDisplayLine(selector)}".`
				: `"${sanitizeDisplayLine(selector)}" matches ${matches.length} ${providerLabel} accounts.`;
		return { changed: false, message: `${problem}\n${listAccounts(choices)}\nPick one: ${pick}` };
	}
	const account = matches[0]!;
	if (action === "disable") {
		const outcome = store.disableAuthCredentialManually(account.id);
		if (outcome === "refreshing") {
			return {
				changed: false,
				message: `${account.label} is refreshing its login. Try again when the refresh finishes.`,
			};
		}
		if (outcome === "missing") {
			return { changed: false, message: `${account.label} is no longer active.` };
		}
		const rowSelector = command === "omp auth" ? `'#${account.id}'` : `#${account.id}`;
		return {
			changed: true,
			message: `Disabled ${account.label} for ${providerLabel}. Restore it with \`${command} enable ${providerLabel} ${rowSelector}\`.`,
		};
	}
	if (!store.enableAuthCredential(account.id)) {
		return { changed: false, message: `${account.label} is no longer disabled.` };
	}
	return { changed: true, message: `Enabled ${account.label} for ${providerLabel}.` };
}
