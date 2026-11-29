import { describe, expect, test } from "bun:test";
import { authHookNames, authProviders } from "@oh-my-pi/pi-catalog/compat/auth";
import { HOOKS } from "../src/registry/hooks";
import { PROVIDER_REGISTRY } from "../src/registry/registry";

const TABLE_FOR_KIND: Record<string, keyof typeof HOOKS> = {
	env: "env",
	headers: "headers",
	value: "value",
	login: "login",
	refresh: "refresh",
	"after-exchange": "afterExchange",
	"sign-out": "signOut",
};

describe("auth rules ↔ hook registry", () => {
	test("catalog auth rules and the registry reference exactly the same hooks", () => {
		const declared = Object.entries(authHookNames()).flatMap(([kind, names]) =>
			[...names].map(name => `${TABLE_FOR_KIND[kind]}:${name}`),
		);
		const registered = Object.entries(HOOKS).flatMap(([kind, table]) =>
			Object.keys(table).map(name => `${kind}:${name}`),
		);
		expect(registered.sort()).toEqual([...new Set(declared)].sort());
	});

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
