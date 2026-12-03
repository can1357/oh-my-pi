import { expect, spyOn, test } from "bun:test";
import { CredentialCipher } from "@oh-my-pi/pi-ai/auth/credential-cipher";
import { TempDir } from "@oh-my-pi/pi-utils";
import { parseMentionQuery, SecretsMentionSource } from "../src/autocomplete/mentions";
import { createPromptActionAutocompleteProvider } from "../src/autocomplete/prompt-actions";
import { KeybindingsManager } from "../src/config/keybindings/keybindings";
import { type StoredSecretMeta, UserSecretStore } from "../src/secrets/store";

const scope = "@s:";
const noAction = () => {};

test("lists only saved IDs and refreshes the secret scope after a rename", async () => {
	using directory = TempDir.createSync("@omp-mentions-secrets-");
	const cipher = new CredentialCipher(Buffer.alloc(32, 1));
	const opened = spyOn(cipher, "open");
	const store = await UserSecretStore.open(directory.path(), { cipher });
	try {
		const value = "synthetic-value-not-for-the-picker";
		store.set("demo-key", value);
		const provider = createPromptActionAutocompleteProvider({
			commands: [],
			basePath: directory.path(),
			secrets: { isEnabled: () => true, listPersisted: async () => store.listMeta() },
			keybindings: KeybindingsManager.inMemory(),
			copyCurrentLine: noAction,
			copyPrompt: noAction,
			undo: noAction,
			moveCursorToMessageEnd: noAction,
			moveCursorToMessageStart: noAction,
			moveCursorToLineStart: noAction,
			moveCursorToLineEnd: noAction,
		});
		const list = () => provider.getMentionSuggestions([scope], 0, scope.length);
		const before = await list();
		expect(before?.mention.scope).toBe("secrets");
		expect(before?.items.map(item => item.insertText)).toEqual(["@s:demo-key"]);
		expect(before?.items[0]).toMatchObject({
			label: "demo-key",
			description: "saved secret",
			secretAtom: { type: "secret", id: "demo-key" },
		});
		const typed = "see (@S:DEM";
		const forced = await provider.getForceFileSuggestions([typed], 0, typed.length);
		expect(forced?.items.map(item => item.value)).toEqual(["@s:demo-key"]);

		store.rename("demo-key", "renamed-key");
		provider.invalidateSecrets();
		expect(provider.trySyncMentionCompletion([scope], 0, scope.length)?.items).toEqual([]);
		const after = await list();
		expect(after?.items.map(item => item.insertText)).toEqual(["@s:renamed-key"]);
		expect(JSON.stringify([before, after])).not.toContain(value);
		expect(opened).not.toHaveBeenCalled();
	} finally {
		store.close();
		opened.mockRestore();
	}
});

test("exposes session-only references in the explicit secret scope and hides them when disabled", () => {
	let enabled = true;
	const source = new SecretsMentionSource({
		isEnabled: () => enabled,
		listPersisted: async () => [],
		listSessionEphemeral: () => [{ id: "paste-123", n: 17 }],
	});
	const explicit = parseMentionQuery("@s:paste")!;
	const row = source.querySync(explicit).items[0];
	expect(row).toMatchObject({
		insertText: "@s:paste-123",
		secretAtom: { type: "secret", id: "paste-123", ephemeral: true, n: 17 },
	});
	expect(row?.description).toMatch(/^session secret · .+ #17$/);
	expect(source.querySync(parseMentionQuery("@paste")!).items).toEqual([]);
	enabled = false;
	expect(source.querySync(explicit)).toMatchObject({ available: false, items: [] });
});

test("a metadata request started before invalidation cannot restore a removed ID", async () => {
	const first = Promise.withResolvers<readonly StoredSecretMeta[]>();
	const started = Promise.withResolvers<void>();
	let initial = true;
	const source = new SecretsMentionSource({
		isEnabled: () => true,
		listPersisted: async () => {
			if (!initial) return [{ id: "current", createdAt: 1, updatedAt: 2 }];
			initial = false;
			started.resolve();
			return first.promise;
		},
	});
	const query = parseMentionQuery(scope)!;
	const signal = new AbortController().signal;
	const obsolete = source.queryAsync(query, signal);
	await started.promise;
	source.invalidate();
	await source.queryAsync(query, signal);
	first.resolve([{ id: "removed", createdAt: 1, updatedAt: 1 }]);
	await obsolete;
	expect(source.querySync(query).items.map(item => item.insertText)).toEqual(["@s:current"]);
});
