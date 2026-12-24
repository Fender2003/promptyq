#!/usr/bin/env bash
# PromptyQ Open-Source Thin Client Installer (macOS & Linux, zero sudo, pure Python stdlib)
#
# Remote 1-liner:
#   curl -fsSL https://raw.githubusercontent.com/Fender2003/promptyq/main/install.sh | bash
#
# Point directly at a hosted or self-hosted PromptyQ server:
#   curl -fsSL https://raw.githubusercontent.com/Fender2003/promptyq/main/install.sh | bash -s -- --server https://your-promptyq-server.example.com
#
# Uninstall (preserves ~/.promptyq local data unless --purge is passed):
#   ./install.sh --uninstall
set -euo pipefail

PROMPTYQ_HOME="${HOME:-}/.promptyq"
INSTALL_DIR="${PROMPTYQ_HOME}/app"
DIR_EXPLICIT=0
SERVER_EXPLICIT=0
DEFAULT_HOSTED_SERVER_URL="https://v3.92-5-14-65.sslip.io"
if [[ -n "${PROMPTYQ_SERVER_URL:-}" ]]; then
  SERVER_URL="${PROMPTYQ_SERVER_URL}"
  SERVER_EXPLICIT=1
else
  SERVER_URL="${DEFAULT_HOSTED_SERVER_URL}"
fi
BRANCH="main"
REPO_URL="https://github.com/Fender2003/promptyq.git"
NO_LAUNCH=0
NO_APP=0
UNINSTALL=0
PURGE=0

usage() {
  cat <<'EOF'
PromptyQ Thin Client Installer (MIT Open Source, zero sudo, zero ML/server deps)

Usage:
  install.sh [options]

Options:
  --server <url>    PromptyQ server URL (default: https://v3.92-5-14-65.sslip.io)
  --local           Point at a local self-hosted PromptyQ server (http://127.0.0.1:8765)
  --dir <path>      Clone/install directory (default: ~/.promptyq/app)
  --branch <name>   Git branch to install when cloning (default: main)
  --repo <url>      Git repository URL (default: https://github.com/Fender2003/promptyq.git)
  --no-launch       Install everything without opening PromptyQ / browser
  --no-app          Skip compiling PromptyQ.app on macOS (use browser /mini instead)
  --uninstall       Remove client checkout, venv, PromptyQ.app, and symlinks (keeps local config/spool)
  --purge           With --uninstall, also delete ~/.promptyq config, registry, and SQLite spool
  -h, --help        Show this help message
EOF
}

log_info() {
  printf '==> %s\n' "$*"
}

log_ok() {
  printf '  ✓ %s\n' "$*"
}

log_warn() {
  printf '  ! %s\n' "$*" >&2
}

die() {
  printf 'Error: %s\n' "$*" >&2
  exit 1
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --server)
      [[ $# -ge 2 && -n "${2:-}" ]] || die "--server requires a URL"
      SERVER_URL="$2"
      SERVER_EXPLICIT=1
      shift 2
      ;;
    --server=*)
      SERVER_URL="${1#--server=}"
      [[ -n "${SERVER_URL}" ]] || die "--server requires a URL"
      SERVER_EXPLICIT=1
      shift
      ;;
    --local)
      SERVER_URL="http://127.0.0.1:8765"
      SERVER_EXPLICIT=1
      shift
      ;;
    --dir)
      [[ $# -ge 2 && -n "${2:-}" ]] || die "--dir requires a path"
      INSTALL_DIR="$2"
      DIR_EXPLICIT=1
      shift 2
      ;;
    --dir=*)
      INSTALL_DIR="${1#--dir=}"
      [[ -n "${INSTALL_DIR}" ]] || die "--dir requires a path"
      DIR_EXPLICIT=1
      shift
      ;;
    --branch)
      [[ $# -ge 2 && -n "${2:-}" ]] || die "--branch requires a branch name"
      BRANCH="$2"
      shift 2
      ;;
    --branch=*)
      BRANCH="${1#--branch=}"
      [[ -n "${BRANCH}" ]] || die "--branch requires a branch name"
      shift
      ;;
    --repo)
      [[ $# -ge 2 && -n "${2:-}" ]] || die "--repo requires a repository URL"
      REPO_URL="$2"
      shift 2
      ;;
    --repo=*)
      REPO_URL="${1#--repo=}"
      [[ -n "${REPO_URL}" ]] || die "--repo requires a repository URL"
      shift
      ;;
    --no-launch)
      NO_LAUNCH=1
      shift
      ;;
    --no-app)
      NO_APP=1
      shift
      ;;
    --uninstall)
      UNINSTALL=1
      shift
      ;;
    --purge)
      PURGE=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      die "Unknown option: $1 (run with --help for usage)"
      ;;
  esac
