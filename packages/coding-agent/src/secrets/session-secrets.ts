import type { RichTextAtom } from "@oh-my-pi/pi-wire";
import { logger } from "@oh-my-pi/pi-utils";
import { collectSecretIdsFromRichText } from "../atoms/transform";
import { readSkillPromptDetails, SKILL_PROMPT_MESSAGE_TYPE } from "../session/messages";
import type { Settings } from "../config/settings";
import type { SessionEntry } from "../session/session-entries";
import { buildSecretObfuscator, getSecretPlaceholderKey } from "./index";
import { SECRET_ID_RE } from "./id";
import { FoundSecretValues, type NamedSecretEntry, SecretObfuscator } from "./obfuscator";
import { cfgSecretsEnabled, isSecretsPasteEnabled, isSecretsScannerEnabled } from "./settings";
import { UserSecretStore } from "./store";

/** A session's authorized values, independent of all other sessions using the same store. */
export class SessionSecrets {
	#current: SecretObfuscator | undefined;
	/** The values secret patterns found in this session; kept while its obfuscator is replaced. */
	#found: FoundSecretValues;
	#store: Promise<UserSecretStore> | undefined;
	#closed = false;
	#ephemeralIndex = 0;
	#pending = Promise.resolve();

	constructor(
		readonly settings: Settings,
		readonly agentDir: string,
		readonly cwd: () => string,
		readonly keyDir?: string,
		initial?: SecretObfuscator,
	) {
		this.#found = initial?.foundValues ?? new FoundSecretValues();
		this.#current = initial;
	}

