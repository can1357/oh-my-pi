import { getOAuthCredentialProvider } from "@oh-my-pi/pi-ai/oauth";
import {
	authPolicyFor,
	providerAccessOff,
	providerAccountFirstIdentity,
	providerSignOutPolicy,
} from "@oh-my-pi/pi-catalog/compat/auth";
import { connectedProviderName } from "../../modes/view-model/chrome/format";
import type { AgentSession } from "../../session/agent-session";
import {
	REMOTE_REFRESH_SENTINEL,
	type AuthStorage,
	type OAuthAccountIdentity,
	type StoredAuthCredential,
} from "../../session/auth-storage";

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

function oauthLabel(row: StoredAuthCredential, accountFirst = false): string {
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
	const orgName = nonEmpty(credential.orgName);
	const orgId = nonEmpty(credential.orgId);
	const org = orgName ?? orgId;
	if (accountFirst) {
		// Account-first providers bound each login per account+org. Label
		// Personal explicitly, orgs as `Organization: <name> [<orgId>]` (ID
		// alone when unnamed), and refresh-less legacy rows as legacy — so
		// Personal and an org actually named "Personal" never collide, and
		// duplicate org names stay distinct.
		if (credential.refresh.length === 0) return `${base} (legacy)`;
		if (orgId !== undefined) {
			return orgName !== undefined
				? `${base} (Organization: ${orgName} [${orgId}])`
				: `${base} (Organization: [${orgId}])`;
		}
		if (orgName !== undefined) return `${base} (Organization: ${orgName})`;
		return `${base} (Personal)`;
	}
	return org && org !== base ? `${base} (${org})` : base;
}

function oauthDetail(provider: string, row: StoredAuthCredential, label: string): string {
	const credential = row.credential;
	if (credential.type === "api_key") return `stored API key #${row.id}`;
	const parts: string[] = [];
	// Signed in, but the grant lacks the provider's `required-scope`.
	if (providerAccessOff(provider, credential.scope)) parts.push(`${connectedProviderName(provider)} off`);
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
	// Compiled KDL sign-out policy (`sign-out` attributes), resolved for the
	// login provider and falling back to the stored provider alias.
	const signOutPolicy = providerSignOutPolicy(loginProvider) ?? providerSignOutPolicy(provider);
	const accountFirst = providerAccountFirstIdentity(loginProvider) || providerAccountFirstIdentity(provider);
	return credentials
		.flatMap(row => {
			const credential = row.credential;
			// Broker/lent sentinel rows hold no grant this client can revoke
			// and must never appear as actionable: removing one would disable
			// the shared broker credential for every client. Direct/stale
			// logout by id is rejected in `logoutCredential` with the manage URL.
			if (
				signOutPolicy?.forbidBrokerRemoval === true &&
				credential.type === "oauth" &&
				credential.refresh === REMOTE_REFRESH_SENTINEL
			)
				return [];
			const legacyWithoutRefresh =
				signOutPolicy?.requireRefreshToken === true &&
				credential.type === "oauth" &&
				credential.refresh.length === 0;
			// Only a real locally held grant (a refresh token this client
			// holds) may offer Disconnect; a refresh-less legacy row gets the
			// plain local Sign out and never calls the revoke endpoint.
			const oauthCred = credential.type === "oauth" ? credential : undefined;
			const rowConnection: LogoutAccount["connection"] =
				oauthCred !== undefined && connection !== undefined && !legacyWithoutRefresh ? connection : undefined;
			const linked = rowConnection !== undefined && oauthCred !== undefined;
			const label = accountFirst
				? oauthLabel(row, true)
				: linked
					? (nonEmpty(oauthCred.email) ?? "Account")
					: oauthLabel(row);
			const detail = linked
				? providerAccessOff(loginProvider, oauthCred.scope)
					? `Connected · ${connectedProviderName(loginProvider)} off`
					: "Connected"
				: oauthDetail(provider, row, label);
			const active =
				credential.type === "oauth"
					? oauthMatchesActiveIdentity(row, options.activeIdentity)
					: options.activeApiKey === true;
			return [
				{
					credentialId: row.id,
					provider,
					label,
					detail,
					type: credential.type,
					active,
					...(rowConnection ? { connection: rowConnection } : {}),
				} satisfies LogoutAccount,
			];
		})
		.sort((left, right) => {
			if (left.active !== right.active) return left.active ? -1 : 1;
			return left.label.localeCompare(right.label) || left.credentialId - right.credentialId;
		});
}

/** Stored accounts `/logout` can remove for `provider`, active first. Reloads the store to see other processes' changes. */
export async function listLogoutAccounts(
	authStorage: AuthStorage,
	loginProvider: string,
	sessionId: string,
): Promise<LogoutAccount[]> {
	const provider = getOAuthCredentialProvider(loginProvider);
	await authStorage.credentials.reload();
	return toLogoutAccounts(provider, authStorage.credentials.list(provider), {
		activeIdentity: authStorage.oauth.identity(provider, sessionId),
		activeApiKey: authStorage.keys.source(provider)?.kind === "api_key",
		loginProvider,
	});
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
	const row = authStorage.credentials.list(provider).find(entry => entry.id === credentialId);
	const signOutPolicy = providerSignOutPolicy(loginProvider) ?? providerSignOutPolicy(provider);
	// Broker/lent sentinel rows are never removed from here: `removeById`
	// would forward a broker-wide disable. Reject before either removal call
	// and point at the manage page.
	if (
		signOutPolicy?.forbidBrokerRemoval === true &&
		row?.credential.type === "oauth" &&
		row.credential.refresh === REMOTE_REFRESH_SENTINEL
	) {
		const policy = authPolicyFor(loginProvider) ?? authPolicyFor(provider);
		return {
			removed: false,
			signOutError: `${policy?.name ?? provider} grant is stored on the auth broker, so this client cannot sign it out. Manage or revoke access at ${policy?.manageUrl}.`,
		};
	}
	// A refresh-less legacy row holds no grant to revoke: remove it locally
	// only, never through the revoke endpoint.
	const legacyWithoutRefresh =
		signOutPolicy?.requireRefreshToken === true &&
		row?.credential.type === "oauth" &&
		row.credential.refresh.length === 0;
	const { removed, signOutError } =
		action === "sign-out-local" || legacyWithoutRefresh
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
