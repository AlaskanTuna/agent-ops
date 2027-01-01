import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { receiver } from '../src/sync/apply'
import { stateDir } from '../src/sync/state'

const child = `
import {mock} from 'bun:test'
import * as fs from 'node:fs'
import * as ffi from 'bun:ffi'
import {createHash} from 'node:crypto'
const home=process.env.HOME
const skill='.agents/skills/demo'
const doc='.agents/AGENTS.md'
const gone='.agents/docs/gone.md'
const file=word=>({mode:420,sha256:createHash('sha256').update(word).digest('hex')})
const version=n=>({
  schema:1,setup:'test',key:1,revision:n,items:{
    [skill]:{kind:'skill',files:{'SKILL.md':file(String(n)),['file'+n]:file(String(n))}},
    [doc]:{kind:'file',files:{'':file(String(n))}},
    ...(n===1?{[gone]:{kind:'file',files:{'':file('1')}}}:{})
  }
})
const reader=n=>async(id,names)=>new Map(names.map(name=>[name,Buffer.from(String(n))]))
let count=0, armed=false
const action=process.env.ACTION
const cross=action.startsWith('cross-')
const recovery=action.startsWith('resume-')
let cut=false
function step() {
  if(armed && (!recovery||cut) && ++count===Number(action.split('-').at(-1))) process.kill(process.pid,'SIGKILL')
}
const real={...fs}
const wrapped={...real}
for(const key of ['writeFileSync','renameSync','unlinkSync','rmSync','rmdirSync','mkdirSync','symlinkSync','fchmodSync','chmodSync']) {
  wrapped[key]=(...args)=>{
    const result=real[key](...args)
    if(armed && action==='cross-corrupt' && key==='writeFileSync' && String(args[1])==='private')
      real.writeFileSync(args[0],'broken')
    step()
    return result
  }
}
if(action==='full') wrapped.statfsSync=(p)=>armed?{bsize:4096,bavail:8192}:real.statfsSync(p)
if(action==='unreadable') wrapped.openSync=(path,...args)=>{
  if(armed && path.includes('/.agents/.agent-ops-old-')) throw Error('cannot read')
  return real.openSync(path,...args)
}
mock.module('node:fs',()=>wrapped)
const original={...ffi}
const exdev=new Int32Array([18])
mock.module('bun:ffi',()=>({...original,dlopen(...args){
  const lib=original.dlopen(...args)
  const rename=lib.symbols.renameat2
  return {...lib,symbols:{...lib.symbols,__errno_location:()=>original.ptr(exdev),renameat2(fd,a,fd2,b,flags){
    const from=a.toString().split('\\0')[0],to=b.toString().split('\\0')[0]
    const target=home+'/'+doc
    if(cross && from.includes('/.agent-ops-old-') && to.includes('/backups/')) return -1
    if(armed && action==='edit' && from===target) real.writeFileSync(target,'user')
    if(armed && action==='create' && to===target) real.writeFileSync(target,'user')
    if(armed && action==='delete' && from===home+'/'+gone) real.writeFileSync(from,'user')
    const result=rename(fd,a,fd2,b,flags)
    if(armed && action==='first' && to===target) process.kill(process.pid,'SIGKILL')
    if(armed && recovery && !cut && from===home+'/'+skill) {
      cut=true
      throw Error('interrupted')
    }
    step()
    return result
  }}}
}}))
const {receiver}=await import('./apply')
const sync=receiver(()=>true)
if(action!=='first') await sync.apply(version(1),reader(1))
if(cross){
  fs.mkdirSync(home+'/'+skill+'/.git')
  fs.writeFileSync(home+'/'+skill+'/.git/config','private')
}
armed=true
let result
try {
  result=await sync.apply(version(2),reader(2),{[skill]:'take'})
} catch(e) {
  if(!cut) throw e
  await sync.recover()
}
console.log(JSON.stringify({count,result}))
`

