#!/usr/bin/env bun
//
// Render the Homebrew formula for `omp` from a build published on the build
// service (build.stencil.so) and write it to a tap checkout. Each formula
// target points at the build's immutable download URL
// (`/d/omp/<build-id>/<file>`) with the sha256 from the build's signed
// manifest (checked against the keys clients pin), never the service's own
// answer, so a compromised service cannot pin other binaries into the tap.
// Fails when the version is not published and signed for every formula target.
//
// Usage:
//   bun scripts/ci-update-brew-formula.ts <tag> --out <path/to/Formula/omp.rb>
//   bun scripts/ci-update-brew-formula.ts v18.8.9        # prints to stdout
//
// Environment:
//   BUILD_URL   service origin (default https://build.stencil.so)

import {
	type BuildManifest,
	buildManifestFileNames,
	STENCIL_RELEASE_KEYS,
	verifyBuildManifest,
} from "../packages/coding-agent/src/cli/build-manifest";

const PRODUCT = "omp";
const SERVICE_URL = (process.env.BUILD_URL ?? "https://build.stencil.so").replace(/\/+$/, "");
const HOMEPAGE = "https://omp.sh";
const DESC = "Coding agent with the IDE wired in";
/** GitHub release assets: the same bytes `release_github` publishes before the build service. */
const RELEASE_DOWNLOAD_URL = "https://github.com/can1357/oh-my-pi/releases/download";

/** Build-service target of each formula stanza. */
const FORMULA_TARGETS = {
	macosArm: "macos-arm64",
	macosIntel: "macos-x86_64",
	linuxArm: "linux-arm64",
	linuxIntel: "linux-x86_64",
} as const;

type FormulaTarget = keyof typeof FORMULA_TARGETS;

/** A formula `url` stanza: where Homebrew downloads the binary and its sha256. */
export interface FormulaFile {
	url: string;
	sha256: string;
}

/** The fields of a build-service version answer the formula needs. */
interface VersionAnswer {
	build: { id: string };
	file: { name: string };
}

function parseArgs(argv: readonly string[]): {
	tag: string;
	out: string | null;
} {
	const rest = [...argv];
	let out: string | null = null;
	const outIdx = rest.indexOf("--out");
	if (outIdx >= 0) {
		out = rest[outIdx + 1] ?? null;
		if (!out) throw new Error("--out requires a path");
		rest.splice(outIdx, 2);
	}
	const tag = rest.find(a => !a.startsWith("--"));
	if (!tag) throw new Error("usage: ci-update-brew-formula.ts <tag> [--out <file>]");
	return { tag, out };
}

async function fetchBytes(url: string): Promise<Buffer> {
	const response = await fetch(url);
	if (!response.ok) throw new Error(`${url}: HTTP ${response.status} ${(await response.text()).trim()}`);
	return Buffer.from(await response.arrayBuffer());
}

/** `version`'s signed build manifest; throws when it is missing or does not verify. */
async function signedManifest(version: string): Promise<BuildManifest> {
	const base = `${SERVICE_URL}/web/${PRODUCT}/${encodeURIComponent(version)}/`;
	const names = buildManifestFileNames(PRODUCT);
	const [bytes, signature] = await Promise.all([
		fetchBytes(base + names.manifest),
		fetchBytes(base + names.signature),
	]);
	const manifest = verifyBuildManifest(bytes, signature, STENCIL_RELEASE_KEYS);
	if (manifest.product !== PRODUCT || manifest.version !== version) {
		throw new Error(`signed manifest is for ${manifest.product} ${manifest.version}, not ${PRODUCT} ${version}`);
	}
	return manifest;
}

