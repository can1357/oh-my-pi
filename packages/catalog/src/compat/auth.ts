/**
 * Typed accessors over the compiled auth stratum (`rules/auth/*.kdl`): per
 * provider display metadata, env-var fallbacks and the declarative login /
 * refresh flow that `@oh-my-pi/pi-ai`'s registry engines interpret.
 */
import rules from "./rules.json";
import type { CompiledAuthProvider } from "./types";

const providers = rules.auth.providers as readonly CompiledAuthProvider[];
const byId: Record<string, CompiledAuthProvider> = Object.fromEntries(providers.map(p => [p.id, p]));
/** Instants at which a scheduled `disabled … from=` takes effect, ascending. */
const scheduledDisables = providers
	.flatMap(p => (p.disabled !== undefined && p.disabledFrom !== undefined ? [p.disabledFrom] : []))
	.sort((a, b) => a - b);

/** Every compiled auth provider in `/login` display order. */
export function authProviders(): readonly CompiledAuthProvider[] {
	return providers;
}

/** The compiled auth policy for one provider id, if declared. */
export function authPolicyFor(provider: string): CompiledAuthProvider | undefined {
	return byId[provider];
}

/**
 * Why `provider` is turned off (`disabled "<reason>"`): it offers no login and no credential reaches it.
 * A `from=` instant still ahead of `now` leaves it on.
 */
export function providerDisabledReason(provider: string, now?: number): string | undefined {
	const entry = byId[provider];
	if (entry?.disabled === undefined) return undefined;
	if (entry.disabledFrom !== undefined && entry.disabledFrom > (now ?? Date.now())) return undefined;
	return entry.disabled;
}

/** How many scheduled disables (`disabled … from=`) are in effect at `now`; grows as each instant passes. */
export function scheduledDisablesInEffect(now = Date.now()): number {
	let count = 0;
	while (count < scheduledDisables.length && scheduledDisables[count] <= now) count++;
	return count;
}

/** When login pickers start offering `provider` (`listed-from "<instant>"`, Unix ms), if declared. */
export function providerListedFrom(provider: string): number | undefined {
	return byId[provider]?.listedFrom;
}

/** Whether `provider`'s logins hinge on a key only this machine holds (`device-bound #true`), so no auth broker stores them. */
export function providerDeviceBound(provider: string): boolean {
	return byId[provider]?.deviceBound === true;
}

/** The account risk a new login must accept first (`login-warning "<text>"`), if declared. */
export function providerLoginWarning(provider: string): string | undefined {
	return byId[provider]?.loginWarning;
}

/** What surfaces call `provider` once an account is linked (`connected-name "<text>"`), if declared. */
export function providerConnectedName(provider: string): string | undefined {
	return byId[provider]?.connectedName;
}

/** The provider whose brand logo `provider` shows (`logo "<id>"`), if it borrows one. */
export function providerLogo(provider: string): string | undefined {
	return byId[provider]?.logo;
}

/** The transcript line shown when a session starts using a `provider` model (`active-notice "<text>"`), if declared. */
export function providerActiveNotice(provider: string): string | undefined {
	return byId[provider]?.activeNotice;
}

/** The notice shown once after a successful `provider` sign-in (`login-notice "<text>"`), if declared. */
export function providerLoginNotice(provider: string): string | undefined {
	return byId[provider]?.loginNotice;
}

/** Where the user turns `provider`'s access on or off at the host (`manage-url "<url>"`), if declared. */
export function providerManageUrl(provider: string): string | undefined {
	return byId[provider]?.manageUrl;
}

/** The OAuth scope `provider` logins must hold to serve requests (`required-scope "<scope>"`), if declared. */
export function providerRequiredScope(provider: string): string | undefined {
	return byId[provider]?.requiredScope;
}

/**
 * Whether `provider`'s refresh-holding OAuth rows take the account-first
 * identity key (`account-first-identity #true`): account id (org-qualified
 * when present) independent of email, so Personal, each org, and
 * refresh-less legacy rows stay distinct logins.
 */
export function providerAccountFirstIdentity(provider: string): boolean {
	return byId[provider]?.accountFirstIdentity === true;
}

/** Compiled sign-out capability flags for `provider` (`sign-out` attributes), when it declares a sign-out hook. */
export function providerSignOutPolicy(
	provider: string,
): { requireRefreshToken: boolean; forbidBrokerRemoval: boolean } | undefined {
	const signOut = byId[provider]?.signOut;
	if (signOut === undefined) return undefined;
	return {
		requireRefreshToken: signOut.requireRefreshToken === true,
		forbidBrokerRemoval: signOut.forbidBrokerRemoval === true,
	};
}

/**
 * Whether `status` is an account-bound auth denial for `provider`: the
 * provider declares `auth-retry "account-bound"`, so a covered 401/403 must
 * never rotate to a sibling credential (which would silently switch the
 * account/org the request is billed under) — a 403 stops, a 401 may retry
 * only after refreshing the exact row that failed.
 */
export function providerAccountBoundAuthDenial(provider: string, status: number | undefined): boolean {
	return byId[provider]?.authRetry === "account-bound" && (status === 401 || status === 403);
}

/** Whether a `provider` login granted `scope` leaves the provider off: it
 * declares a `required-scope` the grant lacks. An unknown grant (`scope`
 * undefined) is not off.
 */
export function providerAccessOff(provider: string, scope: string | undefined): boolean {
	const required = providerRequiredScope(provider);
	return required !== undefined && scope !== undefined && !scope.split(" ").includes(required);
}
