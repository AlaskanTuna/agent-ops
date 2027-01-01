import { existsSync, mkdirSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { writeDurable } from './durable'
import { readStartTicks } from './exec'
import { nowIso } from './clock'
import { runDir } from './paths'

export interface LeaseData {
  root: string
  job: string
  pid: number
  startTicks: number
  pgid: number
  workerTicks: number
  agent?: string
  harness: string
  model: string
  started: string
  heartbeat: string
}

export interface Lease {
  data: LeaseData
  update(patch: Partial<LeaseData>): void
  release(): void
}

/** A reused PID no longer owns the lease or lock, even though the process is live. */
export function isStale({ pid, startTicks }: Pick<LeaseData, 'pid' | 'startTicks'>): boolean {
  if (!Number.isFinite(pid) || pid <= 0) return true
  try {
    process.kill(pid, 0)
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'EPERM') return true
  }
  return startTicks > 0 && readStartTicks(pid) !== startTicks
}

export function leasePath(root: string): string {
  return join(runDir(), `${root}.lease`)
}

function writeLeaseFile(path: string, data: LeaseData): void {
  mkdirSync(runDir(), { recursive: true, mode: 0o700 })
  writeDurable(path, JSON.stringify(data))
}

export function acquireLease(root: string): Lease {
  const started = nowIso()
  const path = leasePath(root)
  const data: LeaseData = {
    root,
    job: root,
    pid: process.pid,
    startTicks: readStartTicks(process.pid),
    pgid: 0,
    workerTicks: 0,
    harness: '',
    model: '',
    started,
    heartbeat: started
  }
  try {
    writeLeaseFile(path, data)
  } catch {
    // lease failures never break a run
  }
  const hb = setInterval(() => {
    data.heartbeat = nowIso()
    try {
      writeLeaseFile(path, data)
    } catch {
      // ignore
    }
  }, 15000)
  if (hb.unref) hb.unref()
  return {
    data,
    update(patch: Partial<LeaseData>): void {
      Object.assign(data, patch)
      try {
        writeLeaseFile(path, data)
      } catch {
        // ignore
      }
    },
    release(): void {
      clearInterval(hb)
      try {
        if (existsSync(path)) unlinkSync(path)
      } catch {
        // ignore
      }
    }
  }
}
