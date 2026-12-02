import { expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype/ark";
import { err, expectOutcome } from "../../helpers/tomptype1";

const validCC = "5489582921773376";

it.each([
	["string.alpha", "user", "user"],
	["string.alpha", "user123", err('must be only letters (was "user123")')],
	["string.alphanumeric", "user123", "user123"],
	["string.alphanumeric", "abc@123", err('must be only letters and digits 0-9 (was "abc@123")')],
	["string.hex", "1fA3", "1fA3"],
	["string.hex", "0x1A3", err('must be hex characters only (was "0x1A3")')],
	["string.hex", "fn5-", err('must be hex characters only (was "fn5-")')],
	["string.base64", "fn5+", "fn5+"],
	["string.base64", "V29yZA==", "V29yZA=="],
	["string.base64", "V29yZA", err('must be base64-encoded (was "V29yZA")')],
	["string.base64", "fn5-", err('must be base64-encoded (was "fn5-")')],
	["string.base64.url", "fn5-", "fn5-"],
	["string.base64.url", "V29yZA", "V29yZA"],
	["string.base64.url", "V29yZA==", "V29yZA=="],
	["string.base64.url", "V29yZA%3D%3D", "V29yZA%3D%3D"],
	["string.base64.url", "V29.yZA", err('must be base64url-encoded (was "V29.yZA")')],
	["string.base64.url", "fn5+", err('must be base64url-encoded (was "fn5+")')],
	["string.digits", "123", "123"],
	["string.digits", "user123", err('must be only digits 0-9 (was "user123")')],
	["string.email", "shawn@mail.com", "shawn@mail.com"],
	["string.email", "shawn@email", err('must be an email address (was "shawn@email")')],
	["string.creditCard", validCC, validCC],
	// regex validation
	["string.creditCard", "0".repeat(16), err('must be a credit card number (was "0000000000000000")')],
	// Luhn validation
	["string.creditCard", `${validCC.slice(0, -1)}0`, err('must be a credit card number (was "5489582921773370")')],
	["string.semver", "1.0.0", "1.0.0"],
	["string.semver", "-1.0.0", err('must be a semantic version (was "-1.0.0")')],
] as const)("%s(%p)", expectOutcome);

it("keyword accessors match string definitions", () => {
	expect(type.string.creditCard(validCC)).toEqual(validCC);
	expect(String(type.string.semver("-1.0.0"))).toBe('must be a semantic version (was "-1.0.0")');
});
