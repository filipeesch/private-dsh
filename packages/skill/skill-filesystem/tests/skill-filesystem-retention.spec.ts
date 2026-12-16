import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import { describe, expect, it, onTestFinished } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry, { type Agent } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import { SESSION_FORMAT_VERSION, Session, type SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SkillRegistry from '@deepseek-ai/dsh-skill'
import * as SkillFileSystem from '../src/index.ts'

/** Run full collections; `--expose-gc` stays enabled only for this worker. */
async function collectGarbage(): Promise<void> {
  setFlagsFromString('--expose-gc')
  const gc = runInNewContext('gc') as () => void
  for (let pass = 0; pass < 5; pass += 1) {
    gc()
    await new Promise<void>((resolve) => { setImmediate(resolve) })
  }
}

async function composition(root: string, customRoot: string): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(SkillRegistry)
  await ctx.plugin(SkillFileSystem, {
    includeDefaultRoots: false,
    customSkillDirs: [customRoot],
    watch: true,
    watchStabilityThresholdMs: 20,
    watchPollIntervalMs: 20,
  })
  onTestFinished(async () => {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  })
  return ctx
}

async function triggerUnderInitiator(
  ctx: Context,
  cwd: string,
  label: string,
): Promise<{ agent: WeakRef<Agent>; session: WeakRef<Session> }> {
  const id = brandString<SessionId>(`skill-watch-${label}`)
  const session = Session.create(id, [], {
    version: SESSION_FORMAT_VERSION, id, createdAt: 0, cwd, isSeeded: false,
  })
  const agent = { id, session } as Agent
  await ctx.agents.withInitiator(agent, () => ctx.skills.list({ cwd }))
  return { agent: new WeakRef(agent), session: new WeakRef(session) }
}

describe('skill-filesystem watcher lifetime', () => {
  it('does not retain the initiating Agent from an ancestor poll watcher', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-skill-watch-ancestor-'))
    const missingRoot = join(root, 'missing', 'skills')
    await mkdir(join(root, 'missing'), { recursive: true })
    const ctx = await composition(root, missingRoot)

    const refs = await triggerUnderInitiator(ctx, root, 'ancestor')
    await collectGarbage()
    expect(refs.agent.deref()).toBeUndefined()
    expect(refs.session.deref()).toBeUndefined()
  })

  it('does not retain the initiating Agent from a native root watcher', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-skill-watch-native-'))
    const existingRoot = join(root, 'skills')
    await mkdir(join(existingRoot, 'existing-skill'), { recursive: true })
    await writeFile(join(existingRoot, 'existing-skill', 'SKILL.md'), '---\nname: existing-skill\ndescription: existing-skill\n---\n\nBody.\n')
    const ctx = await composition(root, existingRoot)

    const refs = await triggerUnderInitiator(ctx, root, 'native')
    await collectGarbage()
    expect(refs.agent.deref()).toBeUndefined()
    expect(refs.session.deref()).toBeUndefined()
  })
})
