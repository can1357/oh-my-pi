#!/usr/bin/env bun

import { compile } from "../packages/utils/src/template";

type Scope = { name: string; parent?: Scope };
type Tag = { content: string; start: number; triple: boolean };
type Block = { kind: string; tag: Tag; scope?: Scope };

class MigrationError extends Error {
	constructor(source: string, offset: number, message: string) {
		const before = source.slice(0, offset);
		const line = before.split("\n").length;
		const column = offset - before.lastIndexOf("\n");
		super(`${line}:${column}: ${message}`);
	}
}

function splitWords(source: string): string[] {
	const words: string[] = [];
	let start = -1;
	let quote = "";
	let parens = 0;
	let brackets = 0;
	for (let index = 0; index < source.length; index++) {
		const char = source[index];
		if (quote) {
			if (char === "\\") index++;
			else if (char === quote) quote = "";
			continue;
		}
		if (char === '"' || char === "'") {
			if (start < 0) start = index;
			quote = char;
		} else if (char === "(") {
			if (start < 0) start = index;
			parens++;
		} else if (char === ")") parens--;
		else if (char === "[") {
			if (start < 0) start = index;
			brackets++;
		} else if (char === "]") brackets--;
		else if (/\s/.test(char) && parens === 0 && brackets === 0) {
			if (start >= 0) words.push(source.slice(start, index));
			start = -1;
		} else if (start < 0) start = index;
	}
	if (start >= 0) words.push(source.slice(start));
	return words;
}

function scan(source: string): Array<string | Tag> {
	const parts: Array<string | Tag> = [];
	let cursor = 0;
	while (cursor < source.length) {
		const start = source.indexOf("{{", cursor);
		if (start < 0) {
			parts.push(source.slice(cursor));
			break;
		}
		if (start > cursor) parts.push(source.slice(cursor, start));
		if (source.startsWith("{{!--", start)) {
			const end = source.indexOf("--}}", start + 6);
			if (end < 0) throw new MigrationError(source, start, "unclosed Handlebars comment");
			parts.push({ content: `!${source.slice(start + 6, end)}`, start, triple: false });
			cursor = end + 4;
			continue;
		}
		const triple = source.startsWith("{{{", start);
		const close = triple ? "}}}" : "}}";
		let end = start + (triple ? 3 : 2);
		let quote = "";
		let parens = 0;
		for (; end <= source.length - close.length; end++) {
			const char = source[end];
			if (quote) {
				if (char === "\\") end++;
				else if (char === quote) quote = "";
			} else if (char === '"' || char === "'") quote = char;
			else if (char === "(") parens++;
			else if (char === ")") parens--;
			else if (parens === 0 && source.startsWith(close, end)) break;
		}
		if (end > source.length - close.length) throw new MigrationError(source, start, "unclosed Handlebars expression");
		parts.push({ content: source.slice(start + (triple ? 3 : 2), end).trim(), start, triple });
		cursor = end + close.length;
	}
	return parts;
}

function quoted(value: string): boolean {
	return value.length >= 2 && (value[0] === '"' || value[0] === "'") && value.at(-1) === value[0];
}

function valuePath(value: string, scope: Scope | undefined, predicate: boolean, source: string, tag: Tag): string {
	if (quoted(value) || /^(?:true|false|none|null|undefined|-?(?:\d+\.?\d*|\.\d+))$/.test(value))
		return value === "null" || value === "undefined" ? "none" : value;
	let target = scope;
	let path = value;
	while (path.startsWith("../")) {
		target = target?.parent;
		path = path.slice(3);
	}
	if (path.startsWith("@root.")) {
		target = undefined;
		path = path.slice(6);
	}
	// Handlebars spells a parent data reference @../index, not ../@index.
	// Neither spelling can use v2's `loop` here: it would read the inner loop.
	if (path.startsWith("@../") || (path.startsWith("@") && target !== scope))
		throw new MigrationError(source, tag.start, `cannot migrate outer loop metadata '${value}'`);
	if (scope) {
		if (path === "@index") return "loop.index0";
		if (path === "@first") return "loop.first";
		if (path === "@last") return "loop.last";
	}
	if (path.startsWith("@"))
		throw new MigrationError(source, tag.start, `unsupported Handlebars data reference '${value}'`);
	if (path === "this") return target?.name ?? path;
	if (path.startsWith("this.")) return target ? `${target.name}.${path.slice(5)}` : path;
	path = path.replace(/\.\[(\d+)\]/g, "[$1]");
	if (path.endsWith(".length")) {
		const subject = valuePath(path.slice(0, -7), target, false, source, tag);
		return predicate ? subject : `${subject} | length`;
	}
	return target ? `${target.name}.${path}` : path;
}

function convertExpression(
	source: string,
	scope: Scope | undefined,
	tag: Tag,
	input: string,
	predicate = false,
): string {
	const words = splitWords(input);
	if (!words.length) throw new MigrationError(source, tag.start, "empty template expression");
	if (words.length === 1) {
		const [word] = words;
		return word.startsWith("(") && word.endsWith(")")
			? convertExpression(source, scope, tag, word.slice(1, -1), predicate)
			: valuePath(word, scope, predicate, source, tag);
	}
	const [helper, ...args] = words;
	const converted = args.map(arg =>
		convertExpression(source, scope, tag, arg.startsWith("(") && arg.endsWith(")") ? arg.slice(1, -1) : arg),
	);
	if (helper === "len" && converted.length === 1) return `${converted[0]} | length`;
	if (helper === "join" && converted.length >= 1 && converted.length <= 2)
		return `${converted[0]} | join(${converted[1] ?? '", "'})`;
	if (helper === "pluralize" && converted.length === 3)
		return `${converted[0]} | plural(${converted[1]}, ${converted[2]})`;
	if (helper === "jsonStringify" && converted.length === 1) return `${converted[0]} | tojson`;
	if (helper === "default" && converted.length === 2) return `${converted[0]} | default(${converted[1]})`;
	if (helper === "lookup" && converted.length === 2) return `${converted[0]}[${converted[1]}]`;
	if (helper === "arg" && args.length === 1 && /^\d+$/.test(args[0]) && Number(args[0]) > 0)
		return `args[${Number(args[0]) - 1}]`;
	if (helper === "renderYieldSchema" && converted.length === 1) return `${converted[0]} | yield_schema`;
	if (helper === "includes" && converted.length === 2) return `${converted[1]} in ${converted[0]}`;
	if (helper === "not" && converted.length === 1) return `not ${converted[0]}`;
	if (helper === "add" && args.join(" ") === "@index 1" && scope) return "loop.index";
	throw new MigrationError(source, tag.start, `unsupported helper call '${helper}'`);
}

function condition(source: string, scope: Scope | undefined, tag: Tag, input: string): string {
	const words = splitWords(input);
	if (words.length === 1 || words[0] === "includes" || words[0] === "not")
		return convertExpression(source, scope, tag, input, true);
	throw new MigrationError(source, tag.start, "unsupported conditional expression");
}

function nextLoopName(collection: string, used: Set<string>): string {
	const terminal = collection.match(/([A-Za-z_$][\w$]*)$/)?.[1] ?? "item";
	const base = terminal.endsWith("ies")
		? `${terminal.slice(0, -3)}y`
		: terminal.endsWith("s")
			? terminal.slice(0, -1)
			: "item";
	let result = /^[A-Za-z_$]/.test(base) && base !== "this" ? base : "item";
	for (let suffix = 2; used.has(result); suffix++) result = `${base}${suffix}`;
	used.add(result);
	return result;
}

