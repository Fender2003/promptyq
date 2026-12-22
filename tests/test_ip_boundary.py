"""Strict Open-Core IP-boundary and dependency hygiene guard for promptyq-client.

Ensures that this public MIT-licensed thin-client repository NEVER accidentally
includes proprietary evaluation engine files, server/control-plane modules,
external ML/web runtime dependencies, local databases, secrets, or hardcoded IPs.
"""
from __future__ import annotations

import ast
import ipaddress
import json
import re
import sys
from pathlib import Path
from typing import Set

try:
    import tomllib
except ImportError:  # pragma: no cover
    tomllib = None  # type: ignore[assignment]


REPO_ROOT = Path(__file__).resolve().parent.parent

FORBIDDEN_DIR_NAMES: Set[str] = {
    "evaluation",
    "domain_packs",
    "signals",
}

FORBIDDEN_FILENAMES: Set[str] = {
    # Proprietary evaluation engine
    "mini_coach.py",
    "cycle.py",
    "physics.py",
    "ast_index.py",
    "pillars.py",
    "knowledge_trace.py",
    "project_knowledge.py",
    "mentor.py",
    "policy_compiler.py",
    "voi_gate.py",
    "judge.py",
    "checks.py",
    "evidence.py",
    "store.py",
    "rollup.py",
    "scheduler.py",
    "router.py",
    "session.py",
    # Proprietary server / control plane
    "api.py",
    "db.py",
    "accounts.py",
    "admin.py",
    "admin_dashboard.py",
    "gateway.py",
    "passport.py",
    "passport_page.py",
    "interview.py",
    "interviews.py",
    "interview_page.py",
    "site.py",
    "site_legacy.py",
    "demo_seed.py",
    "web_session.py",
    "vscode_auth.py",
    "mini_page.py",
    "settings_page.py",
    "pq_breakers.py",
    # Secrets / local state
    ".env",
    ".env.local",
    ".dev-server-url",
}

FORBIDDEN_SUFFIXES: Set[str] = {
    ".sqlite3",
    ".sqlite3-wal",
    ".sqlite3-shm",
    ".vsix",
}

FORBIDDEN_DEPS: Set[str] = {
    "fastapi",
    "uvicorn",
    "numpy",
    "scikit-learn",
    "scipy",
    "torch",
    "cryptography",
    "pyyaml",
    "yaml",
    "zstandard",
    "httpx",
    "requests",
    "pydantic",
    "starlette",
}

_SKIP_DIRS = {".git", ".pytest_cache", "__pycache__", "node_modules", ".venv", "venv", "dist"}
_IPV4_RE = re.compile(r"(?<![\d.])(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})(?![\d.])")
_TEXT_EXTS = {
    ".py", ".sh", ".md", ".toml", ".json", ".yml", ".yaml", ".swift",
    ".plist", ".ts", ".tsx", ".js", ".mjs", ".css", ".txt", "",
}

_RFC5737_NETS = (
    ipaddress.ip_network("192.0.2.0/24"),
    ipaddress.ip_network("198.51.100.0/24"),
    ipaddress.ip_network("203.0.113.0/24"),
)


def _iter_repo_files():
    for path in sorted(REPO_ROOT.rglob("*")):
        if any(part in _SKIP_DIRS for part in path.parts):
            continue
        if path.is_file():
            yield path


def test_zero_proprietary_directories_or_files() -> None:
    found_dirs = []
    found_files = []
    for path in sorted(REPO_ROOT.rglob("*")):
        if any(part in _SKIP_DIRS for part in path.parts):
            continue
        if path.is_dir() and path.name in FORBIDDEN_DIR_NAMES:
            found_dirs.append(str(path.relative_to(REPO_ROOT)))
        elif path.is_file():
            if path.name in FORBIDDEN_FILENAMES or path.suffix in FORBIDDEN_SUFFIXES:
                found_files.append(str(path.relative_to(REPO_ROOT)))

    assert not found_dirs, f"Forbidden proprietary directories found: {found_dirs}"
    assert not found_files, f"Forbidden proprietary/state files found: {found_files}"


def test_pyproject_has_zero_runtime_dependencies() -> None:
    pyproject_path = REPO_ROOT / "pyproject.toml"
    assert pyproject_path.is_file()
    raw = pyproject_path.read_text(encoding="utf-8")

    if tomllib is not None:
        data = tomllib.loads(raw)
        deps = data.get("project", {}).get("dependencies", [])
        assert deps == [], f"promptyq-client must have ZERO runtime dependencies, got: {deps}"
    else:
        assert "dependencies = []" in raw

    low = raw.lower()
    for dep in FORBIDDEN_DEPS:
        assert dep not in low, f"Forbidden ML/server dependency '{dep}' referenced in pyproject.toml"


