/**
 * Typed accessors over the compiled auth stratum (`rules/auth/*.kdl`): per
 * provider display metadata, env-var fallbacks and the declarative login /
 * refresh flow that `@oh-my-pi/pi-ai`'s registry engines interpret.
 */
import rules from "./rules.json";
import type { CompiledAuthProvider } from "./types";

const providers = rules.auth.providers as readonly CompiledAuthProvider[];
const byId: Partial<Record<string, CompiledAuthProvider>> = Object.create(null);
for (const provider of providers) byId[provider.id] = provider;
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
 * The `/login` id that mints a credential stored under `provider` with these
 * granted scopes (space-separated): a `store-as` sibling whose login requests
 * exactly them, else `provider` itself.
 */
export function loginIdForScope(provider: string, scope: string | undefined): string {
	if (scope === undefined) return provider;
	const granted = new Set(scope.split(" "));
	const sibling = providers.find(
		({ storeAs, login }) =>
			storeAs === provider &&
			login?.kind === "oauth-code" &&
			login.scopes.length === granted.size &&
			login.scopes.every(requested => granted.has(requested)),
	);
	return sibling?.id ?? provider;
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

export type ProviderNames = ReadonlyMap<string, string>;
let activeNames: (() => ProviderNames | undefined) | undefined;

/** Bind the active UI's names, not those of every registry created in the process. */
export function useProviderNames(names: () => ProviderNames | undefined): Disposable {
	const previous = activeNames;
	activeNames = names;
	return {
		[Symbol.dispose]() {
			if (activeNames === names) activeNames = previous;
		},
	};
}

/** A new snapshot invalidates cached picker labels and search text. */
export function providerNames(): ProviderNames | undefined {
	return activeNames?.();
}

/** Display only: configured label, connected name, sign-in name, then the exact id. */
export function providerDisplayName(provider: string): string {
	const entry = byId[provider];
	return providerNames()?.get(provider) ?? entry?.connectedName ?? entry?.name ?? provider;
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
 * Whether a `provider` login granted `scope` leaves the provider off: it
 * declares a `required-scope` the grant lacks. An unknown grant (`scope`
 * undefined) is not off.
 */
export function providerAccessOff(provider: string, scope: string | undefined): boolean {
	const required = providerRequiredScope(provider);
	return required !== undefined && scope !== undefined && !scope.split(" ").includes(required);
}
