import type { AuthStorage, DisabledCredentialSummary } from "@oh-my-pi/pi-ai";
import { OAUTH_ORG_POLICY_BLOCK_SCOPE } from "@oh-my-pi/pi-ai/auth-storage";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { formatDuration, sanitizeText } from "@oh-my-pi/pi-utils";
import { isManagedMCPOAuthCredentialId } from "../mcp/oauth-flow";
import {
	accountIdentityLabel,
	collectStoredAccounts,
	type UsageAccountIdentity,
} from "../slash-commands/helpers/usage-accounts";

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

	const summaryEmail = summary.email?.toLowerCase();
	const summaryAccountId = summary.accountId?.toLowerCase();
	const summaryOrgId = summary.orgId?.toLowerCase();
	// A managed MCP OAuth provider id names one server login, so an identity-less
	// tombstone there is restored by any identity-less login of that provider.
	// Elsewhere identity-less logins can coexist (e.g. two Devin browser logins)
	// and a sibling is not a re-login.
	const anonymousRestorable =
		!summaryEmail && !summaryAccountId && !summaryOrgId && isManagedMCPOAuthCredentialId(summary.provider);

	const matchesActive = activeAccounts.some(account => {
		if (account.provider !== summary.provider || account.type !== "oauth") return false;

		const accountEmail = account.email?.toLowerCase();
		const accountAccountId = account.accountId?.toLowerCase();
		const accountOrgId = account.orgId?.toLowerCase();

		if (anonymousRestorable && !accountEmail && !accountAccountId && !accountOrgId) return true;

		if (summaryEmail && accountEmail && summaryEmail === accountEmail) return true;
		if (summaryAccountId && accountAccountId && summaryAccountId === accountAccountId) return true;

		if (summaryOrgId && accountOrgId && summaryOrgId === accountOrgId) return true;

		return false;
	});

	return !matchesActive;
}

/** Human-sized disable cause: the upstream `error_description` when embedded, else the first clause. */
export function shortDisableCause(cause: string): string {
	const description = cause.match(/\\?"error_description\\?"\s*:\s*\\?"([^"\\]+)/)?.[1];
	if (description) return description;
	const stripped = cause.replace(/^oauth refresh failed:\s*/i, "");
	const clause = stripped.split(/[;\n]/, 1)[0] ?? stripped;
	return clause.length > 80 ? `${clause.slice(0, 77)}…` : clause;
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

	const oauthRows = authStorage.credentials
		.list()
		.filter(row => row.credential.type === "oauth" && row.provider.toLowerCase() === normalizedProvider);
	const orgPolicyBlocks =
		oauthRows.length > 0
			? new Map(
					authStorage.blocks
						.list(oauthRows.map(row => row.id))
						.filter(block => block.blockScope === OAUTH_ORG_POLICY_BLOCK_SCOPE && block.blockedUntilMs > nowMs)
						.map(block => [block.credentialId, block]),
				)
			: new Map();

	const orgPolicyRejected: Array<{ account: UsageAccountIdentity; blockedUntilMs: number }> = [];
	for (const { id, provider: rowProvider, credential } of oauthRows) {
		const block = orgPolicyBlocks.get(id);
		if (credential.type !== "oauth" || block?.providerKey !== `${rowProvider}:oauth`) continue;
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
			blockedUntilMs: block.blockedUntilMs,
		});
	}

	let disabled: DisabledCredentialSummary[] = [];
	try {
		disabled = await authStorage.credentials.listDisabled(provider, options?.signal);
	} catch {
		// Fall through to any local org-policy diagnostic or the generic missing-key error.
	}
	const actionable = actionableDisables(
		disabled.filter(summary => summary.provider.toLowerCase() === normalizedProvider),
		activeAccounts,
	);

	if (actionable.length === 0 && orgPolicyRejected.length === 0) {
		return undefined;
	}

	const lines = [`No usable credentials for ${provider}.`];
	if (actionable.length > 0) {
		lines.push(
			"",
			"Disabled accounts:",
			...actionable.map(summary => {
				const label = sanitizeText(accountIdentityLabel(summary));
				const cause = sanitizeText(shortDisableCause(summary.cause));
				return `  - ${label}: ${cause}`;
			}),
		);
	}
	if (orgPolicyRejected.length > 0) {
		lines.push(
			"",
			"Rejected by org policy:",
			...orgPolicyRejected.map(({ account, blockedUntilMs }) => {
				const label = sanitizeText(accountIdentityLabel(account));
				return `  - ${label} (retry in ${formatDuration(blockedUntilMs - nowMs)})`;
			}),
		);
	}
	lines.push("", "Use /login to re-authenticate, or set an API key environment variable.");
	return lines.join("\n");
}
