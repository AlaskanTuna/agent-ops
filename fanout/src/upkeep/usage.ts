import { readAccounts, recordUsage } from '../usage'
import { registerStep } from './index'

/** One daily snapshot of what is left on every account, so the trend has no gaps. Costs no tokens. */
export function registerUsageStep(): void {
  registerStep('usage', async () => {
    const accounts = await readAccounts()
    recordUsage(accounts)
    const bad = accounts.filter((a) => a.problem).map((a) => a.id)
    return `${accounts.length} accounts${bad.length > 0 ? `, needs attention: ${bad.join(', ')}` : ''}`
  })
}
