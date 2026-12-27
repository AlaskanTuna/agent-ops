import json
import os
import tomllib
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

if __package__:
    from .inventory import collect
    from .policy import render
else:
    from inventory import collect
    from policy import render


class PolicyEdgeTest(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name).resolve()
        self.codex = self.home / ".codex/config.toml"
        self.omp = self.home / ".omp/agent/config.yml"
        self.providers = self.omp.with_name("models.yml")
        self.skill = self.home / ".agents/skills/demo/SKILL.md"
        for path in (self.codex, self.omp, self.skill):
            path.parent.mkdir(parents=True, exist_ok=True)
            path.touch()

    def preview(self, policy):
        return render(self.home, policy, "fixture")

    def test_toml_quoted_mcp_section_header_is_disabled(self):
        # Quoted TOML key segments are valid and common for hyphenated
        # server names; disabling must not silently depend on the exact
        # textual form "[mcp_servers.chrome-devtools]".
        self.codex.write_text(
            '[mcp_servers.browsermcp]\n'
            'enabled = true\n'
            '[mcp_servers."chrome-devtools"]\n'
            'enabled = true\n'
            'command = "fixture"\n'
        )
        changes, warnings = self.preview(
            {"codex": {"disable_mcp": ["chrome-devtools"]}})
        self.assertTrue(changes.get(self.codex),
                        f"expected a codex change, got warnings={warnings!r}")
        self.assertEqual(warnings, [])
        parsed = tomllib.loads(changes[self.codex].decode())
        self.assertFalse(parsed["mcp_servers"]["chrome-devtools"]["enabled"])
        self.assertTrue(parsed["mcp_servers"]["browsermcp"]["enabled"])
        self.assertEqual(parsed["mcp_servers"]["chrome-devtools"]["command"],
                         "fixture")

    def test_toml_duplicate_skill_entries_all_disabled(self):
        # Duplicate [[skills.config]] entries for one path are valid TOML.
        # Disabling only the first leaves the skill enabled through the
        # second entry, with no warning.
        path = str(self.skill)
        self.codex.write_text(
            "[[skills.config]]\n"
            f"path = '{path}'\n"
            "enabled = true\n"
            "[[skills.config]]\n"
            f"path = '{path}'\n"
            "enabled = true\n"
            'other = "keep"\n'
        )
        changes, warnings = self.preview(
            {"codex": {"disable_skills": ["demo"]}})
        self.assertTrue(changes.get(self.codex),
                        f"expected a codex change, got warnings={warnings!r}")
        self.assertEqual(warnings, [])
        parsed = tomllib.loads(changes[self.codex].decode())
        entries = [e for e in parsed["skills"]["config"]
                   if e.get("path") == path]
        self.assertEqual(len(entries), 2)
        self.assertTrue(all(e.get("enabled") is False for e in entries),
                        f"duplicate entries not all disabled: {entries!r}")
        self.assertEqual(entries[1].get("other"), "keep")

    def test_yaml_bare_provider_header_is_not_configured(self):
        # A bare "anthropic:" header is a YAML null value, not a configured
        # provider mapping. Its models must not become "allowed" merely
        # because the header line matches a textual pattern.
        self.providers.write_text(
            "providers:\n"
            "  anthropic:\n"
            "  openai:\n"
            "    apiKey: fixture\n"
        )
        self.omp.write_text(
            "enabledModels:\n"
            "  - old/model\n"
        )
        changes, _warnings = self.preview(
            {"omp": {"models": ["anthropic/a"]}})
        self.assertNotIn(
            self.omp, changes,
            "models for a null/unconfigured provider were allowed")

class InventoryEdgeTest(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.outer = Path(tmp.name).resolve()
        self.home = self.outer / "home"
        self.home.mkdir()
        bin_dir = self.outer / "bin"
        bin_dir.mkdir()
        env = patch.dict(os.environ, {"PATH": str(bin_dir)}, clear=True)
        env.start()
        self.addCleanup(env.stop)

    def outside_file(self, content="outside-secret"):
        path = self.outer / "outside.txt"
        path.write_text(content)
        return path

    def test_hardlinked_manifest_is_not_trusted(self):
        # policy._file rejects any file with st_nlink != 1; inventory's
        # manifest reader must likewise not trust a SKILL.md hardlinked
        # from outside home, even though its resolved path is inside.
        outside = self.outside_file()
        manifest_dir = self.home / ".agents/skills/demo"
        manifest_dir.mkdir(parents=True)
        manifest = manifest_dir / "SKILL.md"
        os.link(outside, manifest)
        self.assertEqual(manifest.stat().st_nlink, 2)

        report = collect(self.home)
        locations = [loc["path"]
                     for source in report["skills"]["sources"]
                     for loc in source["locations"]]
        self.assertNotIn("shared/demo", locations)
        self.assertIn("shared/demo", report["skills"]["blocked"])
        self.assertNotIn("outside-secret", json.dumps(report))

    def test_symlink_to_file_is_reported_not_ignored(self):
        # A symlink-to-nowhere skill entry is reported broken, and a
        # symlink to an outside-writing directory is blocked. A symlink
        # to a regular file (here outside home) must not vanish silently.
        outside = self.outside_file()
        skills = self.home / ".agents/skills"
        skills.mkdir(parents=True)
        (skills / "linked-file").symlink_to(outside)

        report = collect(self.home)
        surfaced = report["skills"]["broken_links"] + report["skills"]["blocked"]
        self.assertIn("shared/linked-file", surfaced)


if __name__ == "__main__":
    unittest.main()
