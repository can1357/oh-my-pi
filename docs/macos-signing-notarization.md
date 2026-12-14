# macOS signing & notarization

The compiled macOS `omp` binaries (served by build.stencil.so and attached to
GitHub Releases) and the native addons embedded in them can be signed with a
**Developer ID Application** certificate and **notarized** by Apple. Gatekeeper
can assess the extracted addon independently: Chrome can quarantine it when the
browser relay is the first process to run after an upgrade.

Like every other release build, the macOS binaries are built and signed on
Linux: the Darwin legs of the `release_binary` matrix
(`.github/workflows/ci.yml`) sign the addon, cross-compile the executable with
bun, and sign the executable. Both signatures use `scripts/ci-macos-sign.sh`,
which drives [rcodesign](https://github.com/indygreg/apple-platform-rs) (the open-source
implementation of `codesign` and `notarytool`, pinned and sha256-checked by the
script). With all five `APPLE_*` repository secrets below configured, the
script signs with the Developer ID and notarizes; with none, it signs ad hoc
so releases still run. A partial set is an error.

## How it works

1. `release_binary` installs the stamped native addon, then signs and notarizes
   it before `ci:release:build-binaries` embeds its bytes.
2. `ci:release:build-binaries` cross-compiles the executable on Linux. Bun's
   arm64 output has a bare linker signature, and its x86_64 output keeps the
   Bun runtime's Developer ID signature, which no longer matches the payload.
   The workflow replaces that signature and notarizes the executable.
3. `scripts/ci-macos-sign.sh` uses the file name as the signing identifier and
   applies `scripts/macos-entitlements.plist` only to the executable. With
   credentials it signs with the hardened runtime and a secure timestamp,
   submits a ZIP of the signed file, and waits for Apple to accept it.
4. `release_smoke` runs `--version` and `--smoke-test` on Intel and arm64 macOS.
   It checks the executable and the addon it extracts with
   `codesign --verify --strict` and requires Developer ID signatures when
   signing secrets are configured. `release_github` and `release_build`
   (build.stencil.so) publish these same artifacts.
5. For non-canary releases, `release_brew` regenerates and pushes the tap formula,
   pointing at the build.stencil.so downloads, once `release_build` has
   published them. It skips when
   `HOMEBREW_TAP_DEPLOY_KEY` is absent; that secret is separate from signing.

### Why the entitlements are mandatory

The binary is a Bun single-file executable that also launches Xcode's MCP
bridge, so the hardened runtime needs:

| Entitlement                                              | Reason                                                                                                                                                                                                                                                                                                                        |
| -------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `com.apple.security.cs.allow-jit`                        | JavaScriptCore JITs at runtime.                                                                                                                                                                                                                                                                                               |
| `com.apple.security.cs.allow-unsigned-executable-memory` | JSC executable memory pages.                                                                                                                                                                                                                                                                                                  |
| `com.apple.security.automation.apple-events`             | Allows macOS to prompt for Automation permission when `xcrun mcpbridge` connects to Xcode; without it, first-time Xcode MCP initialization hangs until timeout.                                                                                                                                                               |
| `com.apple.security.cs.disable-library-validation`       | `omp` loads optional dylibs and can load addons outside the signed standalone build. They need not share the executable's Team ID; without this entitlement macOS rejects those loads. |

Without `disable-library-validation`, a signed+notarized binary signs and
notarizes fine but **fails at first real use**. `release_smoke` runs
`--smoke-test` under the shipped signature specifically to catch this before
anything publishes.

### Stapling limitation (important)

A bare Mach-O executable or addon **cannot be stapled** (`stapler` only supports
`.app`/`.pkg`/`.dmg`). The ticket for each signed Mach-O is on Apple's servers
after notarization returns `Accepted`, keyed to its cdhash, but
the ticket must be fetched online rather than read from the executable.
`release_smoke` reports `spctl -a -t exec -vv` for visibility but does
not gate the release on it: an unstapled bare binary can produce a non-zero
assessment when the online ticket is unavailable, which is not by itself a
signing or credential failure.

What this means in practice:

- `curl https://omp.sh/install | sh` — `curl` sets no quarantine bit, so
  Gatekeeper is not consulted.
