/**
 * Scoped auth-gateway clients.
 *
 * A holder of the gateway token may call every served model, and recovery may
 * serve it from any broker credential. A scoped client authenticates with its
 * own bearer, configured only as a SHA-256 digest, and is limited to:
 *
 * - `models`: the served models it may call, as exact `provider/id` grants or
 *   `provider/*`. Absent allows every served model; `[]` allows none. A route
 *   that names no model (`/v1/spotlight`) needs the whole provider: `models`
 *   absent or granting `provider/*`.
 * - `accounts`: per provider, the broker OAuth accounts (identity keys, as in
 *   account pools) its requests may use. A listed provider never falls back to
 *   a sibling account or an API key; an empty list allows no account. When
 *   present, it is also a provider allow-list: a provider it omits is refused,
 *   so a binding can never be bypassed through another provider's accounts.
 * - `budgets`: dollars it may spend per rolling window, counted from the cost
 *   each settled request reports. Once one is used up, every request that can
 *   spend (every `POST`) is refused with a 429 until enough spend ages out.
 *   Nothing is reserved ahead: requests admitted while a budget had room
 *   finish and count. Spend is kept per client name in a
 *   {@link ClientSpendLedger}, so neither a new token, an edited limit nor a
 *   restart refills a budget.
 *
 * Chat routes drop a client's attribution, billing and transport options,
 * upstream headers included (the `gateway` tier in `caller-options.ts`). The
 * unscoped gateway token keeps them.
 *
 * Account binding reuses `AuthStorage.sessions.restrict`. Each admitted
 * version of a client (its token, models and accounts) resolves a bound
 * provider's credentials under a session id of its own, restricted before the
 * token is admitted. A reload that changes any of them admits a new version
 * under a new session; requests the old version admitted keep resolving under
 * the old restriction until they finish, and only then is it lifted. A
 * version's requests share that session's account pin.
 */
import { isRecord, logger } from "@oh-my-pi/pi-utils";
import type { SessionRestrictionLease, SessionsApi } from "../auth/types";
import type { Api, Model } from "../types";
import { ClientSpendLedger, MAX_BUDGET_WINDOW_MS } from "./spend-ledger";

/** A spend limit: `usd` dollars per rolling `window` (`"90m"`, `"5h"`, `"7d"`; at most `"31d"`). */
export interface AuthGatewayBudget {
	usd: number;
	window: string;
}

/** A budget with what was spent inside its window and, while used up, when it frees. */
export interface AuthGatewayBudgetState extends AuthGatewayBudget {
	spentUsd: number;
	freesAt?: string;
}

/** One scoped client. */
export interface AuthGatewayClient {
	/** Operator-chosen name, logged with the client's requests. */
	name: string;
	/** Hex SHA-256 digest of the client's bearer token. */
	tokenSha256: string;
	/** `provider/id` or `provider/*` grants; absent allows every served model, `[]` none. */
	models?: readonly string[];
	/** Provider id → OAuth identity keys the client's requests to that provider may use. */
	accounts?: Readonly<Record<string, readonly string[]>>;
	/** Spend limits; absent meters nothing. */
	budgets?: readonly AuthGatewayBudget[];
}

/** An admitted scoped client, as the gateway's routes see it. */
export interface AuthGatewayClientScope {
	readonly name: string;
	/** False when the client may call every served model. */
	readonly limitsModels: boolean;
	/** Whether the client may call `model`. */
	allows(model: Model<Api>): boolean;
	/**
	 * Whether the client may use `provider` through a route that names no model:
	 * every model of the provider is granted (`models` absent or `provider/*`)
	 * and, when `accounts` is given, the provider is bound.
	 */
	allowsProvider(provider: string): boolean;
	/**
	 * Session id the client's credential lookups for `provider` resolve under:
	 * its own restricted session when `accounts` lists the provider, otherwise
	 * the request's `sessionId`. Throws for a provider `accounts` omits, and for
	 * a bound provider once the restriction is lifted, so a lookup can never
	 * resolve unrestricted on the client's behalf.
	 */
	credentialSessionId(provider: string, sessionId: string): string;
	/**
	 * Hold the client's account restriction while a request uses it; call the
	 * returned release once the request can no longer resolve a credential. A
	 * reload that retires the client lifts the restriction only after every
	 * hold is released. Take the first hold in the same tick as
	 * `authenticate`, before a reload can retire the client.
	 */
	retain(): () => void;
	/** Whether the client has budgets, which work that settles outside a request cannot be counted against. */
	readonly budgeted?: boolean;
	/** Why the client may not start paid work now, when a budget is used up. */
	budgetRefusal?(): { message: string; retryAfterSeconds: number } | undefined;
	/** Count `usd` a settled request cost against the client's budgets. */
	recordSpend?(usd: number): void;
}

