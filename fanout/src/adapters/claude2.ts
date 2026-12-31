import { ClaudeAccountAdapter } from './claude-account'
import type { Rule } from '../classify'
import patterns from '../../patterns/claude2.json'

/** The second Claude account. */
export class Claude2Adapter extends ClaudeAccountAdapter {
  constructor() {
    super({
      name: 'claude2',
      tokenVar: 'CLAUDE2_OAUTH_TOKEN',
      setupCommand: 'claude2 setup-token',
      configDir: '.claude2-fanout',
      patterns: patterns as { rules: Rule[] }
    })
  }
}