function migrate(source: string): string {
	const hasV2Statement = /(?<!\{)\{[#%]/.test(source);
	const hasLegacyBlock = /\{\{(?:[#/!]|!--)/.test(source);
	if (hasV2Statement && hasLegacyBlock) throw new MigrationError(source, 0, "mixed legacy and v2 template syntax");
	if (!source.includes("{{") || hasV2Statement) return source;
	const used = new Set(source.match(/\b[A-Za-z_$][\w$]*\b/g) ?? []);
	const blocks: Block[] = [];
	let scope: Scope | undefined;
	let output = "";
	for (const part of scan(source)) {
		if (typeof part === "string") {
			output += part;
			continue;
		}
		const { content } = part;
		if (content.startsWith("!")) {
			output += `{#${content.slice(1)}#}`;
			continue;
		}
		if (content.startsWith("#")) {
			const [kind, ...args] = splitWords(content.slice(1));
			if (["if", "unless", "ifAny", "ifAll", "has", "when"].includes(kind)) {
				let test: string;
				if (kind === "if" || kind === "unless") test = condition(source, scope, part, args.join(" "));
				else if (kind === "ifAny" || kind === "ifAll") {
					if (!args.length) throw new MigrationError(source, part.start, `${kind} needs at least one argument`);
					test = args
						.map(arg => convertExpression(source, scope, part, arg, true))
						.join(kind === "ifAny" ? " or " : " and ");
				} else if (kind === "has") {
					if (args.length !== 2) throw new MigrationError(source, part.start, "has needs a collection and value");
					test = `${convertExpression(source, scope, part, args[1])} in ${convertExpression(source, scope, part, args[0])}`;
				} else {
					const operator = args.length === 3 && quoted(args[1]) ? args[1].slice(1, -1) : "";
					if (!["==", "!=", ">", "<", ">=", "<="].includes(operator))
						throw new MigrationError(
							source,
							part.start,
							"when needs left operand, comparison operator, and right operand",
						);
					test = `${convertExpression(source, scope, part, args[0])} ${operator} ${convertExpression(source, scope, part, args[2])}`;
				}
				output += `{% if ${kind === "unless" ? `not ${test}` : test} %}`;
				blocks.push({ kind, tag: part });
				continue;
			}
			if (kind === "each") {
				if (args.length !== 1)
					throw new MigrationError(source, part.start, "each supports one collection expression");
				const name = nextLoopName(args[0], used);
				output += `{% for ${name} in ${convertExpression(source, scope, part, args[0])} %}`;
				blocks.push({ kind, tag: part, scope });
				scope = { name, parent: scope };
				continue;
			}
			throw new MigrationError(source, part.start, `unsupported block helper '${kind}'`);
		}
		if (content === "else" || content.startsWith("else ")) {
			const current = blocks.at(-1);
			if (!current) throw new MigrationError(source, part.start, "else without an open block");
			const suffix = content.slice(4).trim();
			if (!suffix) {
				output += "{% else %}";
				if (current.kind === "each") scope = current.scope;
			} else if (
				["if", "unless", "ifAny", "ifAll", "has", "when"].includes(current.kind) &&
				suffix.startsWith("if ")
			)
				output += `{% elif ${condition(source, scope, part, suffix.slice(3))} %}`;
			else throw new MigrationError(source, part.start, "unsupported else branch");
			continue;
		}
		if (content.startsWith("/")) {
			const kind = content.slice(1).trim();
			const current = blocks.pop();
			if (!current || current.kind !== kind)
				throw new MigrationError(source, part.start, `mismatched closing block '${kind}'`);
			output += kind === "each" ? "{% endfor %}" : "{% endif %}";
			if (kind === "each") scope = current.scope;
			continue;
		}
		if (content.startsWith(">") || content.startsWith("^"))
			throw new MigrationError(source, part.start, "partials and inverted blocks are not supported");
		output += `{{ ${convertExpression(source, scope, part, content)} }}`;
	}
	if (blocks.length) {
		const block = blocks.at(-1)!;
		throw new MigrationError(source, block.tag.start, `unclosed block '${block.kind}'`);
	}
	return output;
}

async function main(): Promise<void> {
	const args = process.argv.slice(2);
	const write = args.includes("--write");
	const paths = args.filter(argument => argument !== "--write");
	const path = paths[0];
	if (!path || paths.length !== 1 || args.length !== paths.length + Number(write))
		throw new Error("usage: bun scripts/migrate-prompt.ts [--write] <path>");
	const source = await Bun.file(path).text();
	let converted: string;
	try {
		converted = migrate(source);
		compile(converted);
	} catch (error) {
		const message =
			error instanceof MigrationError
				? error.message
				: `1:1: converted template is invalid: ${error instanceof Error ? error.message : String(error)}`;
		process.stderr.write(`${path}:${message}\n`);
		process.exitCode = 1;
		return;
	}
	if (write) {
		if (converted !== source) await Bun.write(path, converted);
	} else process.stdout.write(converted);
}

await main();
