# Security Policy

## Supported Versions

Security fixes are applied to the current `3.x` release line on `main`:

| Version | Supported |
| --- | --- |
| `3.x` (`main`) | Yes |
| `< 3.0` | No |

---

## Reporting a Vulnerability

**Please do not report security vulnerabilities in public GitHub issues.**

Report security issues privately via GitHub Security Advisories:

- **Private disclosure form:** https://github.com/Fender2003/promptyq/security/advisories/new

Please include:
- Affected component(s) (`promptyq_client`, `install.sh`, `macos-mini`, or `vscode-extension`).
- Minimal reproduction steps or proof-of-concept.
- Potential impact and any suggested remediation.

We aim to acknowledge reports within **72 hours**.

---

## Client Security & Privacy Model

- **Strict Per-Repository Opt-In**: Local hooks and transcript tailers ignore all repositories until you explicitly enable them (`pq enable`).
- **Client-Side Secret Redaction**: Common API keys, bearer tokens, URL credentials, and PEM private keys are redacted locally before writing to `~/.promptyq/spool.sqlite3` or uploading.
- **Metadata-Only Image Attachments**: Raw image pixels are never stored or uploaded; only header dimensions, byte size, MIME type, and intent hints are kept.
- **Transport Security**: Remote server endpoints must use `https://`. Plain `http://` is only permitted for loopback (`127.0.0.1`, `localhost`, `::1`).
- **Safe Local Updates**: `pq update` only reads semver metadata from `/api/v3/client/version` and runs hardcoded local `git pull --ff-only` + `./install.sh --no-launch`; it never executes arbitrary commands from a server.
- **Owner-Only File Permissions (`0600`)**: Config, project registries, spool databases, HMAC signing keys, and raw `pq-run` logs under `~/.promptyq/` are written with mode `0600`.
