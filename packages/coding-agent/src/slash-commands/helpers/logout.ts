import type { DisabledCredentialSummary } from "@oh-my-pi/pi-ai";
import { withTimeout } from "@oh-my-pi/pi-utils";
import { getOAuthCredentialProvider } from "@oh-my-pi/pi-ai/oauth";
import { authPolicyFor, providerAccessOff, providerDisplayName } from "@oh-my-pi/pi-catalog/compat/auth";
import { formatManuallyDisabledOAuthAccount, isManuallyDisabledOAuthAccount } from "../../session/auth-account-toggle";
import type { AgentSession } from "../../session/agent-session";
import type { AuthStorage, OAuthAccountIdentity, StoredAuthCredential } from "../../session/auth-storage";

import type { LogoutAccount, LogoutAccountAction } from "../../modes/view-model/overlays/logout-account-selector";

interface LogoutAccountOptions {
	activeIdentity?: OAuthAccountIdentity;
	activeApiKey?: boolean;
	loginProvider?: string;
}

function nonEmpty(value: string | undefined): string | undefined {
	const trimmed = value?.trim();
	return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

function oauthLabel(row: StoredAuthCredential): string {
	const credential = row.credential;
	if (credential.type !== "oauth") return `API key #${row.id}`;
	const base =
		nonEmpty(credential.email) ??
		nonEmpty(credential.accountId) ??
		nonEmpty(credential.projectId) ??
		nonEmpty(credential.enterpriseUrl) ??
		`OAuth credential #${row.id}`;
	// Two subscriptions (orgs) can share one email — the org is the only
	// user-visible way to tell which row a logout will remove.
	const org = nonEmpty(credential.orgName) ?? nonEmpty(credential.orgId);
	return org && org !== base ? `${base} (${org})` : base;
}

function oauthDetail(provider: string, row: StoredAuthCredential, label: string): string {
	const credential = row.credential;
	if (credential.type === "api_key") return `stored API key #${row.id}`;
	const parts: string[] = [];
	// Signed in, but the grant lacks the provider's `required-scope`.
	if (providerAccessOff(provider, credential.scope)) parts.push(`${providerDisplayName(provider)} off`);
	const email = nonEmpty(credential.email);
	const accountId = nonEmpty(credential.accountId);
	const projectId = nonEmpty(credential.projectId);
	const enterpriseUrl = nonEmpty(credential.enterpriseUrl);
	if (email && email !== label) parts.push(email);
	if (accountId && accountId !== label) parts.push(`account ${accountId}`);
	if (projectId && projectId !== label) parts.push(`project ${projectId}`);
	if (enterpriseUrl && enterpriseUrl !== label) parts.push(enterpriseUrl);
	parts.push(`oauth #${row.id}`);
	return parts.join(" · ");
}

function oauthMatchesActiveIdentity(
	row: StoredAuthCredential,
	activeIdentity: OAuthAccountIdentity | undefined,
): boolean {
	if (!activeIdentity || row.credential.type !== "oauth") return false;
	const credential = row.credential;
	// The org GATES the base identity rather than replacing it: mismatched org
	// presence or different orgs never match — an org-scoped active session
	// must not preselect the bare-email legacy row, and a bare-email active
	// row must not mark org-scoped siblings active via the shared email. A
	// SHARED org still requires the base-identity match below: two Team seats
	// share one orgId yet own distinct rows. Only an org-only active identity
	// (no base identifiers recovered at all) matches on the org alone.
	if (activeIdentity.orgId !== undefined || credential.orgId !== undefined) {
		if (credential.orgId !== activeIdentity.orgId) return false;
		if (
			activeIdentity.accountId === undefined &&
			activeIdentity.email === undefined &&
			activeIdentity.projectId === undefined
		) {
			return true;
		}
	}
	// When both sides carry an email it decides: Codex Team seats share an
	// account id.
	if (activeIdentity.email !== undefined && credential.email !== undefined) {
		return credential.email === activeIdentity.email;
	}
	return (
		(activeIdentity.accountId !== undefined && credential.accountId === activeIdentity.accountId) ||
		(activeIdentity.projectId !== undefined && credential.projectId === activeIdentity.projectId)
	);
}

export function toLogoutAccounts(
	provider: string,
	credentials: StoredAuthCredential[],
	options: LogoutAccountOptions = {},
): LogoutAccount[] {
	const loginProvider = options.loginProvider ?? provider;
	const policy = authPolicyFor(loginProvider);
	const disconnectLabel = policy?.signOut?.label;
	const connection: LogoutAccount["connection"] =
		disconnectLabel === undefined
			? undefined
			: {
					disconnectLabel,
					...(policy?.manageUrl
						? { manage: { label: policy.manageLabel ?? "Manage access", url: policy.manageUrl } }
						: {}),
				};
	return credentials
		.map(row => {
			const credential = row.credential;
			const linked = credential.type === "oauth" && connection !== undefined;
			const label = linked ? (nonEmpty(credential.email) ?? "Account") : oauthLabel(row);
			const detail = linked
				? providerAccessOff(loginProvider, credential.scope)
					? `Connected · ${providerDisplayName(loginProvider)} off`
					: "Connected"
				: oauthDetail(provider, row, label);
			const active =
				credential.type === "oauth"
					? oauthMatchesActiveIdentity(row, options.activeIdentity)
					: options.activeApiKey === true;
			return {
				credentialId: row.id,
				provider,
				label,
				detail,
				type: credential.type,
				active,
				...(linked ? { connection } : {}),
			} satisfies LogoutAccount;
		})
		.sort((left, right) => {
			if (left.active !== right.active) return left.active ? -1 : 1;
			return left.label.localeCompare(right.label) || left.credentialId - right.credentialId;
		});
}

/** A slow or unavailable broker must not hide active accounts from the logout picker. */
export async function listParkedLogins(auth: AuthStorage, provider?: string): Promise<DisabledCredentialSummary[]> {
	try {
		const rows = await withTimeout(
			auth.credentials.listDisabled(provider),
			1_500,
			"Disabled-account lookup timed out",
		);
		return rows.filter(isManuallyDisabledOAuthAccount);
	} catch {
		return [];
	}
}

/** Stored accounts `/logout` can remove for `provider`, active first. Reloads the store to see other processes' changes. */
export async function listLogoutAccounts(
	authStorage: AuthStorage,
	loginProvider: string,
	sessionId: string,
): Promise<LogoutAccount[]> {
	const provider = getOAuthCredentialProvider(loginProvider);
	await authStorage.credentials.reload();
	const accounts = toLogoutAccounts(provider, authStorage.credentials.list(provider), {
		activeIdentity: authStorage.oauth.identity(provider, sessionId),
		activeApiKey: authStorage.keys.source(provider)?.kind === "api_key",
		loginProvider,
	});
	for (const row of await listParkedLogins(authStorage, provider)) {
		accounts.push({
			credentialId: row.id,
			provider,
			label: formatManuallyDisabledOAuthAccount(row),
			detail: `OAuth credential #${row.id}`,
			type: "oauth",
			active: false,
		});
	}
	return accounts;
}

/**
 * Removes one stored credential and refreshes the provider's models. The
 * default also revokes the upstream grant where supported; `sign-out-local`
 * only removes the stored credential. `removed: false` means it was already gone;
 * `remainingSource` names the auth source that still authenticates the
 * provider, if any; `signOutError` says why the provider's sign-out failed
 * (the credential is removed regardless).
 */
export async function logoutCredential(
	session: Pick<AgentSession, "sessionId" | "refreshScopedModels"> & {
		modelRegistry: Pick<AgentSession["modelRegistry"], "authStorage" | "refreshProvider">;
	},
	loginProvider: string,
	credentialId: number,
	action: LogoutAccountAction = "disconnect",
): Promise<{ removed: boolean; remainingSource?: string; signOutError?: string }> {
	const provider = getOAuthCredentialProvider(loginProvider);
	const modelRegistry = session.modelRegistry;
	const authStorage = modelRegistry.authStorage;
	// Reload so an id stored by another process is found, not reported missing.
	await authStorage.credentials.reload();
	const { removed, signOutError } =
		action === "sign-out-local"
			? { removed: await authStorage.credentials.removeById(provider, credentialId), signOutError: undefined }
			: await authStorage.oauth.signOut(provider, credentialId);
	if (!removed) return { removed: false };
	// Provider-scoped online refresh so the removed credential's stale
	// endpoint/deployment models are invalidated deterministically; the
	// default all-provider `online-if-uncached` would reuse the fresh
	// authoritative cache row and keep showing models the credential
	// unlocked (#5780). Other providers are left untouched.
	await modelRegistry.refreshProvider(provider, "online");
	await session.refreshScopedModels();
	return {
		removed: true,
		remainingSource: authStorage.keys.describe(provider, session.sessionId),
		...(signOutError === undefined ? {} : { signOutError }),
	};
}
