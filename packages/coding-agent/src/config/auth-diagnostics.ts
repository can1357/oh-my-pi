import {
	type AuthStorage,
	type DisabledCredentialSummary,
	isSameOAuthAccount,
	matchesReplacementCredential,
	type OAuthCredential,
	resolveCredentialIdentityKey,
} from "@oh-my-pi/pi-ai";
import { OAUTH_ORG_POLICY_BLOCK_SCOPE } from "@oh-my-pi/pi-ai/auth-storage";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { formatDuration } from "@oh-my-pi/pi-utils";
import { isManagedMCPOAuthCredentialId } from "../mcp/oauth-flow";
import {
	accountIdentityLabel,
	collectStoredAccounts,
	type UsageAccountIdentity,
} from "../slash-commands/helpers/usage-accounts";
import { cardLine, TRUNCATE_LENGTHS } from "../utils/render-utils";

/** Bound optional broker round-trips for disabled tombstones so an unreachable broker cannot stall preflight errors. */
const DISABLED_LOOKUP_TIMEOUT_MS = 2_000;

function identityAsOAuthCredential(
	identity: Pick<UsageAccountIdentity, "email" | "accountId" | "projectId" | "orgId">,
): OAuthCredential {
	return {
		type: "oauth",
		access: "",
		refresh: "",
		expires: 0,
		...(identity.email ? { email: identity.email } : {}),
		...(identity.accountId ? { accountId: identity.accountId } : {}),
		...(identity.projectId ? { projectId: identity.projectId } : {}),
		...(identity.orgId ? { orgId: identity.orgId } : {}),
	};
}

/**
 * Tombstones worth surfacing: OAuth credentials torn down automatically
 * (refresh failure, upstream invalidation) and not since restored. Rows the
 * user replaced or deleted deliberately are lifecycle noise, not lost capacity.
 *
 * `activeAccounts` MUST be every active stored credential, not only the
 * usage-reportable ones: a re-login restores a tombstone whether or not its
 * provider has a usage endpoint (e.g. `mcp_oauth:*` servers).
 */
export function actionableDisables(
	disabled: DisabledCredentialSummary[],
	activeAccounts: UsageAccountIdentity[],
): DisabledCredentialSummary[] {
	return disabled.filter(summary => isActionableDisable(summary, activeAccounts));
}

function isActionableDisable(summary: DisabledCredentialSummary, activeAccounts: UsageAccountIdentity[]): boolean {
	if (summary.type !== "oauth") return false;
	if (/^(replaced by|deleted by user)/i.test(summary.cause)) return false;

	const disabledCredential = identityAsOAuthCredential(summary);
	const disabledIdentityKey = resolveCredentialIdentityKey(summary.provider, disabledCredential);
	// A managed MCP OAuth provider id names one server login, so an identity-less
	// tombstone there is restored by any identity-less login of that provider.
	// Elsewhere identity-less logins can coexist (e.g. two Devin browser logins)
	// and a sibling is not a re-login.
	const anonymousRestorable = disabledIdentityKey === null && isManagedMCPOAuthCredentialId(summary.provider);

	const matchesActive = activeAccounts.some(account => {
		if (account.provider !== summary.provider || account.type !== "oauth") return false;

		const activeCredential = identityAsOAuthCredential(account);
		if (anonymousRestorable) {
			return resolveCredentialIdentityKey(account.provider, activeCredential) === null;
		}
		return (
			matchesReplacementCredential(summary.provider, disabledCredential, disabledIdentityKey, activeCredential) ||
			isSameOAuthAccount(disabledCredential, activeCredential)
		);
	});

	return !matchesActive;
}