	get #obfuscator(): SecretObfuscator | undefined {
		return this.#current;
	}

	set #obfuscator(obfuscator: SecretObfuscator | undefined) {
		this.#current = obfuscator;
		obfuscator?.shareFoundValues(this.#found);
	}

	/** {@link SecretObfuscator.setRecordingFoundValues} for the active registry and every one that replaces it. */
	setRecordingFoundValues(enabled: boolean): void {
		if (this.#current) this.#current.setRecordingFoundValues(enabled);
		else {
			this.#found.recording = enabled;
			if (!enabled) this.#found.clear();
		}
	}

	/** The values found in the active transcript, for {@link restore} when a session switch rolls back. */
	get foundValues(): FoundSecretValues {
		return this.#found;
	}

	/** The registry for the active transcript; its values never go over the session mirror. */
	get obfuscator(): SecretObfuscator | undefined {
		return this.#obfuscator;
	}

	/** Open the local vault on demand, sharing its connection across this session's UI and prompt paths. */
	get store(): Promise<UserSecretStore> {
		if (this.#closed) throw new Error("This session is closed");
		return (this.#store ??= UserSecretStore.open(this.agentDir).catch(error => {
			this.#store = undefined;
			throw error;
		}));
	}

	/**
	 * Build a new transcript's registry using only its authorized references and explicit parent grants. The values
	 * found so far stay known when the transcript `continues` the active session, whose jobs may still run, and are
	 * dropped otherwise.
	 */
	async load(
		branch: readonly SessionEntry[],
		inherited: readonly NamedSecretEntry[] = [],
		{ continues = false }: { continues?: boolean } = {},
	): Promise<void> {
		await this.#serialize(async () => {
			const restore = (obfuscator: SecretObfuscator | undefined): void =>
				this.restore(obfuscator, continues ? this.#found : new FoundSecretValues());
			const named = new Map(inherited.map(entry => [entry.id, entry]));
			if (!this.enabled) {
				// As `reconfigure` does when switched off: placeholders already handed out keep resolving,
				// nothing new is obfuscated, and no references are read from the branch.
				if (named.size === 0) {
					restore(undefined);
					return;
				}
				const obfuscator = await this.#build([...named.values()]);
				obfuscator?.setObfuscating(false);
				restore(obfuscator);
				return;
			}
			const ids = new Set<string>();
			for (const entry of branch) {
				if (entry.type === "message" && entry.message.role === "user" && entry.message.richText) {
					for (const id of collectSecretIdsFromRichText(entry.message.richText)) if (!named.has(id)) ids.add(id);
				} else if (
					entry.type === "custom_message" &&
					entry.customType === SKILL_PROMPT_MESSAGE_TYPE &&
					entry.attribution === "user"
				) {
					const details = readSkillPromptDetails(entry.details);
					if (!details) continue;
					for (const rich of [details.richText, details.argsRichText]) {
						if (!rich) continue;
						for (const id of collectSecretIdsFromRichText(rich)) if (!named.has(id)) ids.add(id);
					}
				}
			}
			if (ids.size > 0) {
				try {
					const store = await this.store;
					for (const id of ids) {
						const value = store.get(id);
						if (value !== undefined) named.set(id, { id, value, ephemeral: false });
					}
				} catch {
					logger.warn("Saved secrets could not be opened for this session");
				}
			}
			restore(await this.#build([...named.values()]));
		});
	}

	/** Preserve the departing scope only if a session switch rolls back. */
	restore(obfuscator: SecretObfuscator | undefined, found: FoundSecretValues = this.#found): void {
		if (this.#closed) return;
		const { recording } = this.#found;
		this.#found = found;
		this.#obfuscator = obfuscator;
		// The watch may have been switched while the other values were in use.
		this.setRecordingFoundValues(recording);
		this.#ephemeralIndex = 0;
		for (const entry of obfuscator?.getNamedSecrets() ?? []) {
			this.#ephemeralIndex = Math.max(this.#ephemeralIndex, entry.n ?? 0);
		}
	}

	/** Rebuild scanner policy without changing the user-authorized set. */
	async reconfigure(): Promise<void> {
		await this.#serialize(async () => {
			if (!this.enabled) {
				this.#obfuscator?.setObfuscating(false);
				return;
			}
			this.#obfuscator = await this.#build(this.#obfuscator?.getNamedSecrets() ?? []);
		});
	}

	/** Whether new user-provided references can be introduced into the active session. */
	get enabled(): boolean {
		return isSecretsPasteEnabled(cfgSecretsEnabled.get(this.settings));
	}

	/** Register an explicit user grant without importing any other values from the local vault. */
	register(
		id: string,
		value: string,
		options?: { ephemeral?: boolean },
	): Promise<{ id: string; n?: number; placeholder: string }> {
		return this.#serialize(() => this.#register(id, value, options?.ephemeral === true));
	}

	async #register(
		id: string,
		value: string,
		ephemeral: boolean,
	): Promise<{ id: string; n?: number; placeholder: string }> {
		if (!this.enabled) throw new Error("Secret protection is disabled");
		const existing = this.atom(id);
		const n = ephemeral ? (existing?.n ?? ++this.#ephemeralIndex) : undefined;
		const entry = { id, value, ephemeral, n };
		const current = this.#obfuscator;
		if (!current?.obfuscates()) {
			const named = current?.getNamedSecrets().filter(secret => secret.id !== id) ?? [];
			named.push(entry);
			this.#obfuscator = await this.#build(named);
		} else if (current.getNamedSecrets().length === 0) {
			await getSecretPlaceholderKey(this.keyDir);
		}
		const obfuscator = this.#obfuscator;
		if (!obfuscator || this.#closed) throw new Error("Secret protection could not be initialized");
		const placeholder = obfuscator.registerNamedSecret(id, value, entry);
		return { id, n, placeholder };
	}

	/** A value-free reference to an active ID, if authorized. */
	atom(id: string): Extract<RichTextAtom, { type: "secret" }> | undefined {
		const info = this.#obfuscator?.describeNamedSecret(id);
		return info ? { type: "secret", id, n: info.n, ephemeral: info.ephemeral } : undefined;
	}

	/** Resolve an explicit mention against this session first, decrypting just that row on a miss. */
	async activate(id: string): Promise<Extract<RichTextAtom, { type: "secret" }> | undefined> {
		if (!this.enabled || !SECRET_ID_RE.test(id)) return undefined;
		const registered = this.atom(id);
		if (registered) return registered;
		return this.#serialize(async () => {
			const existing = this.atom(id);
			if (existing) return existing;
			const value = (await this.store).get(id);
			if (value === undefined) return undefined;
			await this.#register(id, value, false);
			return this.atom(id);
		});
	}

	/** Close the lazily opened connection, even if opening was still in flight. */
	dispose(): void {
		if (this.#closed) return;
		this.#closed = true;
		this.#obfuscator = undefined;
		void this.#store?.then(
			store => store.close(),
			() => {},
		);
		this.#store = undefined;
	}

	async #build(namedSecrets: readonly NamedSecretEntry[]): Promise<SecretObfuscator | undefined> {
		return buildSecretObfuscator({
			cwd: this.cwd(),
			agentDir: this.agentDir,
			keyDir: this.keyDir,
			includeScanner: isSecretsScannerEnabled(cfgSecretsEnabled.get(this.settings)),
			namedSecrets,
		});
	}

	#serialize<T>(operation: () => Promise<T>): Promise<T> {
		const result = this.#pending.then(() => {
			if (this.#closed) throw new Error("This session is closed");
			return operation();
		});
		this.#pending = result.then(
			() => {},
			() => {},
		);
		return result;
	}
}
