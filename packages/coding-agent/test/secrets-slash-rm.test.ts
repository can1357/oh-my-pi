import { describe, expect, it, vi } from "bun:test";
import { SecretObfuscator } from "@oh-my-pi/pi-coding-agent/secrets/obfuscator";
import type { BuiltinSlashCommandRuntime } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import { executeBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";

// #22114: `/secrets list` shows session-only secrets as `#N`, but `rm` only reached saved ones.
describe("/secrets rm #N", () => {
	const setup = () => {
		const obfuscator = new SecretObfuscator([], "test-key");
		const keep = "keepThisValue==0123";
		const drop = "ChangeCalibrationCycle==0";
		obfuscator.registerNamedSecret("eph_keep", keep, { ephemeral: true });
		obfuscator.registerNamedSecret("eph_drop", drop, { ephemeral: true });
		const showStatus = vi.fn();
		const showWarning = vi.fn();
		const userSecretStore = Promise.reject(new Error("saved storage must not be read for #N"));
		userSecretStore.catch(() => {});
		const runtime = {
			ctx: {
				session: { obfuscator, userSecretStore },
				composer: { clearDraft: vi.fn() },
				showStatus,
				showWarning,
				invalidateSecretsAutocomplete: vi.fn(),
			},
		} as unknown as BuiltinSlashCommandRuntime;
		return { obfuscator, keep, drop, showStatus, showWarning, runtime };
	};

	it("stops protecting the session-only secret it names and leaves the others", async () => {
		const { obfuscator, keep, drop, showStatus, showWarning, runtime } = setup();
		const dropN = obfuscator.getNamedSecrets().find(entry => entry.id === "eph_drop")?.n;
		expect(obfuscator.obfuscate(drop)).not.toBe(drop);

		await executeBuiltinSlashCommand(`/secrets rm #${dropN}`, runtime);

		expect(showWarning).not.toHaveBeenCalled();
		expect(showStatus.mock.calls.at(-1)?.[0]).toContain(`#${dropN}`);
		expect(obfuscator.getNamedSecrets().map(entry => entry.id)).toEqual(["eph_keep"]);
		expect(obfuscator.obfuscate(drop)).toBe(drop);
		expect(obfuscator.obfuscate(keep)).not.toBe(keep);
	});

	it("warns for a number no session-only secret has", async () => {
		const { obfuscator, showWarning, runtime } = setup();
		await executeBuiltinSlashCommand("/secrets rm #99", runtime);
		expect(showWarning).toHaveBeenCalledWith("Session-only secret not found.");
		expect(obfuscator.getNamedSecrets()).toHaveLength(2);
	});
});
