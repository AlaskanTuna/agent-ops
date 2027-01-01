import type { Adapter, BuildInput, BuiltCommand, Classified, RunOutput, Usage } from './types'
import { SkipCandidate } from './types'
import { CodexAdapter } from './codex'
import { AgyAdapter } from './agy'
import { FakeAdapter } from './fake'
import { MetaAdapter } from './meta'
import { RiverAdapter } from './river'
import { OpenRouterFanoutAdapter } from './openrouter-fanout'
import { ModelScopeAdapter } from './modelscope'
import { OpenCodeAdapter } from './opencode'
import { OmpAdapter } from './omp'
import { ClaudeAdapter } from './claude'
import { historicalAccount, type Agent, type Account } from '../accounts'

class UnwiredAdapter implements Adapter {
  readonly name: string

  constructor(harness: string) {
    this.name = harness
  }

  build(_i: BuildInput): BuiltCommand {
    throw new SkipCandidate(`${this.name}: no adapter wired yet`)
  }

  classify(_r: RunOutput, _nowMs: number): Classified {
    return { outcome: 'unknown' }
  }

  usage(_stdout: string): Usage | undefined {
    return undefined
  }

  async listModels() {
    return []
  }

  async preflight() {
    return { ok: true } as const
  }
}

const adapters: Record<Agent, new (a: Account) => Adapter> = {
  codex: CodexAdapter,
  claude: ClaudeAdapter,
  agy: AgyAdapter,
  opencode: OpenCodeAdapter,
  meta: MetaAdapter,
  river: RiverAdapter,
  'openrouter-fanout': OpenRouterFanoutAdapter,
  modelscope: ModelScopeAdapter,
  omp: OmpAdapter
}

export function adapterFor(harness: string, agent?: unknown): Adapter {
  const a = historicalAccount(harness, agent)
  if (a) return new adapters[a.agent](a)
  if (/^fake[23]?$/.test(harness)) return new FakeAdapter(harness)
  return new UnwiredAdapter(harness)
}