done

validate_inputs() {
  if [[ -z "${HOME:-}" || "${HOME}" == "/" ]]; then
    die "HOME must be set to a valid user home directory (not empty or '/')."
  fi
  if [[ -z "${INSTALL_DIR}" || "${INSTALL_DIR}" == "/" || "${INSTALL_DIR}" == -* ]]; then
    die "Invalid --dir '${INSTALL_DIR}'."
  fi
  if [[ "${BRANCH}" == -* || -z "${BRANCH}" ]]; then
    die "Invalid --branch '${BRANCH}'."
  fi
  SERVER_URL="${SERVER_URL%/}"
  case "${SERVER_URL}" in
    https://*|http://127.0.0.1:*|http://127.0.0.1|http://localhost:*|http://localhost|http://\[::1\]:*|http://\[::1\])
      ;;
    *)
      die "Invalid --server '${SERVER_URL}'. Remote servers must use https:// (plain http:// is allowed only for loopback)."
      ;;
  esac
  case "${REPO_URL}" in
    https://*|http://127.0.0.1:*|http://127.0.0.1/*|http://localhost:*|http://localhost/*|git@*|file://*)
      ;;
    *)
      if [[ ! -d "${REPO_URL}" ]]; then
        die "Invalid --repo '${REPO_URL}'. Use an https://, git@, loopback http://, or local directory URL."
      fi
      ;;
  esac
}