/** The formula file for `target` of `version`; throws when the service has not published it or it is unsigned. */
async function resolveFile(version: string, target: string, manifest: BuildManifest): Promise<FormulaFile> {
	const url = `${SERVICE_URL}/api/products/${PRODUCT}/versions/${encodeURIComponent(version)}/${target}`;
	const response = await fetch(url);
	if (!response.ok) {
		throw new Error(
			`${PRODUCT} ${version} is not published for ${target}: HTTP ${response.status} ${(await response.text()).trim()}`,
		);
	}
	const answer = (await response.json()) as VersionAnswer;
	const signed = manifest.files.find(file => file.name === answer.file.name && file.target === target);
	if (!signed) throw new Error(`the signed manifest of ${version} lists no ${answer.file.name} for ${target}`);
	return {
		url: `${SERVICE_URL}/d/${PRODUCT}/${encodeURIComponent(answer.build.id)}/${encodeURIComponent(answer.file.name)}`,
		sha256: signed.sha256,
	};
}

// `${...}` is JS interpolation; the literal `#{bin}` below is a Ruby
// interpolation Homebrew resolves when it evaluates the formula.
function renderFormula(version: string, files: Record<FormulaTarget, FormulaFile>): string {
	// Each `url` carries `using: :nounzip` because the build files are bare
	// Mach-O/ELF executables, not archives. Without it Homebrew's default
	// CurlDownloadStrategy routes through UnpackStrategy::Uncompressed#extract_nestedly,
	// which nests the file outside the staging CWD; `Dir["omp-*"].first` then
	// returns `nil` and `bin.install nil => "omp"` raises.
	//
	// `with_env(HOME: buildpath)` redirects the CLI's `os.homedir()` lookup to
	// the writable staging dir so `generate_completions_from_executable` does
	// not touch the real `/Users/<user>/.omp` (denied by Homebrew's sandbox
	// profile, which would otherwise fail the popen).
	//
	// Each `mirror` points at the same file on the GitHub release. Homebrew
	// tries it when the build-service download fails, e.g. when a proxy blocks
	// the service's redirect to R2 storage; `sha256` still checks the bytes.
	const mirror = (file: FormulaFile) =>
		`${RELEASE_DOWNLOAD_URL}/v${version}/${file.url.slice(file.url.lastIndexOf("/") + 1)}`;
	return `class Omp < Formula
  desc "${DESC}"
  homepage "${HOMEPAGE}"
  version "${version}"
  license "MIT"

  on_macos do
    on_arm do
      url "${files.macosArm.url}",
          using: :nounzip
      mirror "${mirror(files.macosArm)}"
      sha256 "${files.macosArm.sha256}"
    end
    on_intel do
      url "${files.macosIntel.url}",
          using: :nounzip
      mirror "${mirror(files.macosIntel)}"
      sha256 "${files.macosIntel.sha256}"
    end
  end

  on_linux do
    on_arm do
      url "${files.linuxArm.url}",
          using: :nounzip
      mirror "${mirror(files.linuxArm)}"
      sha256 "${files.linuxArm.sha256}"
    end
    on_intel do
      url "${files.linuxIntel.url}",
          using: :nounzip
      mirror "${mirror(files.linuxIntel)}"
      sha256 "${files.linuxIntel.sha256}"
    end
  end

  def install
    bin.install Dir["omp-*"].first => "omp"
    (bin/"omp").chmod 0555
    with_env(HOME: buildpath) do
      generate_completions_from_executable(bin/"omp", "completions", shells: [:bash, :zsh, :fish])
    end
  end

  test do
    assert_match version.to_s, shell_output("#{bin}/omp --version")
  end
end
`;
}

async function main(): Promise<void> {
	const { tag, out } = parseArgs(process.argv.slice(2));
	const version = tag.replace(/^v/, "");

	const manifest = await signedManifest(version);
	const entries = await Promise.all(
		(Object.entries(FORMULA_TARGETS) as [FormulaTarget, string][]).map(
			async ([key, target]) => [key, await resolveFile(version, target, manifest)] as const,
		),
	);
	const formula = renderFormula(version, Object.fromEntries(entries) as Record<FormulaTarget, FormulaFile>);
	if (out) {
		await Bun.write(out, formula);
		console.log(`wrote ${out} for ${tag}`);
	} else {
		process.stdout.write(formula);
	}
}

if (import.meta.main) {
	await main();
}
