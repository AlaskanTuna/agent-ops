import type { Adapter, BuildInput, BuiltCommand, Classified, RunOutput, Usage } from './types'
import { SkipCandidate } from './types'
import { CodexAdapter, Codex2Adapter } from './codex'
import { AgyAdapter } from './agy'
import { FakeAdapter } from './fake'
import { MetaAdapter } from './meta'
import { RiverAdapter } from './river'
import { OpenRouterFanoutAdapter } from './openrouter-fanout'
import { ModelScopeAdapter } from './modelscope'
import { OpenCodeAdapter } from './opencode'
import { OmpAdapter } from './omp'
import { ClaudeAdapter } from './claude'
import { Claude2Adapter } from './claude2'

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

export function adapterFor(harness: string): Adapter {
  if (harness === 'fake' || harness === 'fake2' || harness === 'fake3') {
    return new FakeAdapter(harness)
  }
  if (harness === 'codex') {
    return new CodexAdapter()
  }
  if (harness === 'codex2') {
    return new Codex2Adapter()
  }
  if (harness === 'agy') {
    return new AgyAdapter()
  }
  if (harness === 'meta') {
    return new MetaAdapter()
  }
  if (harness === 'river') {
    return new RiverAdapter()
  }
  if (harness === 'openrouter-fanout') {
    return new OpenRouterFanoutAdapter()
  }
  if (harness === 'modelscope') {
    return new ModelScopeAdapter()
  }
  if (harness === 'opencode') {
    return new OpenCodeAdapter()
  }
  if (harness === 'omp') {
    return new OmpAdapter()
  }
  if (harness === 'claude') {
    return new ClaudeAdapter()
  }
  if (harness === 'claude2') {
    return new Claude2Adapter()
  }
  return new UnwiredAdapter(harness)
}
