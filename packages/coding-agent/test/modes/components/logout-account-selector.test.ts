import { afterAll, describe, expect, it, spyOn } from "bun:test";
import * as registry from "@oh-my-pi/pi-ai/registry";
import * as authRules from "@oh-my-pi/pi-catalog/compat/auth";
import type { LogoutAccount } from "@oh-my-pi/pi-coding-agent/modes/view-model/overlays/logout-account-selector";
import {
	AuthStorage,
	REMOTE_REFRESH_SENTINEL,
	type StoredAuthCredential,
} from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { logoutCredential, toLogoutAccounts } from "@oh-my-pi/pi-coding-agent/slash-commands/helpers/logout";
import { bubbleEvent, pathTo } from "@oh-my-pi/pi-tui/dispatch";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import type { TspPickerProps } from "@oh-my-pi/pi-wire";
import { LogoutAccountSelector } from "../../../src/ui/overlays/pickers/logout-account-selector";
import { findKind, mountOverlay } from "../../helpers/overlay-terminal";

const restoreTheme = currentTheme();
afterAll(() => setCurrentTheme(restoreTheme));

const PROVIDER = "anthropic";
const CONNECTIONS = "https://accounts.example.com/connections";
const DISCONNECT_LABEL = "Disconnect account at host";
const MANAGE_LABEL = "Manage connections";
const storedAccount = (id: number, email: string): StoredAuthCredential => ({
	id,
	provider: PROVIDER,
	disabledCause: null,
	credential: {
		type: "oauth",
		access: "synthetic-access",
		refresh: `synthetic-refresh-${id}`,
		expires: Date.now() + 60_000,
		email,
		accountId: `internal-account-${id}`,
	},
});

describe("logout account selector", () => {
	it("starts on the active stored account and selects that credential", () => {
		const rows = [storedAccount(11, "a@example.com"), storedAccount(12, "b@example.com")];
		const accounts = toLogoutAccounts(PROVIDER, rows, { activeIdentity: { accountId: "internal-account-12" } });
		const selected: number[] = [];
		const term = mountOverlay(
			() =>
				LogoutAccountSelector({
					provider: "Anthropic",
					accounts,
					onSelect: account => selected.push(account.credentialId),
					onOpenConnection: () => {},
					onCancel: () => {},
				}),
			{ columns: 100 },
		);
		try {
			const rendered = term.screen().join("\n");
			expect(rendered).toContain("b@example.com (active)");
			expect(rendered.indexOf("b@example.com")).toBeLessThan(rendered.indexOf("a@example.com"));
			term.press("enter");
		} finally {
			term.dispose();
		}

		expect(selected).toEqual([12]);
	});

	it("shows the connected email and routes both native actions and terminal shortcuts separately", () => {
		const policy = spyOn(authRules, "authPolicyFor").mockReturnValue({
			id: PROVIDER,
			name: "Example subscription",
			apiKeyFormat: "bearer",
			signOut: { hook: "example", label: DISCONNECT_LABEL },
			manageUrl: CONNECTIONS,
			manageLabel: MANAGE_LABEL,
		});
		let accounts: LogoutAccount[];
		try {
			accounts = toLogoutAccounts(PROVIDER, [storedAccount(77, "me@example.com")]);
		} finally {
			policy.mockRestore();
		}
		const actions: string[] = [];
		const links: string[] = [];
		const term = mountOverlay(() =>
			LogoutAccountSelector({
				provider: "Example subscription",
				accounts,
				onSelect: (account, action) => actions.push(`${account.credentialId}:${action}`),
				onOpenConnection: url => links.push(url),
				onCancel: () => {},
			}),
		);
		try {
			const rendered = term.screen().join("\n");
			for (const shown of [
				"me@example.com  Connected",
				"Sign out on this device",
				DISCONNECT_LABEL,
				MANAGE_LABEL,
				CONNECTIONS,
			]) {
				expect(rendered).toContain(shown);
			}
			expect(rendered).not.toMatch(/internal-account|77|oauth/i);
			term.press("enter");
			term.press("f5");
			term.press("f6");

			const layers = term.surface.layer();
			const picker = findKind(layers[0]!, "picker")!;
			const native = picker.props() as TspPickerProps;
			expect(native.items).toEqual([{ id: "77", label: "me@example.com", detail: "Connected" }]);
			expect(native.actions?.map(action => action.label)).toEqual([
				"Sign out on this device",
				DISCONNECT_LABEL,
				MANAGE_LABEL,
				"Close",
			]);
			const path = pathTo(layers, picker);
			for (const act of ["confirm", "disconnect", "manage"]) {
				bubbleEvent(path, { type: "action", key: "picker", act, mods: [] });
			}
		} finally {
			term.dispose();
		}

		expect(actions).toEqual(["77:sign-out-local", "77:disconnect", "77:sign-out-local", "77:disconnect"]);
		expect(links).toEqual([CONNECTIONS, CONNECTIONS]);
	});

	it("signs out locally without revoking, but disconnect attempts revocation before removing the account", async () => {
		const authStorage = await AuthStorage.create(":memory:");
		const revoked: string[] = [];
		const original = registry.getProviderDefinition;
		const provider = spyOn(registry, "getProviderDefinition").mockImplementation(id => {
			const definition = original(id);
			if (id !== PROVIDER || !definition) return definition;
			return {
				...definition,
				signOut: async credential => {
					revoked.push(credential.refresh);
					throw new Error("The host did not confirm revocation");
				},
			};
		});
		try {
			await authStorage.credentials.upsert(PROVIDER, storedAccount(1, "first@example.com").credential);
			await authStorage.credentials.upsert(PROVIDER, storedAccount(2, "second@example.com").credential);
			const rows = authStorage.credentials.list(PROVIDER);
			const first = rows.find(
				row => row.credential.type === "oauth" && row.credential.email === "first@example.com",
			)!;
			const second = rows.find(row => row.id !== first.id)!;
			const session = {
				modelRegistry: { authStorage, refreshProvider: async () => {} },
				sessionId: "logout-test",
				refreshScopedModels: async () => {},
			};

			expect(await logoutCredential(session, PROVIDER, first.id, "sign-out-local")).toMatchObject({ removed: true });
			expect(await logoutCredential(session, PROVIDER, first.id, "disconnect")).toEqual({ removed: false });
			expect(revoked).toEqual([]);
			expect(authStorage.credentials.list(PROVIDER).map(row => row.id)).toEqual([second.id]);

			expect(await logoutCredential(session, PROVIDER, second.id, "disconnect")).toEqual({
				removed: true,
				signOutError: "The host did not confirm revocation",
			});
			expect(revoked).toEqual(["synthetic-refresh-2"]);
			expect(authStorage.credentials.list(PROVIDER)).toEqual([]);
		} finally {
			provider.mockRestore();
			authStorage.close();
		}
	});

	it("omits broker-held Kilo rows, keeps Disconnect only for real UTS grants, and plain Sign out for legacy rows", () => {
		const kiloRow = (id: number, refresh: string, accountId: string): StoredAuthCredential => ({
			id,
			provider: "kilo",
			disabledCause: null,
			credential: {
				type: "oauth",
				access: "synthetic-access",
				refresh,
				expires: Date.now() + 60_000,
				accountId,
				email: "person@example.com",
			},
		});
		const accounts = toLogoutAccounts("kilo", [
			kiloRow(1, REMOTE_REFRESH_SENTINEL, "broker-user"),
			kiloRow(2, "rt-real", "real-user"),
			kiloRow(3, "", "legacy-user"),
		]);
		const byId = new Map(accounts.map(account => [account.credentialId, account]));
		// Broker-held rows are not actionable at all.
		expect(byId.has(1)).toBe(false);
		expect(byId.get(2)?.connection?.disconnectLabel).toBe("Disconnect Kilo Gateway");
		expect(byId.get(2)?.connection?.manage).toEqual({
			label: "Manage access",
			url: "https://uts.kiloapps.io/signin/apps",
		});
		// Legacy refresh-less rows get plain local Sign out: no connection.
		expect(byId.get(3)?.connection).toBeUndefined();
		expect(byId.get(3)?.label).toBe("person@example.com (legacy)");

		// The picker offers no Disconnect action for the legacy row.
		const legacyAccounts = toLogoutAccounts("kilo", [kiloRow(3, "", "legacy-user")]);
		const actions: string[] = [];
		const term = mountOverlay(
			() =>
				LogoutAccountSelector({
					provider: "Kilo Gateway",
					accounts: legacyAccounts,
					onSelect: (account, action) => actions.push(`${account.credentialId}:${action}`),
					onOpenConnection: () => {},
					onCancel: () => {},
				}),
			{ columns: 100 },
		);
		try {
			const layers = term.surface.layer();
			const picker = findKind(layers[0]!, "picker")!;
			const native = picker.props() as TspPickerProps;
			expect(native.actions?.map(action => action.label)).toEqual(["Sign out", "Close"]);
			term.press("enter");
		} finally {
			term.dispose();
		}
		expect(actions).toEqual(["3:disconnect"]);
	});

	it("labels Kilo logins with account and org, distinguishing Personal from org logins", () => {
		const kiloRow = (id: number, overrides: Record<string, string | undefined>): StoredAuthCredential => ({
			id,
			provider: "kilo",
			disabledCause: null,
			credential: {
				type: "oauth",
				access: "synthetic-access",
				refresh: "synthetic-refresh",
				expires: Date.now() + 60_000,
				accountId: "user-123",
				...overrides,
			},
		});
		const accounts = toLogoutAccounts("kilo", [
			kiloRow(1, { email: "person@example.com" }),
			kiloRow(2, { email: "person@example.com", orgId: "org-9", orgName: "Org Nine" }),
			kiloRow(3, { orgId: "org-10" }),
			kiloRow(4, { email: "person@example.com", orgId: "org-11", orgName: "Personal" }),
			kiloRow(5, { email: "person@example.com", orgId: "org-12", orgName: "Org Nine" }),
		]);
		const byId = new Map(accounts.map(account => [account.credentialId, account.label]));
		expect(byId.get(1)).toBe("person@example.com (Personal)");
		expect(byId.get(2)).toBe("person@example.com (Organization: Org Nine [org-9])");
		expect(byId.get(3)).toBe("user-123 (Organization: [org-10])");
		// An org actually named Personal never collides with the Personal marker.
		expect(byId.get(4)).toBe("person@example.com (Organization: Personal [org-11])");
		// Duplicate org names stay distinct by org id.
		expect(byId.get(5)).toBe("person@example.com (Organization: Org Nine [org-12])");
	});
});
