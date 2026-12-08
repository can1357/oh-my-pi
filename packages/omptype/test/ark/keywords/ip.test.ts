import { it } from "bun:test";
import { err, expectOutcome } from "../../helpers/tomptype1";

const v4 = "192.168.1.1";
const v6 = "2001:0db8:85a3:0000:0000:8a2e:0370:7334";

it.each([
	["string.ip", v4, v4],
	["string.ip", v6, v6],
	["string.ip", "192.168.1.256", err('must be an IPv4 address or an IPv6 address (was "192.168.1.256")')],
	[
		"string.ip",
		"2001:0db8:85a3:0000:0000:8a2e:0370:733g",
		err('must be an IPv4 address or an IPv6 address (was "2001:0db8:85a3:0000:0000:8a2e:0370:733g")'),
	],
	["string.ip.v4", v4, v4],
	["string.ip.v4", "1234", err('must be an IPv4 address (was "1234")')],
	["string.ip.v4", v6, err(`must be an IPv4 address (was "${v6}")`)],
	["string.ip.v6", v6, v6],
	["string.ip.v6", v4, err(`must be an IPv6 address (was "${v4}")`)],
	["string.ip.v6", "::%8:.-:.:", err('must be an IPv6 address (was "::%8:.-:.:")')],
] as const)("%s(%p)", expectOutcome);
