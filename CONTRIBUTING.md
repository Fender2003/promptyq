# Contributing to PromptyQ Thin Client

Thank you for contributing to the open-source PromptyQ thin client!

## Open-Core Scope

This repository is strictly the **MIT-licensed thin client** (`promptyq_client/`, `macos-mini/`, `vscode-extension/`, `install.sh`). Please preserve these invariants on every pull request:

1. **Zero External Python Runtime Dependencies**: `promptyq_client` must stay pure Python 3.10+ standard library (`dependencies = []` in `pyproject.toml`).
2. **Strict Privacy & Security Invariants**:
   - Never capture or upload data for a repository unless it is explicitly opted in (`pq enable`).
   - Run client-side secret redaction and pixel-free image header extraction before any write to SQLite or upload.
   - Keep config, project registry, SQLite spool, tailer offsets, and raw logs at mode `0600`.
   - Refuse plain `http://` for non-loopback hosts.
   - `pq update` must NEVER execute arbitrary commands returned by a server.
3. **Zero Proprietary Engine or Server Files**: Never commit proprietary evaluation engine modules, server control-plane code, `.env` files, `.sqlite3` files, or hardcoded personal IPs / wildcard IP tunnel domains. This is enforced automatically by `tests/test_ip_boundary.py`.

## Local Development & Verification

### Python Thin Client

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install -e ".[dev]"

# Lint
python3 -m pyflakes promptyq_client tests

# Test suite (includes IP-boundary guard)
python3 -m pytest -q -p no:warnings

# Installer syntax check
bash -n install.sh
```

### VS Code Extension (`vscode-extension/`)

```bash
cd vscode-extension
npm ci
npm run build
npx vitest run
```

### Native macOS Drawer (`macos-mini/`)

On macOS with Xcode Command Line Tools (`xcode-select --install`):

```bash
./scripts/build-mac-mini.sh
```
