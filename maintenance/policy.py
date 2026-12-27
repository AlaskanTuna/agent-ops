"""Render local configuration candidates without writing or logging their contents."""

import hashlib
import json
import re
import tomllib
from pathlib import Path


def _file(home, name):
    path = (home / name).resolve(strict=True)
    if not path.is_relative_to(home) or not path.is_file() or path.stat().st_nlink != 1:
        raise ValueError
    return path


def _set(lines, section, key, value, newline):
    """Edit one simple TOML scalar. The caller checks the parsed result."""
    start = 0
    if section:
        headers = [i for i, line in enumerate(lines)
                   if line.split('#')[0].strip().replace('"', '').replace("'", '') == section[0]]
        start = headers[section[1]] + 1
    for i in range(start, len(lines)):
        if lines[i].lstrip().startswith('['):
            break
        match = re.match(rf"""\s*{key}\s*=\s*(true|false|"\w+"|'\w+')""", lines[i])
        if match:
            if match[1].startswith("'"):
                value = value.replace('"', "'")
            lines[i] = lines[i][:match.start(1)] + value + lines[i][match.end(1):]
            return
    if start and not lines[start - 1].endswith('\n'):
        lines[start - 1] += newline
    lines.insert(start, f'{key} = {value}{newline}')


def _codex(home, source, policy, warnings):
    expected = tomllib.loads(source)
    lines = source.splitlines(keepends=True)
    nl = '\r\n' if '\r\n' in source else '\n'
    if 'output_style_sha256' in policy:
        skill = _file(home, '.agents/skills/i-have-adhd/SKILL.md').read_bytes()
        if hashlib.sha256(skill).hexdigest() != policy['output_style_sha256']:
            warnings.append('codex: output style changed, review required')
        elif 'developer_instructions' not in expected:
            body = skill.decode().split('# i-have-adhd\n\n', 1)[1].strip()
            instructions = '# ADHD output style (always on, Codex only)\n\nThese rules are the default for every Codex session. They are the full i-have-adhd skill, so /i-have-adhd is not needed.\n\n' + body + '\n\n## Prose\n\nWrite prose about 80% of the way to ASD-STE100: short sentences, one instruction per sentence, active voice, common words.\n'
            expected['developer_instructions'] = instructions
            lines.insert(0, 'developer_instructions = ' + json.dumps(instructions, ensure_ascii=False) + nl)
    if 'verbosity' in policy:
        if policy['verbosity'] != 'low':
            raise ValueError
        if expected.get('model_verbosity') != 'low':
            expected['model_verbosity'] = 'low'
            _set(lines, None, 'model_verbosity', '"low"', nl)

    servers = expected.get('mcp_servers', {})
    browser = servers.get('browsermcp')
    for name in policy.get('disable_mcp', []):
        if name not in ('chrome-devtools', 'playwright'):
            raise ValueError
        if name not in servers or servers[name].get('enabled') is False:
            continue
        if not browser or browser.get('enabled', True) is not True:
            warnings.append('codex: browsermcp unavailable, kept browser tools')
            break
        servers[name]['enabled'] = False
        _set(lines, (f'[mcp_servers.{name}]', 0), 'enabled', 'false', nl)

    for skill in policy.get('disable_skills', []):
        if not re.fullmatch(r'[a-zA-Z0-9_-]+(?:/[a-zA-Z0-9_-]+)*', skill):
            raise ValueError
        name = f'.agents/skills/{skill}/SKILL.md'
        try:
            _file(home, name)
        except FileNotFoundError:
            warnings.append('codex: excluded skill absent')
            continue
        path = str(home / name)
        configs = expected.setdefault('skills', {}).setdefault('config', [])
        found = False
        for i, entry in enumerate(configs):
            if entry.get('path') == path:
                if entry.get('enabled') is not False:
                    entry['enabled'] = False
                    _set(lines, ('[[skills.config]]', i), 'enabled', 'false', nl)
                found = True
        if not found:
            configs.append({'path': path, 'enabled': False})
            lines.extend([nl, '[[skills.config]]' + nl,
                          'path = ' + json.dumps(path, ensure_ascii=False) + nl,
                          'enabled = false' + nl])
    result = ''.join(lines)
    if tomllib.loads(result) != expected:
        raise ValueError
    return result


