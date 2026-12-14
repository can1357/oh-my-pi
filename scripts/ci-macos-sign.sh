#!/usr/bin/env bash
#
# Sign a macOS Mach-O executable or native addon (.node) on Linux: with a
# Developer ID identity and notarization when configured, ad hoc otherwise.
#
# The release build (`ci:release:build-binaries`) cross-compiles the binary on
# Linux, where Bun's own signature is not usable as shipped: the arm64 binary
# carries a bare linker signature, and the x86_64 one keeps the Bun runtime's
# Developer ID signature, which no longer matches the appended payload.
# This script replaces it and also signs the stamped addon before bundling:
#   - with credentials: a Developer ID Application signature, hardened runtime,
#     and secure timestamp, then notarization with App Store Connect API credentials;
#   - without credentials: an ad-hoc signature, so fork builds still run.
# Only the executable receives the JIT, Apple Events, and library-validation
# entitlements (see scripts/macos-entitlements.plist).
# Both go through rcodesign (github.com/indygreg/apple-platform-rs, pinned and
# sha256-checked below), the open-source implementation of codesign and
# notarytool. The signing identifier is the file name.
#
# A bare Mach-O cannot be stapled, so Gatekeeper fetches its notarization
# ticket by cdhash on first assessment. release_smoke verifies the executable
# and its extracted addon with Apple's codesign on macOS after this runs.
#
# Credentials (GitHub Actions secrets; all five or none):
#   APPLE_CERTIFICATE_P12        base64 of the Developer ID Application .p12 bundle
#   APPLE_CERTIFICATE_PASSWORD   password protecting that .p12
#   APPLE_API_KEY_ID             App Store Connect API key id (the "Key ID")
#   APPLE_API_ISSUER_ID          App Store Connect API issuer id (UUID)
#   APPLE_API_KEY                base64 of the App Store Connect .p8 private key
#
# Usage: scripts/ci-macos-sign.sh <path-to-binary>

set -euo pipefail

if [[ "$(uname -s)" != Linux ]]; then
	echo "ci-macos-sign: runs on Linux (the pinned rcodesign build is linux-musl)" >&2
	exit 1
fi

BINARY="${1:-}"
if [[ -z "$BINARY" ]]; then
	echo "usage: ci-macos-sign.sh <path-to-binary>" >&2
	exit 1
fi
if [[ ! -f "$BINARY" ]]; then
	echo "ci-macos-sign: binary not found: $BINARY" >&2
	exit 1
fi

set_vars=()
missing=()
for var in APPLE_CERTIFICATE_P12 APPLE_CERTIFICATE_PASSWORD APPLE_API_KEY_ID APPLE_API_ISSUER_ID APPLE_API_KEY; do
	if [[ -n "${!var:-}" ]]; then set_vars+=("$var"); else missing+=("$var"); fi
done
if ((${#set_vars[@]} && ${#missing[@]})); then
	echo "ci-macos-sign: incomplete credentials, missing: ${missing[*]}" >&2
	exit 1
fi
developer_id=$((${#set_vars[@]} > 0))

sign_options=(--binary-identifier "$(basename "$BINARY")")
if [[ "$BINARY" != *.node ]]; then
	SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
	sign_options+=(--entitlements-xml-file "$SCRIPT_DIR/macos-entitlements.plist")
fi

# rcodesign 0.29.0, linux-musl, per host arch.
RCODESIGN_VERSION=0.29.0
case "$(uname -m)" in
x86_64) arch=x86_64 sha=dbe85cedd8ee4217b64e9a0e4c2aef92ab8bcaaa41f20bde99781ff02e600002 ;;
aarch64 | arm64) arch=aarch64 sha=4af92c87ddf52f5f2d1258a3b4e56c7dcb8f1b2468df744976c5f139e031961f ;;
*)
	echo "ci-macos-sign: no pinned rcodesign for $(uname -m)" >&2
	exit 1
	;;
esac

WORKDIR="$(mktemp -d)"
trap 'rm -rf "$WORKDIR"' EXIT

echo "ci-macos-sign: fetching rcodesign $RCODESIGN_VERSION"
tarball="$WORKDIR/rcodesign.tar.gz"
curl -fsSL --retry 3 -o "$tarball" \
	"https://github.com/indygreg/apple-platform-rs/releases/download/apple-codesign%2F$RCODESIGN_VERSION/apple-codesign-$RCODESIGN_VERSION-$arch-unknown-linux-musl.tar.gz"
echo "$sha  $tarball" | sha256sum -c - >/dev/null
tar -xzf "$tarball" -C "$WORKDIR" --strip-components=1
RCODESIGN="$WORKDIR/rcodesign"
sign=("$RCODESIGN" sign "${sign_options[@]}")

if ((!developer_id)); then
	echo "ci-macos-sign: no APPLE_* credentials; signing ad hoc"
	"${sign[@]}" "$BINARY"
	exit 0
fi

CERT_PATH="$WORKDIR/cert.p12"
CERT_PASSWORD_PATH="$WORKDIR/cert-password"
API_KEY_PATH="$WORKDIR/api-key.p8"
API_KEY_JSON="$WORKDIR/api-key.json"
ZIP_PATH="$WORKDIR/$(basename "$BINARY").zip"

echo "ci-macos-sign: decoding credentials"
(
	umask 077
	printf '%s' "$APPLE_CERTIFICATE_P12" | base64 --decode >"$CERT_PATH"
	printf '%s' "$APPLE_CERTIFICATE_PASSWORD" >"$CERT_PASSWORD_PATH"
	printf '%s' "$APPLE_API_KEY" | base64 --decode >"$API_KEY_PATH"
)

echo "ci-macos-sign: signing with the Developer ID identity"
"${sign[@]}" \
	--p12-file "$CERT_PATH" \
	--p12-password-file "$CERT_PASSWORD_PATH" \
	--code-signature-flags runtime \
	--for-notarization \
	"$BINARY"

echo "ci-macos-sign: submitting for notarization"
(cd "$(dirname "$BINARY")" && zip -q -X "$ZIP_PATH" "$(basename "$BINARY")")
"$RCODESIGN" encode-app-store-connect-api-key -o "$API_KEY_JSON" \
	"$APPLE_API_ISSUER_ID" "$APPLE_API_KEY_ID" "$API_KEY_PATH" >/dev/null
# Apple's notary requests time out now and then while the submission carries
# on; a failed submission is retried.
for attempt in 1 2 3; do
	if "$RCODESIGN" notary-submit --api-key-file "$API_KEY_JSON" --wait --max-wait-seconds 1800 "$ZIP_PATH"; then
		echo "ci-macos-sign: notarized $(basename "$BINARY")"
		echo "ci-macos-sign: note — a bare Mach-O cannot be stapled; the ticket is verified online."
		exit 0
	fi
	echo "ci-macos-sign: notarization attempt $attempt failed" >&2
	sleep 30
done
exit 1
