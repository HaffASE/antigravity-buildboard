#!/usr/bin/env bash
set -euo pipefail

REPO="${BUILDBOARD_REPO:-HaffASE/antigravity-buildboard}"
VERSION="${1:-latest}"
PLUGINS_DIR="${HOME}/.gemini/config/plugins"
TARGET_DIR="${PLUGINS_DIR}/buildboard"

if ! command -v node >/dev/null 2>&1; then
  echo "Error: Node.js (>= 22) is required to run Buildboard's MCP server." >&2
  exit 1
fi

NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
if [ "${NODE_MAJOR}" -lt 22 ]; then
  echo "Error: Node.js >= 22 is required (found v$(node -v))." >&2
  exit 1
fi

if ! command -v curl >/dev/null 2>&1 || ! command -v unzip >/dev/null 2>&1; then
  echo "Error: curl and unzip are required." >&2
  exit 1
fi

if [ "${VERSION}" = "latest" ]; then
  BASE_URL="https://github.com/${REPO}/releases/latest/download"
  ZIP_NAME="buildboard.zip"
else
  TAG="${VERSION#v}"
  BASE_URL="https://github.com/${REPO}/releases/download/v${TAG}"
  ZIP_NAME="buildboard-v${TAG}.zip"
fi

TMP_DIR="$(mktemp -d)"
cleanup() { rm -rf "${TMP_DIR}"; }
trap cleanup EXIT

echo "Downloading ${ZIP_NAME} from ${REPO} (${VERSION})..."
curl -fsSL "${BASE_URL}/${ZIP_NAME}" -o "${TMP_DIR}/${ZIP_NAME}"
curl -fsSL "${BASE_URL}/SHA256SUMS.txt" -o "${TMP_DIR}/SHA256SUMS.txt"

echo "Verifying SHA-256 checksum..."
EXPECTED_SUM="$(grep "  ${ZIP_NAME}\$" "${TMP_DIR}/SHA256SUMS.txt" | awk '{print $1}')"
if [ -z "${EXPECTED_SUM}" ]; then
  echo "Error: checksum entry for ${ZIP_NAME} not found in SHA256SUMS.txt" >&2
  exit 1
fi

if command -v sha256sum >/dev/null 2>&1; then
  ACTUAL_SUM="$(sha256sum "${TMP_DIR}/${ZIP_NAME}" | awk '{print $1}')"
else
  ACTUAL_SUM="$(shasum -a 256 "${TMP_DIR}/${ZIP_NAME}" | awk '{print $1}')"
fi

if [ "${EXPECTED_SUM}" != "${ACTUAL_SUM}" ]; then
  echo "Error: SHA-256 mismatch for ${ZIP_NAME}" >&2
  echo "  expected: ${EXPECTED_SUM}" >&2
  echo "  actual:   ${ACTUAL_SUM}" >&2
  exit 1
fi

STAGE_DIR="${TMP_DIR}/buildboard"
mkdir -p "${STAGE_DIR}"
unzip -q "${TMP_DIR}/${ZIP_NAME}" -d "${STAGE_DIR}"

if command -v agy >/dev/null 2>&1; then
  echo "Validating plugin with agy CLI..."
  agy plugin validate --strict "${STAGE_DIR}"
fi

mkdir -p "${PLUGINS_DIR}"
INSTALL_STAGE="${PLUGINS_DIR}/.buildboard.stage.$$"
BACKUP_DIR="${PLUGINS_DIR}/.buildboard.bak.$$"

cp -R "${STAGE_DIR}" "${INSTALL_STAGE}"
if [ -d "${TARGET_DIR}" ]; then
  mv "${TARGET_DIR}" "${BACKUP_DIR}"
fi
if mv "${INSTALL_STAGE}" "${TARGET_DIR}"; then
  rm -rf "${BACKUP_DIR}"
else
  if [ -d "${BACKUP_DIR}" ]; then
    mv "${BACKUP_DIR}" "${TARGET_DIR}"
  fi
  rm -rf "${INSTALL_STAGE}"
  echo "Error: failed to swap plugin directory into ${TARGET_DIR}" >&2
  exit 1
fi

echo ""
echo "Installed Buildboard into ${TARGET_DIR}"
echo "Open Buildboard from Antigravity's side pane (+) menu or run /canvas."