remove_symlink_if_ours() {
  local link_path="$1"
  if [[ -L "${link_path}" ]]; then
    local target
    target="$(readlink "${link_path}" || true)"
    case "${target}" in
      "${PROMPTYQ_HOME}"/*)
        rm -f "${link_path}"
        log_ok "Removed symlink ${link_path}"
        ;;
    esac
  fi
}

run_uninstall() {
  log_info "Uninstalling PromptyQ Thin Client..."

  if command -v pkill >/dev/null 2>&1; then
    pkill -x PromptyQMini >/dev/null 2>&1 || true
  fi

  local pq_bin=""
  for cand in "${PROMPTYQ_HOME}/bin/pq" "${PROMPTYQ_HOME}/venv/bin/pq"; do
    if [[ -x "${cand}" ]]; then
      pq_bin="${cand}"
      break
    fi
  done
  if [[ -n "${pq_bin}" ]]; then
    "${pq_bin}" init --uninstall >/dev/null 2>&1 || true
    log_ok "Removed PromptyQ hooks and managed skills"
  fi

  if [[ -d "${HOME}/Applications/PromptyQ.app" ]]; then
    rm -rf "${HOME}/Applications/PromptyQ.app"
    log_ok "Removed ${HOME}/Applications/PromptyQ.app"
  fi
  if [[ -d "${HOME}/Applications/PromptyQ Mini.app" ]]; then
    rm -rf "${HOME}/Applications/PromptyQ Mini.app"
    log_ok "Removed legacy ${HOME}/Applications/PromptyQ Mini.app"
  fi

  remove_symlink_if_ours "${HOME}/.local/bin/pq"
  remove_symlink_if_ours "${HOME}/.local/bin/pq-run"
  remove_symlink_if_ours "${PROMPTYQ_HOME}/bin/pq"
  remove_symlink_if_ours "${PROMPTYQ_HOME}/bin/pq-run"
  if [[ -d "${PROMPTYQ_HOME}/bin" ]]; then
    rmdir "${PROMPTYQ_HOME}/bin" >/dev/null 2>&1 || true
  fi

  if [[ -d "${PROMPTYQ_HOME}/venv" ]]; then
    rm -rf "${PROMPTYQ_HOME}/venv"
    log_ok "Removed ${PROMPTYQ_HOME}/venv"
  fi

  if [[ -d "${PROMPTYQ_HOME}/app" ]]; then
    rm -rf "${PROMPTYQ_HOME}/app"
    log_ok "Removed ${PROMPTYQ_HOME}/app"
  fi

  if [[ "${PURGE}" -eq 1 ]]; then
    rm -f \
      "${PROMPTYQ_HOME}/spool.sqlite3" \
      "${PROMPTYQ_HOME}/spool.sqlite3-wal" \
      "${PROMPTYQ_HOME}/spool.sqlite3-shm" \
      "${PROMPTYQ_HOME}/tailer_offsets.sqlite3" \
      "${PROMPTYQ_HOME}/tailer_offsets.sqlite3-wal" \
      "${PROMPTYQ_HOME}/tailer_offsets.sqlite3-shm" \
      "${PROMPTYQ_HOME}/config.json" \
      "${PROMPTYQ_HOME}/projects.json" \
      "${PROMPTYQ_HOME}/receipt_hmac.key" \
      "${PROMPTYQ_HOME}/pq-hooks.log" \
      "${PROMPTYQ_HOME}/pq-tailer.log"
    rm -rf "${PROMPTYQ_HOME}/score_cache"
    log_ok "Purged local spool, config, and registry under ${PROMPTYQ_HOME}"
  else
    log_ok "Preserved local config and spool under ${PROMPTYQ_HOME} (pass --purge with --uninstall to delete)"
  fi

  printf '\nPromptyQ Thin Client uninstalled cleanly.\n'
}

find_python310() {
  local cand
  for cand in python3 python3.13 python3.12 python3.11 python3.10; do
    if command -v "${cand}" >/dev/null 2>&1; then
      if "${cand}" -c 'import sys; raise SystemExit(0 if sys.version_info >= (3, 10) else 1)' >/dev/null 2>&1; then
        command -v "${cand}"
        return 0
      fi
    fi
  done
  return 1
}

detect_local_checkout() {
  local script_path="${BASH_SOURCE[0]:-}"
  if [[ -n "${script_path}" && -f "${script_path}" ]]; then
    local script_dir
    script_dir="$(cd "$(dirname "${script_path}")" && pwd)"
    if [[ -f "${script_dir}/pyproject.toml" && -f "${script_dir}/promptyq_client/cli.py" ]]; then
      printf '%s\n' "${script_dir}"
      return 0
    fi
  fi
  if [[ -f "${PWD}/pyproject.toml" && -f "${PWD}/promptyq_client/cli.py" ]]; then
    printf '%s\n' "${PWD}"
    return 0
  fi
  return 1
}

sync_repo() {
  if ! command -v git >/dev/null 2>&1; then
    die "git is required to clone PromptyQ. Install git (macOS: xcode-select --install; Linux: apt/dnf install git) and re-run."
  fi

  if [[ -d "${INSTALL_DIR}/.git" ]]; then
    log_info "Updating existing checkout in ${INSTALL_DIR}..."
    git -C "${INSTALL_DIR}" fetch --depth 1 origin "${BRANCH}"
    git -C "${INSTALL_DIR}" checkout -q -B "${BRANCH}" FETCH_HEAD
    log_ok "Updated ${INSTALL_DIR} (${BRANCH})"
  else
    if [[ -e "${INSTALL_DIR}" && -n "$(ls -A "${INSTALL_DIR}" 2>/dev/null || true)" ]]; then
      die "Install directory '${INSTALL_DIR}' already exists and is not a git checkout. Remove it or pass --dir <path>."
    fi
    log_info "Cloning PromptyQ thin client into ${INSTALL_DIR}..."
    mkdir -p "$(dirname "${INSTALL_DIR}")"
    git clone --depth 1 --branch "${BRANCH}" -- "${REPO_URL}" "${INSTALL_DIR}"
    log_ok "Cloned into ${INSTALL_DIR}"
  fi
}

main() {
  validate_inputs

  if [[ "${UNINSTALL}" -eq 1 ]]; then
    run_uninstall
    exit 0
  fi

  log_info "Checking Python (>= 3.10)..."
  local python_bin=""
  if ! python_bin="$(find_python310)"; then
    local os_name
    os_name="$(uname -s)"
    if [[ "${os_name}" == "Darwin" ]]; then
      die "Python 3.10+ is required. Install with: brew install python@3.12 (or https://www.python.org/downloads/)"
    else
      die "Python 3.10+ is required. Install with: sudo apt install python3 python3-venv (Debian/Ubuntu) or sudo dnf install python3 (Fedora)"
    fi
  fi
  local py_ver
  py_ver="$("${python_bin}" -c 'import sys; print(f"{sys.version_info.major}.{sys.version_info.minor}.{sys.version_info.micro}")')"
  log_ok "Found Python ${py_ver} (${python_bin})"

  local app_src=""
  if [[ "${DIR_EXPLICIT}" -eq 0 ]] && app_src="$(detect_local_checkout)"; then
    log_info "Using local PromptyQ checkout: ${app_src}"
  elif [[ "${DIR_EXPLICIT}" -eq 1 && -f "${INSTALL_DIR}/pyproject.toml" && -f "${INSTALL_DIR}/promptyq_client/cli.py" ]]; then
    app_src="$(cd "${INSTALL_DIR}" && pwd)"
    log_info "Using existing PromptyQ checkout: ${app_src}"
  else
    sync_repo
    app_src="${INSTALL_DIR}"
  fi

  local venv_dir="${PROMPTYQ_HOME}/venv"
  mkdir -p "${PROMPTYQ_HOME}" "${PROMPTYQ_HOME}/bin"

  if [[ ! -x "${venv_dir}/bin/python" ]]; then
    log_info "Creating isolated virtualenv at ${venv_dir}..."
    if ! "${python_bin}" -m venv "${venv_dir}"; then
      die "Failed to create virtualenv. On Debian/Ubuntu install python3-venv (sudo apt install python3-venv) and re-run."
    fi
  else
    log_info "Updating isolated virtualenv at ${venv_dir}..."
  fi

  log_info "Installing promptyq-client (pure Python stdlib, zero external deps)..."
  "${venv_dir}/bin/pip" install --quiet --no-deps --upgrade "${app_src}"

  [[ -x "${venv_dir}/bin/pq" ]] || die "Installation finished but ${venv_dir}/bin/pq was not created."
  log_ok "Installed pq and pq-run in ${venv_dir}"

  ln -sfn "${venv_dir}/bin/pq" "${PROMPTYQ_HOME}/bin/pq"
  ln -sfn "${venv_dir}/bin/pq-run" "${PROMPTYQ_HOME}/bin/pq-run"
  log_ok "Linked ${PROMPTYQ_HOME}/bin/pq and ${PROMPTYQ_HOME}/bin/pq-run"

  local local_bin_linked=0
  if mkdir -p "${HOME}/.local/bin" 2>/dev/null && [[ -w "${HOME}/.local/bin" ]]; then
    ln -sfn "${venv_dir}/bin/pq" "${HOME}/.local/bin/pq"
    ln -sfn "${venv_dir}/bin/pq-run" "${HOME}/.local/bin/pq-run"
    local_bin_linked=1
    log_ok "Linked ${HOME}/.local/bin/pq and ${HOME}/.local/bin/pq-run"
  fi

  local existing_server_url=""
  if [[ "${SERVER_EXPLICIT}" -eq 0 && -f "${PROMPTYQ_HOME}/config.json" ]]; then
    existing_server_url="$("${venv_dir}/bin/python" -c 'import json, pathlib, sys
from urllib.parse import urlparse
p = pathlib.Path(sys.argv[1])
try:
    d = json.loads(p.read_text(encoding="utf-8"))
    u = str(d.get("server_url") or "").strip().rstrip("/") if isinstance(d, dict) else ""
    if u:
        parsed = urlparse(u)
        host = (parsed.hostname or "").strip().lower()
        if parsed.scheme == "https" and host and host not in {"127.0.0.1", "localhost", "::1"}:
            print(u)
except Exception:
    pass' "${PROMPTYQ_HOME}/config.json" 2>/dev/null || true)"
  fi

  if [[ "${SERVER_EXPLICIT}" -eq 0 && -n "${existing_server_url}" ]]; then
    SERVER_URL="${existing_server_url}"
    log_info "Configuring agent hooks (Claude Code, Codex CLI, Gemini CLI) -> preserving ${SERVER_URL}..."
    "${PROMPTYQ_HOME}/bin/pq" init
  else
    log_info "Configuring agent hooks (Claude Code, Codex CLI, Gemini CLI) -> ${SERVER_URL}..."
    "${PROMPTYQ_HOME}/bin/pq" init --server "${SERVER_URL}"
  fi
  log_ok "Configured hooks with strict per-project opt-in"

  if [[ -f "${PROMPTYQ_HOME}/projects.json" ]]; then
    log_info "Syncing enabled repositories..."
    "${PROMPTYQ_HOME}/bin/pq" tail --once --flush --max-age-days 14 >/dev/null 2>&1 || true
  fi

  local os_name
  os_name="$(uname -s)"
  local mac_app_installed=0
  if [[ "${os_name}" == "Darwin" && "${NO_APP}" -eq 0 ]]; then
    if command -v swiftc >/dev/null 2>&1 && xcode-select -p >/dev/null 2>&1; then
      local build_script="${app_src}/scripts/build-mac-mini.sh"
      if [[ -f "${build_script}" ]]; then
        log_info "Compiling native PromptyQ.app locally (zero Gatekeeper warning)..."
        if bash "${build_script}"; then
          local built_app="${app_src}/macos-mini/dist/PromptyQ.app"
          if [[ -d "${built_app}" ]]; then
            # Ensure AppIcon.icns and bundled client are present inside the .app Resources
            mkdir -p "${built_app}/Contents/Resources/client"
            if [[ -f "${app_src}/macos-mini/AppIcon.icns" ]]; then
              cp "${app_src}/macos-mini/AppIcon.icns" "${built_app}/Contents/Resources/AppIcon.icns"
            elif [[ -f "${app_src}/scripts/generate_app_icon.py" ]]; then
              "${venv_dir}/bin/python" "${app_src}/scripts/generate_app_icon.py" \
                --out "${built_app}/Contents/Resources/AppIcon.icns" >/dev/null 2>&1 || true
            fi
            if [[ -d "${app_src}/promptyq_client" ]]; then
              rm -rf "${built_app}/Contents/Resources/client/promptyq_client"
              cp -R "${app_src}/promptyq_client" "${built_app}/Contents/Resources/client/promptyq_client"
              find "${built_app}/Contents/Resources/client/promptyq_client" -name '__pycache__' -type d -exec rm -rf {} + 2>/dev/null || true
              if [[ -f "${app_src}/promptyq_client/bootstrap_app.py" ]]; then
                cp "${app_src}/promptyq_client/bootstrap_app.py" "${built_app}/Contents/Resources/client/bootstrap_app.py"
              fi
            fi
            if command -v codesign >/dev/null 2>&1; then
              codesign --force --deep --sign - "${built_app}" >/dev/null 2>&1 || true
            fi
            if command -v pkill >/dev/null 2>&1; then
              pkill -x PromptyQMini >/dev/null 2>&1 || true
            fi
            mkdir -p "${HOME}/Applications"
            rm -rf "${HOME}/Applications/PromptyQ.app"
            # Clean up legacy PromptyQ Mini.app so there are no duplicate apps
            if [[ -d "${HOME}/Applications/PromptyQ Mini.app" ]]; then
              rm -rf "${HOME}/Applications/PromptyQ Mini.app"
              log_ok "Removed legacy ${HOME}/Applications/PromptyQ Mini.app"
            fi
            cp -R "${built_app}" "${HOME}/Applications/PromptyQ.app"
            mac_app_installed=1
            log_ok "Installed ${HOME}/Applications/PromptyQ.app"
          else
            log_warn "Build completed but ${built_app} was not found; use browser side panel at ${SERVER_URL}/mini."
          fi
        else
          log_warn "Native PromptyQ.app build failed; use browser side panel at ${SERVER_URL}/mini."
        fi
      fi
    else
      log_warn "Apple swiftc not found. Run 'xcode-select --install' to build the native macOS drawer; using browser side panel at ${SERVER_URL}/mini."
    fi
  fi

  if [[ "${NO_LAUNCH}" -eq 0 ]]; then
    log_info "Opening PromptyQ (${SERVER_URL}/mini)..."
    "${PROMPTYQ_HOME}/bin/pq" mini --url "${SERVER_URL}" || true
  fi

  printf '\nPromptyQ Thin Client is ready!\n'
  printf '  Server     : %s\n' "${SERVER_URL}"
  printf '  Side panel : %s/mini\n' "${SERVER_URL}"
  if [[ "${mac_app_installed}" -eq 1 ]]; then
    printf '  macOS app  : %s/Applications/PromptyQ.app (press Cmd+Shift+P anywhere)\n' "${HOME}"
  fi
  printf '  Next step  : cd <your-repo> && pq enable\n'

  case ":${PATH}:" in
    *":${HOME}/.local/bin:"*|*":${PROMPTYQ_HOME}/bin:"*)
      ;;
    *)
      if [[ "${local_bin_linked}" -eq 1 ]]; then
        printf '\nTip: Add ~/.local/bin to your PATH so `pq` is available in every shell:\n'
        printf '  export PATH="$HOME/.local/bin:$PATH"\n'
      else
        printf '\nTip: Add ~/.promptyq/bin to your PATH so `pq` is available in every shell:\n'
        printf '  export PATH="$HOME/.promptyq/bin:$PATH"\n'
      fi
      ;;
  esac
}

main "$@"