function run(home: string, action: string) {
  return Bun.spawnSync([process.execPath, '-e', child], {
    cwd: join(import.meta.dir, '../src/sync'),
    env: { ...process.env, HOME: home, ACTION: action }
  })
}

test('deleting a newly installed file before the first active record survives recovery', async () => {
  const original = process.env.HOME
  const home = mkdtempSync(join(tmpdir(), 'sync-first-'))
  process.env.HOME = home
  try {
    expect(run(home, 'first').signalCode).toBe('SIGKILL')
    const doc = join(home, '.agents/AGENTS.md')
    rmSync(doc)
    const sync = receiver(() => true)
    await sync.recover()
    const { manifest } = JSON.parse(readFileSync(join(stateDir(), 'active.json'), 'utf8'))
    const result = await sync.apply(
      manifest,
      async (_, names) => new Map(names.map((name) => [name, Buffer.from('2')]))
    )
    expect(result.held).toContainEqual({ id: '.agents/AGENTS.md', reason: expect.any(String) })
    expect(existsSync(doc)).toBe(false)
  } finally {
    process.env.HOME = original
    rmSync(home, { recursive: true, force: true })
  }
})

test('a corrupt cross-device copy leaves the entire original in place', () => {
  const home = mkdtempSync(join(tmpdir(), 'sync-cross-'))
  try {
    const proc = run(home, 'cross-corrupt')
    expect(proc.stderr.toString()).toMatch(/backup.*mismatch/i)
    const skills = join(home, '.agents/skills')
    const old = readdirSync(skills).find((name) => name.startsWith('.agent-ops-old-'))!
    expect(readFileSync(join(skills, old, '.git/config'), 'utf8')).toBe('private')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

for (const mode of ['apply', 'resume', 'cross'])
  test(
    'kill after each write, move and delete during ' + mode + ', then recover a whole skill and concurrent edit',
    async () => {
      const original = process.env.HOME
      for (let n = 1; n <= 100; n++) {
        const home = mkdtempSync(join(tmpdir(), 'sync-kill-'))
        process.env.HOME = home
        try {
          const proc = run(home, mode + '-' + n)
          expect(proc.stderr.toString()).toBe('')
          if (proc.exitCode === 0) {
            if (mode === 'cross') {
              const { transaction } = JSON.parse(readFileSync(join(stateDir(), 'active.json'), 'utf8'))
              const backup = join(stateDir(), 'backups', transaction)
              expect(readFileSync(join(backup, '.agents/skills/demo/.git/config'), 'utf8')).toBe('private')
              expect(readFileSync(join(backup, '.agents/AGENTS.md'), 'utf8')).toBe('1')
            }
            expect(JSON.parse(proc.stdout.toString()).count).toBe(n - 1)
            expect(n).toBeGreaterThan(mode === 'apply' ? 20 : 10)
            return
          }
          expect(proc.signalCode).toBe('SIGKILL')
          const doc = join(home, '.agents/AGENTS.md')
          writeFileSync(doc, 'user')
          const skill = join(home, '.agents/skills/demo')
          const unrelated = join(home, '.agents/skills/.agent-ops-old-unrelated')
          mkdirSync(unrelated)
          const sync = receiver(() => true)
          await sync.recover()
          expect(readFileSync(doc, 'utf8')).toBe('user')
          expect(existsSync(join(stateDir(), 'journal.json'))).toBe(false)
          const v = readFileSync(join(skill, 'SKILL.md'), 'utf8')
          expect(['1', '2']).toContain(v)
          if (mode === 'cross') {
            const { transaction } = JSON.parse(readFileSync(join(stateDir(), 'active.json'), 'utf8'))
            const saved = join(stateDir(), 'backups', transaction, '.agents/skills/demo')
            expect(readFileSync(join(v === '1' ? skill : saved, '.git/config'), 'utf8')).toBe('private')
          }
          const extra = mode === 'cross' && v === '1' ? ['.git'] : []
          expect(readdirSync(skill).sort()).toEqual([...extra, 'SKILL.md', 'file' + v])
          expect(readFileSync(join(skill, 'file' + v), 'utf8')).toBe(v)
          expect(readdirSync(join(home, '.agents/skills')).sort()).toEqual(['.agent-ops-old-unrelated', 'demo'])
        } finally {
          process.env.HOME = original
          rmSync(home, { recursive: true, force: true })
        }
      }
      throw Error('did not reach end')
    },
    60000
  )

for (const action of ['edit', 'create', 'delete', 'full', 'unreadable'])
  test('race at switch or disk failure: ' + action, () => {
    const home = mkdtempSync(join(tmpdir(), 'sync-race-'))
    try {
      const proc = run(home, action)
      if (action === 'full' || action === 'unreadable') {
        expect(proc.stderr.toString()).toContain('agent-ops sync')
        expect(readFileSync(join(home, '.agents/AGENTS.md'), 'utf8')).toBe('1')
      } else {
        expect(proc.stderr.toString()).toBe('')
        const id = action === 'delete' ? '.agents/docs/gone.md' : '.agents/AGENTS.md'
        expect(readFileSync(join(home, id), 'utf8')).toBe('user')
        if (action !== 'delete')
          expect(JSON.parse(proc.stdout.toString()).result.held).toContainEqual({ id, reason: expect.any(String) })
      }
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

const settingsChild = `
import { mock } from 'bun:test'
import * as fs from 'node:fs'
const real = {...fs}
const home = process.env.HOME
const config = home+'/.codex/config.toml'
const action = process.env.ACTION
let edits = 0
mock.module('node:fs',()=>({...real,renameSync(from,to) {
  real.renameSync(from,to)
  if (action === 'journal' && to.endsWith('/journal.json')) process.kill(process.pid,'SIGKILL')
  if (action === 'config' && to === config) process.kill(process.pid,'SIGKILL')
  if (to.includes('/backups/') && to.endsWith('/config.toml') && edits < Number(action)) {
    real.writeFileSync(config,'model = "local'+(++edits)+'"')
  }
}}))
const {receiver} = await import('./apply')
const {manifestHash} = await import('./items')
const id = '.config/agent-ops/settings.shared.json'
const data = Buffer.from(JSON.stringify({codex:{model_verbosity:action==='next'?'medium':'low'}}))
const manifest = {schema:1,setup:'test',key:1,revision:1,items:{
  [id]:{kind:'file',files:{'':{mode:420,sha256:manifestHash(data)}}}
}}
const result = await receiver(()=>true).apply(manifest,async()=>new Map([['',data]]))
console.log(JSON.stringify(result.held))
`

for (const action of ['journal', 'config', '1', '2'])
  test('settings recover from a kill or concurrent edit at ' + action, () => {
    const home = mkdtempSync(join(tmpdir(), 'settings-race-'))
    const config = join(home, '.codex/config.toml')
    const run = (mode: string) =>
      Bun.spawnSync([process.execPath, '-e', settingsChild], {
        cwd: join(import.meta.dir, '../src/sync'),
        env: { ...process.env, HOME: home, ACTION: mode }
      })
    try {
      mkdirSync(dirname(config))
      writeFileSync(config, 'model = "local"')
      const first = run(action)
      expect(first.stderr.toString()).toBe('')
      if (action === 'journal' || action === 'config') {
        expect(first.signalCode).toBe('SIGKILL')
        expect(run('resume').stdout.toString().trim()).toBe('[]')
        expect(run('next').stdout.toString().trim()).toBe('[]')
        expect(Bun.TOML.parse(readFileSync(config, 'utf8'))).toEqual({ model: 'local', model_verbosity: 'medium' })
      } else if (action === '1') {
        expect(Bun.TOML.parse(readFileSync(config, 'utf8'))).toEqual({ model: 'local1', model_verbosity: 'low' })
      } else {
        expect(first.stdout.toString()).toContain('changed during sync')
        expect(readFileSync(config, 'utf8')).toBe('model = "local2"')
      }
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })
