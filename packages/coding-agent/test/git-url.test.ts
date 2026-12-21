import { describe, expect, test } from "bun:test";
import { isGitSpec, parseGitUrl } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/git-url";

const GH = "https://github.com/user/repo";
const SCP = "git@github.com:user/repo";

describe("parseGitUrl", () => {
	// [input, host, repo, ref]: path is always user/repo; a ref marks the spec pinned.
	test.each([
		// Protocol URLs are accepted without a git: prefix.
		[GH, "github.com", GH, undefined],
		["ssh://git@github.com/user/repo", "github.com", "ssh://git@github.com/user/repo", undefined],
		["git://github.com/user/repo", "github.com", "git://github.com/user/repo", undefined],
		["git+https://github.com/user/repo", "github.com", GH, undefined],
		// Host/path shorthand needs the git: prefix; scp-like SSH shorthand does not.
		["git:github.com/user/repo", "github.com", GH, undefined],
		[`git:${SCP}@v1.0.0`, "github.com", SCP, "v1.0.0"],
		[SCP, "github.com", SCP, undefined],
		[`${SCP}@v1.0.0`, "github.com", SCP, "v1.0.0"],
		// Namespaced shorthand: #ref pins, a trailing .git is stripped.
		["github:user/repo#v1.0", "github.com", GH, "v1.0"],
		["github:user/repo.git", "github.com", GH, undefined],
		["gitlab:user/repo", "gitlab.com", "https://gitlab.com/user/repo", undefined],
		["bitbucket:user/repo", "bitbucket.org", "https://bitbucket.org/user/repo", undefined],
		["codeberg:user/repo", "codeberg.org", "https://codeberg.org/user/repo", undefined],
		["sourcehut:user/repo", "git.sr.ht", "https://git.sr.ht/user/repo", undefined],
		["srht:user/repo", "git.sr.ht", "https://git.sr.ht/user/repo", undefined],
	])("parses %p", (input, host, repo, ref) => {
		expect(parseGitUrl(input)).toEqual({
			type: "git",
			host,
			path: "user/repo",
			repo,
			ref,
			pinned: ref !== undefined,
		});
	});

	test("parses git+ssh URLs", () => {
		expect(parseGitUrl("git+ssh://git@github.com/user/repo")).toMatchObject({
			type: "git",
			host: "github.com",
			path: "user/repo",
			pinned: false,
		});
	});

	test.each([
		"github.com/user/repo", // unprefixed host/path shorthand
		"plugins.v2/my-plugin", // local paths containing dots
		"vendor/github.enterprise/tools",
		"github:user",
		"github:",
		"notahost:user/repo",
	])("rejects %p", input => {
		expect(parseGitUrl(input)).toBeNull();
	});
});

describe("isGitSpec", () => {
	test.each([
		["github:user/repo", true],
		["my-plugin", false],
		["@scope/pkg", false],
		["@scope/pkg@1.2.3", false],
	])("%p → %p", (spec, expected) => {
		expect(isGitSpec(spec)).toBe(expected);
	});
});