- Homebrew **formula** installs — Homebrew does not quarantine formula files, so
  Gatekeeper is not consulted.
- Anything that **quarantines** the binary (a browser download, or a Homebrew
  **cask**) needs Apple's online ticket lookup. For an offline-distributable
  artifact, wrap the binary in a stapleable, notarized **`.pkg` or `.dmg`**
  (`rcodesign staple` works on those). That is not required for the
  `curl`/formula paths.

## Required GitHub secrets

Add these under **Settings → Secrets and variables → Actions** (repo secrets).
All five secrets (cert, password, and API key trio) must be present for
signing to engage.

| Secret                       | What it is                                                                   |
| ---------------------------- | ---------------------------------------------------------------------------- |
| `APPLE_CERTIFICATE_P12`      | base64 of the exported Developer ID Application `.p12` (cert + private key). |
| `APPLE_CERTIFICATE_PASSWORD` | password you set when exporting the `.p12`.                                  |
| `APPLE_API_KEY_ID`           | App Store Connect API **Key ID**.                                            |
| `APPLE_API_ISSUER_ID`        | App Store Connect API **Issuer ID** (UUID).                                  |
| `APPLE_API_KEY`              | base64 of the App Store Connect `.p8` private key.                           |

### Producing the credential files

Drop these into a working directory (default `~/omp-signing`):

| File                 | How                                                                                                                                                                                                                                     |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `*.p12`              | **Keychain Access** → right-click your _Developer ID Application: …_ identity (the entry that expands to a cert **with** a private key) → **Export…** → save as `.p12` and set a password.                                              |
| `p12-password.txt`   | the password you just set on the `.p12`.                                                                                                                                                                                                |
| `AuthKey_<KEYID>.p8` | App Store Connect → **Users and Access → Integrations → App Store Connect API** → create a key (**Account Holder** role also allows API cert creation; **Developer** is enough for notarization) → **download once** (non-recoverable). |
| `issuer-id.txt`      | the **Issuer ID** (UUID) shown above the keys table.                                                                                                                                                                                    |
| `key-id.txt`         | _optional_ — the Key ID; otherwise read from the `.p8` filename.                                                                                                                                                                        |

The App Store Connect API key is the one credential that **cannot** be minted
from a CLI — it is the bootstrap credential for the API itself, and the `.p8`
downloads exactly once. Everything else is local.

### Uploading credential files

`scripts/ci-macos-upload-secrets.sh` requires exactly one `.p12` and one `.p8`,
imports the certificate into a temporary keychain to verify its password and
Developer ID identity, and checks that the `.p8` contains a PEM private-key
header. It pipes each uploaded value to `gh secret set` over stdin rather than
putting it in `gh` arguments or printing the credential payloads. Validation
does pass the certificate password to `security import -P`, so the password
can appear in that subprocess's arguments. The script prints the filenames
and Key ID.

```sh
scripts/ci-macos-upload-secrets.sh ~/omp-signing --dry-run   # validate first
scripts/ci-macos-upload-secrets.sh ~/omp-signing             # upload all five
gh secret list --repo can1357/oh-my-pi                       # confirm
```

Re-run it whenever the certificate is renewed. `OMP_SIGNING_DIR` changes the
default input directory; `OMP_REPO=owner/repo` changes the target repository
(default `can1357/oh-my-pi`). The validation path requires macOS `security`;
uploading also requires an authenticated `gh` CLI.

### Finding your signing identity / Team ID (sanity check)

```sh
security find-identity -v -p codesigning
# e.g. "Developer ID Application: Your Name (TEAMID1234)"
```

The `.p12` carries a single identity, which rcodesign signs with; you do not
need to store the identity string or Team ID as a secret.

## Local dry run

You can exercise the full sign+notarize path on a Linux machine (real cert +
API key) by exporting the five env vars and running:

```sh
# Install the stamped arm64 addon and export the five APPLE_* variables first.
bash scripts/ci-macos-sign.sh packages/natives/native/pi_natives.darwin-arm64.node
RELEASE_TARGETS=darwin-arm64 bun run ci:release:build-binaries
bash scripts/ci-macos-sign.sh packages/coding-agent/binaries/omp-darwin-arm64
```

Without the env vars the same command signs ad hoc.
