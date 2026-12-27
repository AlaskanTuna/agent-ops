"""Read-only discovery. Filesystem evidence never implies runtime activation."""
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import signal
import subprocess
import select
import time
from collections import Counter, defaultdict

# Separate the discovery roots even where two surfaces share a config directory.
SURFACES = {
    "claude": ("claude", ".claude", ["skills"]),
    "codex": ("codex", ".codex", ["skills"]),
    "gemini": ("gemini", ".gemini", ["skills", "extensions/*/skills"]),
    "agy": ("agy", ".gemini", ["config/skills", "antigravity-cli/skills",
                               "antigravity-cli/builtin/skills"]),
    "antigravity-ide": ("antigravity", ".gemini", ["antigravity/skills"]),
    "opencode": ("opencode", ".config/opencode", ["skills"]),
    "devin": ("devin", ".config/devin", ["skills"]),
    "hermes": ("hermes", ".hermes", ["skills"]),
    "copilot": ("copilot", ".copilot", ["skills"]),
    "omp": ("omp", ".omp", ["agent/skills"]),
}
NAME = re.compile(r"[a-zA-Z0-9_.-]{1,100}")
LIMIT = 4 * 1024 * 1024


def _run(executable, home, *args):
    # Drop credentials, Node preload options and interactive login mechanisms.
    env = {"HOME": str(home), "PATH": str(home / ".local/lib/agent-ops/checker/bin") + ":" + os.environ.get("PATH", os.defpath),
           "CI": "1", "GIT_TERMINAL_PROMPT": "0", "DISABLE_TELEMETRY": "1"}
    with subprocess.Popen([executable, *args], cwd=home, env=env,
                          stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL, start_new_session=True) as child:
        deadline = time.monotonic() + 20
        output = bytearray()
        try:
            while len(output) <= LIMIT:
                remaining = deadline - time.monotonic()
                if remaining <= 0 or not select.select([child.stdout], [], [], remaining)[0]:
                    raise subprocess.TimeoutExpired(args, 20)
                chunk = os.read(child.stdout.fileno(), 65536)
                if not chunk:
                    if child.wait(timeout=max(0, deadline - time.monotonic())) not in (
                            (0, 1) if args[0] == "check" else (0,)):
                        raise ValueError
                    return output.decode().strip()
                output.extend(chunk)
            raise ValueError
        finally:
            if child.returncode is None:
                try:
                    os.killpg(child.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass


def _updates(home):
    pinned = home / ".local/lib/agent-ops/checker/node_modules/.bin/skills"
    executable = str(pinned) if pinned.is_file() else None
    if not executable:
        return {"status": "absent"}
    result = {}
    try:
        version = _run(os.path.abspath(executable), home, "--version")
        match = re.fullmatch(r"v?(\d{1,5}\.\d{1,5}\.\d{1,5})", version)
        if not match:
            return {"status": "unknown-version"}
        result["version"] = match[1]
        if tuple(map(int, match[1].split("."))) < (1, 12, 2):
            return dict(result, status="unsupported")
        data = json.loads(_run(os.path.abspath(executable), home, "check", "-g", "--json"))
        if isinstance(data, dict):
            data = data.get("skills", data.get("results"))
        if not isinstance(data, list):
            return dict(result, status="unknown-schema")
        counts = Counter()
        review = {}
        for row in data:
            if not isinstance(row, dict) or row.get("status") not in (
                    "up_to_date", "up-to-date", "current", "outdated", "modified", "missing",
                    "skipped", "failed", "error", "unknown"):
                return dict(result, status="unknown-schema")
            counts[row["status"]] += 1
            name = row.get('name')
            if isinstance(name, str) and NAME.fullmatch(name) and row['status'] not in ('up_to_date','up-to-date','current'):
                sha = row.get('latestHash')
                review[name] = {'status': row['status'], 'digest': sha if isinstance(sha, str) and
                                re.fullmatch('[0-9a-f]{40,64}', sha) else None}
        return dict(result, status="checked", counts=dict(counts), review=review)
    except subprocess.TimeoutExpired:
        return dict(result, status="timeout")
    except (OSError, ValueError, RecursionError):
        return dict(result, status="failed")


def _read(path, home):
    # Read only a regular, named manifest or lock. Never follow file links.
    if (path.is_symlink() or not path.is_file() or path.stat().st_nlink != 1 or
            home not in path.resolve().parents):
        raise ValueError
    with path.open("rb") as stream:
        data = stream.read(LIMIT + 1)
    if len(data) > LIMIT:
        raise ValueError
    return data


def _lock(home):
    path = home / ".agents/.skill-lock.json"
    if not path.exists():
        return "absent", set()
    try:
        skills = json.loads(_read(path, home))["skills"]
        if isinstance(skills, dict) and all(NAME.fullmatch(k) for k in skills):
            return "present", set(skills)
    except (KeyError, TypeError, OSError, ValueError, RuntimeError):
        pass
    return "unreadable", set()


def collect(home: Path, deep=False):
    home = home.resolve()
    lock_status, locked = _lock(home)
    sources, broken, blocked, rows = {}, [], [], []
    by_name = defaultdict(set)

    def scan(root, label, plugin=False, depth=0):
        count = 0
        try:
            if not root.exists() and not root.is_symlink():
                return 0
            if home not in root.resolve(strict=True).parents:
                blocked.append(label)
                return 0
            entries = sorted(root.iterdir())
        except (OSError, RuntimeError):
            blocked.append(label)
            return 0
        for folder in entries:
            if not NAME.fullmatch(folder.name):
                continue
            location = label + "/" + folder.name
            try:
                if folder.is_symlink() and not folder.exists():
                    broken.append(location)
                    continue
                if not folder.is_dir():
                    if folder.is_symlink():
                        blocked.append(location)
                    continue
                target = folder.resolve(strict=True)
                if home not in target.parents:
                    blocked.append(location)
                    continue
                manifest = target / "SKILL.md"
                if not manifest.exists():
                    if depth < 2:
                        count += scan(folder, location, plugin, depth + 1)
                    continue
                if target not in sources:
                    data = _read(manifest, home)
                    owner = "unknown"
                    if plugin or "plugins" in target.relative_to(home).parts:
                        owner = "plugin"
                    elif any((p / ".git").exists() for p in
                             (target, target.parent, target.parent.parent) if home in p.parents):
                        owner = "git"
                    elif target.parent == home / ".agents/skills" and target.name in locked:
                        owner = "vercel"
                    sources[target] = {
                        "owner": owner, "manifest_sha256": hashlib.sha256(data).hexdigest(),
                        "bytes": len(data), "locations": [],
                    }
                sources[target]["locations"].append({
                    "path": location, "link": folder.is_symlink()})
                by_name[folder.name].add(target)
                count += 1
            except (OSError, ValueError, RuntimeError):
                blocked.append(location)
        return count

    scan(home / ".agents/skills", "shared")
    shared_names = set(by_name)
    for name, (command, base, patterns) in SURFACES.items():
        profiles = [home / base]
        if name in ("codex", "claude"):
            profiles.extend(sorted(p for p in home.glob(base + "*")
                                   if re.fullmatch(re.escape(base) + r"-?\d+", p.name)
                                   and p.is_dir()))
        for profile in profiles:
            label = name + profile.name[len(base):]
            roots = list(patterns)
            if name in ("claude", "codex"):
                roots.append("plugins/cache/*/*/*/skills")
            count = 0
            for pattern in roots:
                for path in sorted(profile.glob(pattern)):
                    relative = path.relative_to(profile)
                    if all(NAME.fullmatch(part) for part in relative.parts):
                        count += scan(path, f"{label}/{relative}", pattern.startswith("plugins/"))
            status = "installed" if shutil.which(command) else "absent"
            if name == "antigravity-ide" and not (os.getenv("DISPLAY") or os.getenv("WAYLAND_DISPLAY")):
                status = "unsupported"
            rows.append({"name": name, "profile": label, "status": status,
                         "profile_present": profile.is_dir(), "activation": "unknown",
                         "skill_count": count})

    duplicates, drift = [], []
    for key, targets in sorted(by_name.items()):
        if len(targets) > 1:
            hashes = {sources[t]["manifest_sha256"] for t in targets}
            (duplicates if len(hashes) == 1 else drift).append(key)
    stale = sorted(locked - shared_names)
    recommendations = []
    if broken or blocked:
        recommendations.append("Check broken or inaccessible skill links before syncing.")
    if drift:
        recommendations.append("Compare differing SKILL.md copies and active plugin versions.")
    if duplicates:
        recommendations.append("Verify duplicate skill activation before changing search paths.")
    if stale or lock_status == "unreadable":
        recommendations.append("Review the global skill lock against shared installs and exclusions.")
    if any(source["owner"] == "unknown" for source in sources.values()):
        recommendations.append("Confirm local skill ownership before enabling updates.")
    return {
        "harnesses": rows,
        "skills": {"sources": list(sources.values()), "duplicates": duplicates,
                   "drift": drift, "broken_links": broken, "blocked": blocked,
                   "lock_status": lock_status, "stale_lock": stale},
        "recommendations": recommendations,
        "updates": _updates(home) if deep else {"status": "offline"},
    }
