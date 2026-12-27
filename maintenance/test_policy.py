import tempfile
import tomllib
import unittest
from pathlib import Path

if __package__:
    from .policy import render
else:
    from policy import render


class RenderTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name).resolve()
        self.codex = self.home / '.codex/config.toml'
        self.omp = self.home / '.omp/agent/config.yml'
        self.providers = self.omp.with_name('models.yml')
        self.skill = self.home / '.agents/skills/superpowers/using-superpowers/SKILL.md'
        for path in [self.codex, self.omp, self.skill]:
            path.parent.mkdir(parents=True)
            path.touch()
        self.policy = {'codex': {
            'disable_skills': ['superpowers/using-superpowers'],
            'disable_mcp': ['chrome-devtools', 'playwright'],
            'verbosity': 'low',
        }}

    def preview(self):
        return render(self.home, self.policy, 'fixture')

    def test_codex(self):
        source = """model_verbosity = 'high'  # comment
[[skills.config]]
path = "alias"
enabled = true
[mcp_servers.browsermcp]
command = "local"
[mcp_servers.playwright]
enabled = true # local
[mcp_servers.chrome-devtools]
command = 'test'
[mcp_servers.chrome-devtools.env]
TOKEN = "fixture"
"""
        self.codex.write_text(source)
        changes, warnings = self.preview()
        self.assertEqual(warnings, [])
        self.assertEqual(self.codex.read_text(), source)
        result = changes[self.codex].decode()
        self.assertIn("model_verbosity = 'low'  # comment", result)
        self.assertIn('enabled = false # local', result)
        parsed = tomllib.loads(result)
        self.assertEqual(parsed['skills']['config'], [
            {'path': 'alias', 'enabled': True}, {'path': str(self.skill), 'enabled': False}])
        self.assertFalse(parsed['mcp_servers']['chrome-devtools']['enabled'])
        self.assertIn('TOKEN = "fixture"', result)
        self.codex.write_text(result)
        self.assertEqual(self.preview(), ({}, []))

    def test_disabled_browser_keeps_playwright(self):
        self.codex.write_text(f"""[[skills.config]]
path = '{self.skill}'
enabled = true
[mcp_servers.browsermcp]
enabled = false
[mcp_servers.playwright]
enabled = true
""")
        changes, warnings = self.preview()
        self.assertTrue(warnings)
        parsed = tomllib.loads(changes[self.codex].decode())
        self.assertTrue(parsed['mcp_servers']['playwright']['enabled'])
        self.assertEqual(parsed['skills']['config'], [{'path': str(self.skill), 'enabled': False}])

    def test_unsafe_inputs(self):
        self.codex.write_text('secret = "fixture')
        changes, warnings = self.preview()
        self.assertFalse(changes)
        self.assertTrue(warnings)
        self.assertNotIn('fixture', str(warnings))
        self.codex.write_text('')
        self.policy['codex']['disable_skills'] = ['../../outside']
        self.assertFalse(self.preview()[0])
        self.policy['codex']['disable_skills'] = []
        self.codex.unlink()
        with tempfile.TemporaryDirectory() as outside:
            file = Path(outside) / 'config.toml'
            file.touch()
            self.codex.symlink_to(file)
            self.assertFalse(self.preview()[0])

    def test_omp(self):
        self.policy = {'omp': {'default': 'anthropic/a:xhigh', 'smol': 'anthropic/b',
                               'slow': 'anthropic/a:high',
                               'models': ['anthropic/a', 'openai/c', 'anthropic/b']}}
        self.providers.write_text('providers:\n  anthropic:\n    apiKey: fixture\n')
        self.omp.write_text("""modelRoles:
  default: 'anthropic/old'  # keep
  custom: local/model
enabledModels:
  - anthropic/old
theme:
  dark: test
""")
        changes, warnings = self.preview()
        self.assertTrue(warnings)
        self.assertNotIn('fixture', str(warnings))
        self.assertEqual(list(changes), [self.omp])
        self.assertEqual(changes[self.omp].decode(), """modelRoles:
  default: 'anthropic/a:xhigh'  # keep
  custom: local/model
  smol: anthropic/b
  slow: anthropic/a:high
enabledModels:
  - anthropic/a
  - anthropic/b
theme:
  dark: test
""")
        self.omp.write_bytes(changes[self.omp])
        self.assertFalse(self.preview()[0])
        self.providers.write_text('providers:\n  anthropic:\n    apiKey: fixture\n  openai:\n    apiKey: fixture\n')
        self.assertIn(b'  - openai/c\n', self.preview()[0][self.omp])

    def test_unsupported_yaml(self):
        self.policy = {'omp': {'models': ['anthropic/a']}}
        self.providers.write_text('providers:\n  anthropic:\n    apiKey: fixture\n')
        for text in ['"enabledModels": []', 'enabledModels: [old]\n', 'enabledModels:\nenabledModels:\n', 'modelRoles:\n  default: |\n    secret\n']:
            self.omp.write_text(text)
            self.assertFalse(self.preview()[0])
