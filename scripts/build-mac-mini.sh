#!/usr/bin/env bash
# Build PromptyQ.app (native Swift/AppKit/WKWebView floating collapsible side panel, ~2 MB)
# Usage:
#   ./scripts/build-mac-mini.sh              # builds macos-mini/dist/PromptyQ.app
#   ./scripts/build-mac-mini.sh --dmg        # also builds macos-mini/dist/PromptyQ-macOS.dmg
#   ./scripts/build-mac-mini.sh --universal  # builds arm64 + x86_64 universal binary
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
MACOS_DIR="${REPO_ROOT}/macos-mini"
SRC_FILE="${MACOS_DIR}/Sources/main.swift"
PLIST_FILE="${MACOS_DIR}/Info.plist"
DIST_DIR="${MACOS_DIR}/dist"

APP_NAME="PromptyQ.app"
EXEC_NAME="PromptyQMini"
DMG_NAME="PromptyQ-macOS.dmg"

BUILD_DMG=0
UNIVERSAL=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dmg)
      BUILD_DMG=1
      shift
      ;;
    --universal)
      UNIVERSAL=1
      shift
      ;;
    --out)
      [[ $# -ge 2 && -n "$2" ]] || { echo "error: --out requires a path" >&2; exit 2; }
      DIST_DIR="$2"
      shift 2
      ;;
    -h|--help)
      sed -n '2,6p' "$0"
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 1
      ;;
  esac
done

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "Error: PromptyQ Mini must be built on macOS (Darwin) with Apple swiftc." >&2
  exit 1
fi

if ! xcode-select -p >/dev/null 2>&1; then
  echo "Error: Xcode Command Line Tools not installed. Run: xcode-select --install" >&2
  exit 1
fi

if ! command -v swiftc >/dev/null 2>&1; then
  echo "Error: swiftc not found. Install Xcode Command Line Tools: xcode-select --install" >&2
  exit 1
fi

if [[ ! -f "${SRC_FILE}" || ! -f "${PLIST_FILE}" ]]; then
  echo "Error: Missing macos-mini source files under ${MACOS_DIR}" >&2
  exit 1
fi

APP_BUNDLE="${DIST_DIR}/${APP_NAME}"
MACOS_BIN_DIR="${APP_BUNDLE}/Contents/MacOS"
RESOURCES_DIR="${APP_BUNDLE}/Contents/Resources"
BIN_PATH="${MACOS_BIN_DIR}/${EXEC_NAME}"

rm -rf "${APP_BUNDLE}"
mkdir -p "${MACOS_BIN_DIR}" "${RESOURCES_DIR}"

cp "${PLIST_FILE}" "${APP_BUNDLE}/Contents/Info.plist"
plutil -lint "${APP_BUNDLE}/Contents/Info.plist"
printf 'APPL????' > "${APP_BUNDLE}/Contents/PkgInfo"

if [[ -f "${MACOS_DIR}/AppIcon.icns" ]]; then
  cp "${MACOS_DIR}/AppIcon.icns" "${RESOURCES_DIR}/AppIcon.icns"
elif [[ -f "${REPO_ROOT}/scripts/generate_app_icon.py" ]] && command -v python3 >/dev/null 2>&1; then
  python3 "${REPO_ROOT}/scripts/generate_app_icon.py" --out "${RESOURCES_DIR}/AppIcon.icns"
fi

if [[ -d "${REPO_ROOT}/promptyq_client" ]]; then
  mkdir -p "${RESOURCES_DIR}/client"
  cp -R "${REPO_ROOT}/promptyq_client" "${RESOURCES_DIR}/client/promptyq_client"
  find "${RESOURCES_DIR}/client/promptyq_client" -name '__pycache__' -type d -exec rm -rf {} + 2>/dev/null || true
  if [[ -f "${REPO_ROOT}/promptyq_client/bootstrap_app.py" ]]; then
    cp "${REPO_ROOT}/promptyq_client/bootstrap_app.py" "${RESOURCES_DIR}/client/bootstrap_app.py"
  fi
fi

COMMON_FLAGS=(
  -O
  -framework Cocoa
  -framework QuartzCore
  -framework WebKit
  -framework Carbon
)

CLEANUP_DIRS=()
cleanup() {
  (( ${#CLEANUP_DIRS[@]} == 0 )) && return 0
  local dir
  for dir in "${CLEANUP_DIRS[@]}"; do
    if [[ -n "${dir}" && -d "${dir}" ]]; then
      rm -rf "${dir}"
    fi
  done
  return 0
}
trap cleanup EXIT

echo "Compiling PromptyQ Mini (Swift/AppKit/WKWebView)..."
if [[ "${UNIVERSAL}" -eq 1 ]]; then
  TMP_BUILD="$(mktemp -d)"
  CLEANUP_DIRS+=("${TMP_BUILD}")
  swiftc "${COMMON_FLAGS[@]}" -target arm64-apple-macos13.0 "${SRC_FILE}" -o "${TMP_BUILD}/${EXEC_NAME}-arm64"
  swiftc "${COMMON_FLAGS[@]}" -target x86_64-apple-macos13.0 "${SRC_FILE}" -o "${TMP_BUILD}/${EXEC_NAME}-x86_64"
  lipo -create "${TMP_BUILD}/${EXEC_NAME}-arm64" "${TMP_BUILD}/${EXEC_NAME}-x86_64" -output "${BIN_PATH}"
else
  swiftc "${COMMON_FLAGS[@]}" "${SRC_FILE}" -o "${BIN_PATH}"
fi

chmod +x "${BIN_PATH}"

if command -v codesign >/dev/null 2>&1; then
  codesign --force --deep --sign - "${APP_BUNDLE}" >/dev/null 2>&1 || true
fi

BIN_SIZE="$(du -sh "${APP_BUNDLE}" | awk '{print $1}')"
echo "Built: ${APP_BUNDLE} (${BIN_SIZE})"

if [[ "${BUILD_DMG}" -eq 1 ]]; then
  if ! command -v hdiutil >/dev/null 2>&1; then
    echo "Error: hdiutil not available to create DMG." >&2
    exit 1
  fi
  DMG_PATH="${DIST_DIR}/${DMG_NAME}"
  STAGE_DIR="$(mktemp -d)"
  CLEANUP_DIRS+=("${STAGE_DIR}")
  cp -R "${APP_BUNDLE}" "${STAGE_DIR}/"
  ln -s /Applications "${STAGE_DIR}/Applications"
  rm -f "${DMG_PATH}"
  hdiutil create \
    -volname "PromptyQ" \
    -srcfolder "${STAGE_DIR}" \
    -ov \
    -format UDZO \
    "${DMG_PATH}" >/dev/null
  DMG_SIZE="$(du -sh "${DMG_PATH}" | awk '{print $1}')"
  echo "Packaged DMG: ${DMG_PATH} (${DMG_SIZE})"
fi

echo ""
echo "Launch now:"
echo "  open \"${APP_BUNDLE}\""
echo "Press Cmd+Shift+P anywhere to toggle the floating sidebar."