def _block(lines, key):
    """Accept only a single top-level YAML block in OMP's native format."""
    matches = []
    for i, line in enumerate(lines):
        if not line.strip() or line.startswith((' ', '#')):
            continue
        if not re.match(r'[\w.-]+:(?:\s|$)', line):
            raise ValueError
        if line.startswith(key + ':'):
            matches.append(i)
    if not matches:
        return None
    if len(matches) != 1 or lines[matches[0]].split('#')[0].strip() != key + ':':
        raise ValueError
    start = end = matches[0] + 1
    while end < len(lines) and (lines[end].startswith((' ', '#')) or not lines[end].strip()):
        end += 1
    return start, end


_MODEL = r'[a-zA-Z0-9_-]+/[a-zA-Z0-9_-][a-zA-Z0-9._-]*'


def _omp(home, source, policy, warnings):
    providers = _file(home, '.omp/agent/models.yml').read_text().splitlines()
    bounds = _block(providers, 'providers')
    if not bounds:
        raise ValueError
    available = set()
    provider = None
    for line in providers[slice(*bounds)]:
        if not line.strip() or line.lstrip().startswith('#'):
            continue
        if not line.startswith('    '):
            provider = re.fullmatch(r'  (anthropic|openai):\s*(?:#.*)?', line)
        elif provider and re.match(r'    apiKey:\s+[^#\s]', line):
            available.add(provider[1])
    models = policy['models']
    if not isinstance(models, list) or any(not re.fullmatch(_MODEL, m) for m in models):
        raise ValueError
    allowed = list(dict.fromkeys(m for m in models if m.split('/')[0] in available))
    if not allowed:
        raise ValueError
    if len(allowed) < len(set(models)):
        warnings.append('omp: skipped models for unconfigured providers')

    nl = '\r\n' if '\r\n' in source else '\n'
    lines = source.splitlines(keepends=True)
    roles = {k: policy[k] for k in ('default', 'smol', 'slow') if k in policy}
    for value in roles.values():
        if not re.fullmatch(_MODEL + r'(?::[a-z]+)?', value) or value.split(':')[0] not in allowed:
            raise ValueError
    for key in ('modelRoles', 'enabledModels'):
        if key == 'modelRoles' and not roles and not _block(lines, key):
            continue
        bounds = _block(lines, key)
        if not bounds:
            if lines and not lines[-1].endswith('\n'):
                lines[-1] += nl
            lines.append(key + ':' + nl)
            bounds = len(lines), len(lines)
        start, end = bounds
        replacement = []
        pending = allowed.copy()
        seen = set()
        for line in lines[start:end]:
            if not line.strip() or line.lstrip().startswith('#'):
                replacement.append(line)
                continue
            if key == 'modelRoles':
                match = re.match(r'  ([\w-]+):\s+', line)
                if not match or match[1] in seen:
                    raise ValueError
                seen.add(match[1])
                if match[1] not in roles:
                    replacement.append(line)
                    continue
                value = roles.pop(match[1])
                prefix = match[0]
            else:
                prefix = '  - '
                value = pending.pop(0) if pending else None
            match = re.fullmatch(re.escape(prefix) + r"""(['"]?)([\w./:-]+)\1([ \t]*(?:#.*)?(?:\r?\n)?)""", line)
            if not match:
                raise ValueError
            if value:
                replacement.append(prefix + match[1] + value + match[1] + match[3])
            elif '#' in match[3]:
                replacement.append('  ' + match[3].lstrip())
        if key == 'modelRoles':
            extra = [f'  {role}: {value}{nl}' for role, value in roles.items()]
        else:
            extra = [f'  - {value}{nl}' for value in pending]
        if extra:
            previous = replacement or lines[:start]
            if not previous[-1].endswith('\n'):
                replacement.append(nl)
        lines[start:end] = replacement + extra
    return ''.join(lines)


def render(home: Path, policy: dict, host: str) -> tuple[dict[Path, bytes], list[str]]:
    """Host overlays are selected upstream. Only return changed, existing files."""
    home = home.resolve(strict=True)
    changes, warnings = {}, []
    for name, filename, renderer in (
        ('codex', '.codex/config.toml', _codex),
        ('omp', '.omp/agent/config.yml', _omp),
    ):
        if not policy.get(name):
            continue
        try:
            path = _file(home, filename)
            original = path.read_bytes()
            candidate = renderer(home, original.decode(), policy[name], warnings).encode()
            if candidate != original:
                changes[path] = candidate
        except FileNotFoundError:
            warnings.append(f'{name}: missing configuration')
        except (OSError, RuntimeError, ValueError, AttributeError, TypeError, LookupError):
            warnings.append(f'{name}: unsafe or unsupported configuration or policy')
    return changes, warnings