const CLIENT_FIELDS: Record<string, true> = { tokenSha256: true, models: true, accounts: true, budgets: true };
const WINDOW_UNIT_MS: Record<string, number> = { m: 60_000, h: 3_600_000, d: 86_400_000 };
const SHA256_HEX = /^[0-9a-f]{64}$/i;
// C0 controls and DEL: a name is logged verbatim.
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/;

function invalid(where: string, problem: string): Error {
	return new Error(`Invalid auth-gateway clients: ${where}: ${problem}`);
}

/**
 * Parse a clients file: a JSON object mapping each client name to
 * `{ tokenSha256, models?, accounts?, budgets? }`. Any malformed entry or unknown field
 * rejects the whole file, since a misspelled `models` would otherwise allow
 * every model. Errors name the offending field, never its value.
 */
export function parseAuthGatewayClients(text: string): AuthGatewayClient[] {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		throw new Error("Invalid auth-gateway clients: not valid JSON");
	}
	if (!isRecord(value)) {
		throw new Error("Invalid auth-gateway clients: expected an object mapping each client name to its entry");
	}
	const clients: AuthGatewayClient[] = [];
	for (const [name, entry] of Object.entries(value)) {
		if (!isRecord(entry)) throw invalid(name, "expected an object");
		for (const field of Object.keys(entry)) {
			if (!Object.hasOwn(CLIENT_FIELDS, field)) throw invalid(name, `unknown field "${field}"`);
		}
		const { tokenSha256, models, accounts, budgets } = entry;
		if (typeof tokenSha256 !== "string") throw invalid(`${name}.tokenSha256`, "expected a hex SHA-256 digest");
		const client: AuthGatewayClient = { name, tokenSha256 };
		if (models !== undefined) {
			if (!Array.isArray(models) || !models.every((grant): grant is string => typeof grant === "string")) {
				throw invalid(`${name}.models`, 'expected a list of "provider/id" or "provider/*" grants');
			}
			client.models = models;
		}
		if (accounts !== undefined) {
			if (!isRecord(accounts))
				throw invalid(`${name}.accounts`, "expected an object mapping provider to identity keys");
			// Null prototype: a provider named `__proto__` stays an own entry.
			const pools: Record<string, readonly string[]> = Object.create(null);
			for (const [provider, keys] of Object.entries(accounts)) {
				if (!Array.isArray(keys) || !keys.every((key): key is string => typeof key === "string")) {
					throw invalid(`${name}.accounts.${provider}`, "expected a list of OAuth identity keys");
				}
				pools[provider] = keys;
			}
			client.accounts = pools;
		}
		if (budgets !== undefined) {
			const isBudget = (budget: unknown): budget is AuthGatewayBudget =>
				isRecord(budget) &&
				typeof budget.usd === "number" &&
				typeof budget.window === "string" &&
				Object.keys(budget).length === 2;
			if (!Array.isArray(budgets) || !budgets.every(isBudget)) {
				throw invalid(`${name}.budgets`, 'expected a list of { "usd": <dollars>, "window": "5h" }');
			}
			client.budgets = budgets;
		}
		clients.push(client);
	}
	// Validate every entry here too, so a bad file fails where it is read.
	compileClients(clients);
	return clients;
}

/** Hex SHA-256 digest of a bearer token, as `tokenSha256` records it. */
export function hashAuthGatewayToken(token: string): string {
	return new Bun.CryptoHasher("sha256").update(token).digest("hex");
}

type RestrictionSessions = Pick<SessionsApi, "restrict" | "unrestrict">;