def test_promptyq_client_imports_only_stdlib() -> None:
    """Every module in promptyq_client/ must import ONLY Python stdlib or promptyq_client."""
    stdlib = set(sys.stdlib_module_names) | {"promptyq_client"}
    pkg_dir = REPO_ROOT / "promptyq_client"
    violations = []

    for py_file in sorted(pkg_dir.rglob("*.py")):
        tree = ast.parse(py_file.read_text(encoding="utf-8"), filename=str(py_file))
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                for alias in node.names:
                    top = alias.name.split(".", 1)[0]
                    if top not in stdlib:
                        violations.append(f"{py_file.relative_to(REPO_ROOT)}:{node.lineno} imports {alias.name}")
            elif isinstance(node, ast.ImportFrom):
                if node.level > 0:
                    continue  # relative import inside promptyq_client
                if node.module:
                    top = node.module.split(".", 1)[0]
                    if top not in stdlib:
                        violations.append(f"{py_file.relative_to(REPO_ROOT)}:{node.lineno} imports {node.module}")

    assert not violations, f"Non-stdlib imports in promptyq_client/: {violations}"


def test_zero_hardcoded_ips_or_sslip_domains() -> None:
    """Reject wildcard IP tunnel domains and non-loopback IPv4 literals across the entire repository.

    Allowlists ONLY the single exact official hosted beta endpoint `https://v3.92-5-14-65.sslip.io`
    while still strictly rejecting raw non-loopback IPv4 literals, the v2 host without `v3.`,
    and any other wildcard IP tunnel domains.
    """
    forbidden_domain = "sslip" + ".io"
    forbidden_personal_ip = ".".join(["92", "5", "14", "65"])
    allowed_hosted_origin = "https://v3." + "-".join(["92", "5", "14", "65"]) + "." + forbidden_domain
    violations = []

    for path in _iter_repo_files():
        rel = path.relative_to(REPO_ROOT)
        if path.name == "package-lock.json":
            continue
        if path.suffix.lower() not in _TEXT_EXTS:
            continue
        try:
            text = path.read_text(encoding="utf-8", errors="ignore")
        except OSError:
            continue

        # Strip ONLY the exact official hosted beta URL before checking for forbidden wildcard hosts.
        sanitized = text.replace(allowed_hosted_origin, "")
        if forbidden_domain in sanitized.lower():
            violations.append(f"{rel}: contains forbidden domain '{forbidden_domain}'")
        if forbidden_personal_ip in text:
            violations.append(f"{rel}: contains forbidden personal IP")

        in_test_file = "tests" in rel.parts
        for m in _IPV4_RE.finditer(text):
            ip_str = m.group(1)
            try:
                addr = ipaddress.IPv4Address(ip_str)
            except ValueError:
                continue
            if addr.is_loopback or str(addr) == "0.0.0.0":
                continue
            # Allow standard RFC 5737 documentation/test IPs strictly inside test files.
            if in_test_file and any(addr in net for net in _RFC5737_NETS):
                continue
            violations.append(f"{rel}: non-loopback IPv4 literal '{ip_str}'")

    assert not violations, f"Hardcoded IP / forbidden domain violations: {violations}"


def test_mit_license_and_zero_private_repo_links() -> None:
    """Verify MIT license consistency across root + vscode-extension and zero private-repo links."""
    root_license = (REPO_ROOT / "LICENSE").read_text(encoding="utf-8")
    ext_license = (REPO_ROOT / "vscode-extension" / "LICENSE").read_text(encoding="utf-8")
    assert "MIT License" in root_license
    assert "MIT License" in ext_license
    assert "proprietary" not in ext_license.lower()
    assert ext_license.strip() == root_license.strip()

    ext_pkg = json.loads((REPO_ROOT / "vscode-extension" / "package.json").read_text(encoding="utf-8"))
    assert ext_pkg.get("license") == "MIT"

    forbidden_private_link = "github.com/Fender2003/" + "promptIQ_3.0"
    offenders = []
    for path in _iter_repo_files():
        if path.name == "package-lock.json":
            continue
        if path.suffix.lower() not in _TEXT_EXTS:
            continue
        try:
            text = path.read_text(encoding="utf-8", errors="ignore")
        except OSError:
            continue
        if forbidden_private_link.lower() in text.lower():
            offenders.append(str(path.relative_to(REPO_ROOT)))
    assert not offenders, f"Private repository links found in public client repo: {offenders}"
