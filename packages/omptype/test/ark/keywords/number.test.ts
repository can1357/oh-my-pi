import { it } from "bun:test";
import { err, expectOutcome } from "../../helpers/tomptype1";

const maxEpoch = 8640000000000000;

it.each([
	["number.integer", 123, 123],
	["number.integer", "123", err('must be an integer (was "123")')],
	["number.integer", 12.12, err("must be an integer (was 12.12)")],
	["number.epoch", 1621530000, 1621530000],
	["number.epoch", maxEpoch, maxEpoch],
	["number.epoch", -maxEpoch, -maxEpoch],
	["number.epoch", "foo", err("must be a number representing a Unix timestamp (was a string)")],
	["number.epoch", 1.5, err("must be an integer representing a Unix timestamp (was 1.5)")],
	["number.epoch", -maxEpoch - 1, err("must be a Unix timestamp after -8640000000000000 (was -8640000000000001)")],
	["number.epoch", maxEpoch + 1, err("must be a Unix timestamp before 8640000000000000 (was 8640000000000001)")],
	["number.safe", Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER],
	["number.safe", Number.MIN_SAFE_INTEGER, Number.MIN_SAFE_INTEGER],
	["number.safe", 0.5, 0.5],
	["number.safe", Number.MAX_SAFE_INTEGER + 1, err("must be at most 9007199254740991 (was 9007199254740992)")],
	["number.safe", Number.MIN_SAFE_INTEGER - 1, err("must be at least -9007199254740991 (was -9007199254740992)")],
	["number.safe", Infinity, err("must be at most 9007199254740991 (was Infinity)")],
	["number.safe", -Infinity, err("must be at least -9007199254740991 (was -Infinity)")],
	["number.safe", NaN, err("must be a number (was NaN)")],
	// NaN is excluded by default
	["number", NaN, err("must be a number (was NaN)")],
	["number.NaN", NaN, NaN],
	["number.NaN", 0, err("must be NaN (was 0)")],
	["number.Infinity", Infinity, Infinity],
	["number.Infinity", 0, err("must be Infinity (was 0)")],
	["number.Infinity", -Infinity, err("must be Infinity (was -Infinity)")],
	["number.NegativeInfinity", -Infinity, -Infinity],
	["number.NegativeInfinity", 0, err("must be -Infinity (was 0)")],
	["number.NegativeInfinity", Infinity, err("must be -Infinity (was Infinity)")],
] as const)("%s(%p)", expectOutcome);
