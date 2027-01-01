import { builtinAccount, workerFolder, loginHint, accountHome } from '../accounts'
import legacy from '../../patterns/claude2.json'
import { ClaudeAccountAdapter } from './claude-account'
import type { Rule } from '../classify'
import patterns from '../../patterns/claude.json'

export class ClaudeAdapter extends ClaudeAccountAdapter {
  constructor(a = builtinAccount('claude')) {
    const home = accountHome(a)
    super({
      name: a.id,
      tokenVar: a.token!,
      setupCommand: loginHint('CLAUDE_CONFIG_DIR', home, 'claude setup-token'),
      configDir: workerFolder(a),
      patterns: (a.id === 'claude2' ? legacy : patterns) as { rules: Rule[] }
    })
  }
}
