import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

if __package__:
    from .inventory import collect
else:
    from inventory import collect


class InventoryTest(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name)
        self.bin = self.home / "bin"
        self.bin.mkdir()
        env = patch.dict(os.environ, {"PATH": str(self.bin), "SECRET": "private"}, clear=True)
        env.start()
        self.addCleanup(env.stop)

    def file(self, name, contents="private"):
        path = self.home / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(contents)
        return path

    def test_sources(self):
        skill = self.file(".agents/skills/demo/SKILL.md").parent
        self.file(".agents/.skill-lock.json",
                  '{"skills":{"demo":{"source":"private"},"gone":{}}}')
        self.file(".codex-3/config.toml")
        self.file(".claude-2/settings.json")
        self.file(".codex/skills/demo/SKILL.md", "changed")
        self.file(".claude/skills/extra/SKILL.md")
        self.file(".hermes/skills/category/extra/SKILL.md")
        self.file(".codex/plugins/cache/vendor/name/1/skills/native/SKILL.md")
        (self.home / ".claude/skills/demo").symlink_to(skill)
        (self.home / ".claude/skills/missing").symlink_to("not-here")
        (self.home / ".claude/skills/outside").symlink_to("/")
        report = collect(self.home)
        self.assertEqual(report, collect(self.home))
        self.assertNotIn("private", json.dumps(report))
        self.assertNotIn(str(self.home), json.dumps(report))
        profiles = {row["profile"] for row in report["harnesses"]}
        self.assertEqual(len(profiles), 12)
        self.assertTrue({"codex-3", "claude-2"} <= profiles)
        skills = report["skills"]
        self.assertEqual(len(skills["sources"]), 5)
        self.assertEqual(skills["drift"], ["demo"])
        self.assertEqual(skills["duplicates"], ["extra"])
        self.assertEqual(skills["stale_lock"], ["gone"])
        self.assertEqual(skills["broken_links"], ["claude/skills/missing"])
        self.assertEqual(skills["blocked"], ["claude/skills/outside"])
        self.assertIn("plugin", {s["owner"] for s in skills["sources"]})
        self.assertTrue(report["recommendations"])

    def cli(self, version, body="exit 1"):
        self.file(".local/lib/agent-ops/checker/node_modules/.bin/skills", f"""#!/bin/sh
[ -z "$SECRET" ] || exit 5
echo "$*" >> "$HOME/calls"
if [ "$1" = "--version" ]; then echo '{version}'; exit 0; fi
{body}
""").chmod(0o700)

    def test_guard(self):
        calls = self.home / "calls"
        self.cli("1.12.1")
        self.assertEqual(collect(self.home)["updates"]["status"], "offline")
        self.assertFalse(calls.exists())
        self.assertEqual(collect(self.home, True)["updates"]["status"], "unsupported")
        self.cli("1.12.2-rc")
        self.assertEqual(collect(self.home, True)["updates"]["status"], "unknown-version")
        self.assertEqual(calls.read_text().splitlines(), ["--version", "--version"])

    def test_check(self):
        data = [{"status": s, "url": "private"} for s in
                ("modified", "outdated", "missing", "skipped", "failed")]
        self.cli("1.12.2", f"echo '{json.dumps(data)}'")
        result = collect(self.home, True)["updates"]
        self.assertEqual(result["counts"], {r["status"]: 1 for r in data})
        self.assertNotIn("private", json.dumps(result))
        self.assertEqual((self.home / "calls").read_text().splitlines(),
                         ["--version", "check -g --json"])
        for body, expected in (("echo private", "failed"), ("exit 1", "failed"),
                               ("echo '{}'", "unknown-schema")):
            self.cli("1.13.0", body)
            self.assertEqual(collect(self.home, True)["updates"]["status"], expected)