/** A validated client: its model grants and budgets compiled, its accounts restricted while it is admitted or still serving. */
class ClientScope implements AuthGatewayClientScope {
	readonly name: string;
	readonly tokenSha256: string;
	readonly limitsModels: boolean;
	/** Equal for the same entry read again, so a reload that leaves it unchanged keeps the scope and its pin. */
	readonly policy: string;
	/** Exact `provider/id` grants. */
	readonly #models = new Set<string>();
	/** Providers granted with `provider/*`. */
	readonly #providers = new Set<string>();
	readonly #accounts = new Map<string, readonly string[]>();
	/** Whether `models` was given; absent allows every served model `accounts` permits. */
	readonly #grantsModels: boolean;
	/** Whether `accounts` was given, which makes it a provider allow-list too. */
	readonly #bindsAccounts: boolean;
	readonly #budgets: Array<{ budget: AuthGatewayBudget; windowMs: number; limitNanos: number }>;
	readonly #sessionId = crypto.randomUUID();
	#leases: Array<[provider: string, lease: SessionRestrictionLease]> = [];
	#sessions: RestrictionSessions | undefined;
	/** Set once admitted, for a client with budgets. */
	#ledger: ClientSpendLedger | undefined;
	#holds = 0;
	#retired = false;
	#released = false;

	constructor(client: AuthGatewayClient) {
		const { name } = client;
		if (typeof name !== "string" || name.length === 0 || CONTROL_CHARACTER.test(name)) {
			throw new Error("Invalid auth-gateway clients: a client name must be non-empty text");
		}
		if (!SHA256_HEX.test(client.tokenSha256)) throw invalid(`${name}.tokenSha256`, "expected 64 hex digits");
		this.name = name;
		this.tokenSha256 = client.tokenSha256.toLowerCase();
		this.#grantsModels = client.models !== undefined;
		this.#bindsAccounts = client.accounts !== undefined;
		this.limitsModels = this.#grantsModels || this.#bindsAccounts;
		for (const grant of client.models ?? []) {
			const slash = grant.indexOf("/");
			const provider = grant.slice(0, slash);
			const id = grant.slice(slash + 1);
			if (
				slash <= 0 ||
				id.length === 0 ||
				provider.trim() !== provider ||
				id.trim() !== id ||
				(id.includes("*") && id !== "*")
			) {
				throw invalid(`${name}.models`, 'each grant must be "provider/id" or "provider/*"');
			}
			if (id === "*") this.#providers.add(provider);
			else this.#models.add(grant);
		}
		for (const [provider, keys] of Object.entries(client.accounts ?? {})) {
			// A provider id that matches no request would leave that provider unbound, so it must be exact.
			if (provider.length === 0 || provider.trim() !== provider) {
				throw invalid(`${name}.accounts`, "a provider id must be non-empty with no surrounding whitespace");
			}
			if (!keys.every(key => key.length > 0 && key.trim() === key)) {
				throw invalid(`${name}.accounts`, 'expected identity keys such as "email:you@example.com|org:<org-id>"');
			}
			this.#accounts.set(provider, keys);
		}
		if (this.#bindsAccounts) {
			// A grant `accounts` cannot serve is a typo or a misunderstanding; refusing it at load beats a silent 404.
			const granted = [...this.#providers, ...Array.from(this.#models, grant => grant.slice(0, grant.indexOf("/")))];
			const unbound = granted.find(provider => !this.#accounts.has(provider));
			if (unbound !== undefined) {
				throw invalid(`${name}.models`, `grants provider "${unbound}", which "accounts" does not list`);
			}
		}
		this.#budgets = (client.budgets ?? []).map(budget => {
			const window = /^([1-9][0-9]*)([mhd])$/.exec(budget.window);
			const windowMs = window ? Number(window[1]) * WINDOW_UNIT_MS[window[2]] : Number.NaN;
			// Whole nanodollars, so ten $0.01 requests meet a $0.10 limit exactly.
			const limitNanos = Math.round(budget.usd * 1e9);
			if (!(Number.isSafeInteger(limitNanos) && limitNanos > 0 && windowMs <= MAX_BUDGET_WINDOW_MS)) {
				throw invalid(
					`${name}.budgets`,
					'each needs "usd" of at least $0.000000001 and a "window" such as "5h" or "7d", at most "31d"',
				);
			}
			return { budget, windowMs, limitNanos };
		});
		this.policy = JSON.stringify([
			name,
			this.tokenSha256,
			client.models ?? null,
			client.accounts ?? null,
			client.budgets ?? null,
		]);
	}