/** Human-sized single-line disable cause: the upstream `error_description` when embedded, else the first clause. */
export function shortDisableCause(cause: string): string {
	const description = cause.match(/\\?"error_description\\?"\s*:\s*\\?"([^"\\]+)/)?.[1]?.trim();
	if (description) return cardLine(description, TRUNCATE_LENGTHS.CONTENT);
	const stripped = cause.replace(/^oauth refresh failed:\s*/i, "");
	const clause = stripped.split(/[;\n]/, 1)[0] ?? stripped;
	return cardLine(clause, TRUNCATE_LENGTHS.CONTENT);
}

export interface UnavailableProviderAuthOptions {
	nowMs?: number;
	signal?: AbortSignal;
}

/**
 * Explain why a provider resolved no usable API key at prompt preflight when
 * stored credentials exist but are sealed, disabled, or rejected by org policy.
 * Returns `undefined` when no actionable credential state explains the miss so
 * callers fall back to the generic missing-API-key guidance.
 */
export async function describeUnavailableProviderAuth(
	authStorage: AuthStorage,
	provider: string,
	options?: UnavailableProviderAuthOptions,
): Promise<string | undefined> {
	if (authStorage.credentials.isSealed(provider)) {
		return new AIError.SealedCredentialError(provider).message;
	}

	const nowMs = options?.nowMs ?? Date.now();
	const normalizedProvider = provider.toLowerCase();
	const activeAccounts = collectStoredAccounts(authStorage);

	const orgPolicyRejected: Array<{ account: UsageAccountIdentity; blockedUntilMs: number }> = [];
	for (const { id, provider: rowProvider, credential } of authStorage.credentials.list()) {
		if (credential.type !== "oauth" || rowProvider.toLowerCase() !== normalizedProvider) continue;
		const blockedUntilMs = authStorage.blocks.scopeBlockedUntil(
			id,
			`${rowProvider}:oauth`,
			OAUTH_ORG_POLICY_BLOCK_SCOPE,
		);
		if (blockedUntilMs === undefined || blockedUntilMs <= nowMs) continue;
		orgPolicyRejected.push({
			account: {
				provider: rowProvider,
				type: "oauth",
				email: credential.email,
				accountId: credential.accountId,
				projectId: credential.projectId,
				enterpriseUrl: credential.enterpriseUrl,
				orgId: credential.orgId,
				orgName: credential.orgName,
			},
			blockedUntilMs,
		});
	}

	let disabled: DisabledCredentialSummary[] = [];
	if (!options?.signal?.aborted) {
		const timeoutSignal = AbortSignal.timeout(DISABLED_LOOKUP_TIMEOUT_MS);
		const listSignal = options?.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;
		try {
			disabled = await authStorage.credentials.listDisabled(provider, listSignal);
		} catch {
			// Fall through to any local org-policy diagnostic or the generic missing-key error.
		}
	}
	const actionable = actionableDisables(
		disabled.filter(summary => summary.provider.toLowerCase() === normalizedProvider),
		activeAccounts,
	);

	if (actionable.length === 0 && orgPolicyRejected.length === 0) {
		return undefined;
	}

	const lines = [`No usable credentials for ${cardLine(provider, TRUNCATE_LENGTHS.CONTENT)}.`];
	if (actionable.length > 0) {
		lines.push(
			"",
			"Disabled accounts:",
			...actionable.map(summary => {
				const label = cardLine(accountIdentityLabel(summary), TRUNCATE_LENGTHS.CONTENT);
				const cause = shortDisableCause(summary.cause);
				return `  - ${label}: ${cause}`;
			}),
		);
	}
	if (orgPolicyRejected.length > 0) {
		lines.push(
			"",
			"Rejected by org policy:",
			...orgPolicyRejected.map(({ account, blockedUntilMs }) => {
				const label = cardLine(accountIdentityLabel(account), TRUNCATE_LENGTHS.CONTENT);
				return `  - ${label} (retry in ${formatDuration(blockedUntilMs - nowMs)})`;
			}),
		);
	}
	lines.push("", "Use /login to re-authenticate, or set an API key environment variable.");
	return lines.join("\n");
}
