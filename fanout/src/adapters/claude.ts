import { ClaudeAccountAdapter } from './claude-account'
import type { Rule } from '../classify'
import patterns from '../../patterns/claude.json'

/** The main Claude account. */
export class ClaudeAdapter extends ClaudeAccountAdapter {
  constructor() {
    super({
      name: 'claude',
      tokenVar: 'CLAUDE_OAUTH_TOKEN',
      setupCommand: 'claude setup-token',
      // `.claude-fanout` belongs to the meta, river and openrouter-fanout workers.
      configDir: '.claude-main-fanout',
      patterns: patterns as { rules: Rule[] }
    })
  }
}
