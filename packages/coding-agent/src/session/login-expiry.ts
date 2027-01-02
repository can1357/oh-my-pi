/**
 * When an OAuth login with a fixed lifetime (KDL `grant-ttl-ms`) ends and the
 * user has to sign in again. Shared by `omp usage` and the TUI's daily warning.
 */
import { authPolicyFor, loginIdForScope, providerDisplayName } from "@oh-my-pi/pi-catalog/compat/auth";
import { formatDuration } from "@oh-my-pi/pi-utils";
import type { UsageAccountIdentity } from "../slash-commands/helpers/usage-accounts";
import { noticeAccountLabel } from "./reset-expiry";

const DAY_MS = 24 * 3_600_000;
/** The TUI warns once in each of a login's last this many days. */
const NOTICE_DAYS = 3;

export interface LoginDeadline {
	/** Epoch ms from which the login stops working. */
	endsAtMs: number;
	/** The access token outlasts the grant, so its expiry is the deadline. */
	tokenBound: boolean;
	/** The server stated the grant's end at login; otherwise it is estimated from the login time. */
	stated: boolean;
}

/**
 * Deadline of an OAuth login; undefined when its provider's grants have no
 * fixed lifetime or no date is known. The grant ends when the server said at
 * login, else its lifetime after the login. The current access token keeps
 * working past the grant's end, so whichever lasts longer sets the deadline:
 * for a long-lived login, the token's own expiry a year out.
 */
export function loginDeadline(account: UsageAccountIdentity): LoginDeadline | undefined {
	const grantTtlMs = authPolicyFor(account.provider)?.grantTtlMs;
	if (grantTtlMs === undefined || account.type !== "oauth") return undefined;
	const grantEnd = account.refreshExpires ?? (account.authorizedAt ? account.authorizedAt + grantTtlMs : undefined);
	if (grantEnd === undefined) return undefined;
	const endsAtMs = Math.max(grantEnd, account.expires ?? 0);
	return { endsAtMs, tokenBound: endsAtMs > grantEnd, stated: account.refreshExpires !== undefined };
}

/**
 * Warnings for logins in their last {@link NOTICE_DAYS} days. Each login is
 * offered under a key of account and days left, so a `claim` that accepts each
 * key once warns once per remaining day.
 */
export function claimLoginExpiryNotices(
	accounts: readonly UsageAccountIdentity[],
	nowMs: number,
	claim: (key: string, expiresAtMs: number) => boolean,
): string[] {
	const notices: string[] = [];
	for (const account of accounts) {
		const deadline = loginDeadline(account);
		if (!deadline) continue;
		const remainingMs = deadline.endsAtMs - nowMs;
		const daysLeft = Math.ceil(remainingMs / DAY_MS);
		if (daysLeft < 1 || daysLeft > NOTICE_DAYS) continue;
		const identity = `${account.accountId ?? account.email ?? ""}|${account.orgId ?? ""}`;
		const key = `login-expiry|${account.provider}|${identity}|${daysLeft}`;
		// A last token refresh can push the deadline back by hours; the claim must outlive that.
		if (!claim(key, deadline.endsAtMs + DAY_MS)) continue;
		const label = noticeAccountLabel(account);
		const login = `${providerDisplayName(account.provider)} login${label ? ` for ${label}` : ""}`;
		const command = `/login ${loginIdForScope(account.provider, account.scope)}`;
		notices.push(`${login} expires in ${formatDuration(remainingMs)}. Run ${command} to renew it.`);
	}
	return notices;
}
