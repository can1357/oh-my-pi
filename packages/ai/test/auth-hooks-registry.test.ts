import { describe, expect, test } from "bun:test";
import { authProviders } from "@oh-my-pi/pi-catalog/compat/auth";
import { HOOKS } from "../src/registry/hooks";
import { PROVIDER_REGISTRY } from "../src/registry/registry";

describe("auth rules ↔ hook registry", () => {
	test("every lazily loaded hook module resolves", async () => {
		const failures: string[] = [];
		for (const table of ["headers", "value", "login", "refresh", "afterExchange", "signOut"] as const) {
			for (const name in HOOKS[table]) {
				try {
					const hook = await HOOKS[table][name]();
					if (typeof hook !== "function") failures.push(`${table}:${name} is not a function`);
				} catch (error) {
					failures.push(`${table}:${name}: ${error instanceof Error ? error.message : String(error)}`);
				}
			}
		}
		expect(failures).toEqual([]);
	});

	test("registry derives one definition per compiled policy in login-order", () => {
		const describe = ({ id, login, callbackPort }: { id: string; login?: unknown; callbackPort?: number }) => [
			id,
			Boolean(login),
			callbackPort,
		];
		expect(PROVIDER_REGISTRY.map(describe)).toEqual(authProviders().map(describe));
	});
});
