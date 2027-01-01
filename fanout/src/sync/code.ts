import { address } from './repo'
import { publicKey } from './trust'
import { checkManifest } from './items'
import { SyncError } from './types'

export interface JoinCode {
  setup: string
  address: string
  publicKey: string
  key: number
  revision: number
  hash: string
}
function checked(data: JoinCode) {
  const { setup, key, revision, hash } = data
  checkManifest({ schema: 1, setup, key, revision, items: {} })
  if (Object.keys(data).length !== 6 || typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash))
    throw new SyncError('Invalid join details. Run agent-ops sync code.')
  return { setup, address: address(data.address), publicKey: publicKey(data.publicKey), key, revision, hash }
}
export function encode(data: JoinCode): string {
  return 'ao1_' + Buffer.from(JSON.stringify(checked(data))).toString('base64url')
}
export function decode(code: string): JoinCode {
  try {
    if (code.length <= 16384 && /^ao1_[\w-]+$/.test(code)) {
      const bytes = Buffer.from(code.slice(4), 'base64url')
      if (bytes.toString('base64url') === code.slice(4))
        return checked(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)))
    }
  } catch {}
  throw new SyncError('Invalid join code. Run agent-ops sync code on the source.')
}