	get budgeted(): boolean {
		return this.#budgets.length > 0;
	}

	allows(model: Model<Api>): boolean {
		if (this.#bindsAccounts && !this.#accounts.has(model.provider)) return false;
		if (!this.#grantsModels) return true;
		return this.#providers.has(model.provider) || this.#models.has(`${model.provider}/${model.id}`);
	}

	allowsProvider(provider: string): boolean {
		if (this.#bindsAccounts && !this.#accounts.has(provider)) return false;
		return !this.#grantsModels || this.#providers.has(provider);
	}

	credentialSessionId(provider: string, sessionId: string): string {
		if (!this.#bindsAccounts) return sessionId;
		if (!this.#accounts.has(provider)) {
			throw new Error(`auth-gateway client ${this.name} is not bound to provider ${provider}`);
		}
		if (this.#released) throw new Error(`auth-gateway client ${this.name} was retired`);
		return this.#sessionId;
	}

	retain(): () => void {
		this.#holds++;
		let held = true;
		return () => {
			if (!held) return;
			held = false;
			this.#holds--;
			this.#releaseIfDone();
		};
	}

	budgetRefusal(): { message: string; retryAfterSeconds: number } | undefined {
		const now = Date.now();
		let refusing: { budget: AuthGatewayBudget; freesAt: number } | undefined;
		for (const budget of this.#budgets) {
			const { freesAt } = this.#usage(budget, now);
			if (freesAt !== undefined && !(refusing && refusing.freesAt >= freesAt)) {
				refusing = { budget: budget.budget, freesAt };
			}
		}
		if (!refusing) return undefined;
		const { usd, window } = refusing.budget;
		return {
			message: `Client ${this.name} has used up its budget of $${usd} per ${window}; it frees at ${new Date(refusing.freesAt).toISOString()}`,
			retryAfterSeconds: Math.max(1, Math.ceil((refusing.freesAt - now) / 1000)),
		};
	}

	recordSpend(usd: number): void {
		const nanos = Math.round(usd * 1e9);
		if (!this.#ledger || !(nanos > 0)) return;
		const now = Date.now();
		// The answer already went out: a ledger failure must neither fail it nor stop its usage report, only show.
		let wasUsedUp: boolean[];
		try {
			wasUsedUp = this.#budgets.map(budget => this.#usage(budget, now).freesAt !== undefined);
			this.#ledger.record(this.name, nanos, now);
		} catch (error) {
			logger.error("auth-gateway client spend not recorded", { client: this.name, usd, error: String(error) });
			return;
		}
		try {
			this.#budgets.forEach((budget, index) => {
				const { spent, freesAt } = this.#usage(budget, now);
				if (wasUsedUp[index] || freesAt === undefined) return;
				logger.warn("auth-gateway client budget used up", {
					client: this.name,
					budget: `$${budget.budget.usd} per ${budget.budget.window}`,
					spentUsd: spent / 1e9,
					freesAt: new Date(freesAt).toISOString(),
				});
			});
		} catch (error) {
			logger.error("auth-gateway client budget state unreadable", { client: this.name, error: String(error) });
		}
	}

	/** Each budget with its spend and, while used up, when it frees. */
	budgetStates(): AuthGatewayBudgetState[] {
		const now = Date.now();
		return this.#budgets.map(budget => {
			const { spent, freesAt } = this.#usage(budget, now);
			return {
				...budget.budget,
				spentUsd: spent / 1e9,
				...(freesAt !== undefined && { freesAt: new Date(freesAt).toISOString() }),
			};
		});
	}

	/** Restrict this scope's session to its accounts, and meter its budgets into `ledger`. */
	restrict(sessions: RestrictionSessions, ledger: ClientSpendLedger): void {
		this.#sessions = sessions;
		if (this.budgeted) this.#ledger = ledger;
		for (const [provider, keys] of this.#accounts) {
			this.#leases.push([provider, sessions.restrict(provider, this.#sessionId, keys)]);
		}
	}

	/**
	 * Nanodollars spent in `budget`'s window ending `now` and, once that meets
	 * the limit, when enough of it (oldest first) ages out to bring it under.
	 */
	#usage(
		{ windowMs, limitNanos }: { windowMs: number; limitNanos: number },
		now: number,
	): { spent: number; freesAt?: number } {
		const since = now - windowMs;
		const spent = this.#ledger?.spent(this.name, since) ?? 0;
		if (spent < limitNanos) return { spent };
		let left = spent;
		let freesAt = now;
		for (const entry of this.#ledger?.since(this.name, since) ?? []) {
			left -= entry.nanos;
			freesAt = entry.at + windowMs;
			if (left < limitNanos) break;
		}
		return { spent, freesAt };
	}

	/** No longer admitted: lift the restriction once the last request holding it is done. */
	retire(): void {
		this.#retired = true;
		this.#releaseIfDone();
	}

	#releaseIfDone(): void {
		if (!this.#retired || this.#holds > 0) return;
		this.#released = true;
		for (const [provider, lease] of this.#leases) this.#sessions?.unrestrict(provider, this.#sessionId, lease);
		this.#leases = [];
	}
}

/** Validate `clients` as one table and compile it, keyed by token digest. */
function compileClients(clients: readonly AuthGatewayClient[]): Map<string, ClientScope> {
	const compiled = new Map<string, ClientScope>();
	const names = new Set<string>();
	for (const client of clients) {
		const scope = new ClientScope(client);
		if (names.has(scope.name)) throw invalid(scope.name, "duplicate client name");
		if (compiled.has(scope.tokenSha256)) throw invalid(scope.name, "another client has the same tokenSha256");
		names.add(scope.name);
		compiled.set(scope.tokenSha256, scope);
	}
	return compiled;
}

/**
 * The scoped clients one gateway admits, looked up by the digest of the
 * presented bearer.
 */
export class AuthGatewayClientTable {
	readonly #sessions: RestrictionSessions;
	/** Digests of the gateway's own tokens, which no client may claim. */
	readonly #reserved: ReadonlySet<string>;
	readonly #ledger: ClientSpendLedger;
	#byDigest = new Map<string, ClientScope>();
	#closed = false;

	/** `spendLedger` is the SQLite file budgeted clients' spend is kept in; default `:memory:`. */
	constructor(sessions: RestrictionSessions, gatewayTokens: Iterable<string>, spendLedger = ":memory:") {
		this.#sessions = sessions;
		this.#reserved = new Set(Array.from(gatewayTokens, hashAuthGatewayToken));
		this.#ledger = new ClientSpendLedger(spendLedger);
	}

	/**
	 * Replace the admitted clients. An invalid table throws and changes
	 * nothing. An unchanged client keeps its scope; a new or changed one is
	 * restricted before its token is admitted; the scopes left out are retired.
	 * Ignored once the table is closed.
	 */
	set(clients: readonly AuthGatewayClient[]): void {
		if (this.#closed) return;
		const next = compileClients(clients);
		for (const scope of next.values()) {
			if (this.#reserved.has(scope.tokenSha256)) {
				throw invalid(scope.name, "tokenSha256 is the gateway token's digest; give the client its own token");
			}
		}
		// Opened before any client is admitted, so a ledger that cannot be opened changes nothing.
		if (Array.from(next.values()).some(scope => scope.budgeted)) this.#ledger.open();
		for (const [digest, scope] of next) {
			const current = this.#byDigest.get(digest);
			if (current?.policy === scope.policy) next.set(digest, current);
			else scope.restrict(this.#sessions, this.#ledger);
		}
		const previous = this.#byDigest;
		this.#byDigest = next;
		for (const [digest, scope] of previous) {
			if (next.get(digest) !== scope) scope.retire();
		}
	}

	/** The client `token` authenticates, if any. */
	authenticate(token: string): AuthGatewayClientScope | undefined {
		return this.#byDigest.get(hashAuthGatewayToken(token));
	}

	/** Each admitted client's budgets by client name: only `name`'s when given. */
	budgetStates(name?: string): Record<string, AuthGatewayBudgetState[]> {
		const scopes = Array.from(this.#byDigest.values()).filter(scope => name === undefined || scope.name === name);
		return Object.fromEntries(scopes.map(scope => [scope.name, scope.budgetStates()]));
	}

	/** Admit no more clients, retire every scope and close the spend ledger. */
	close(): void {
		this.#closed = true;
		for (const scope of this.#byDigest.values()) scope.retire();
		this.#byDigest = new Map();
		this.#ledger.close();
	}
}
