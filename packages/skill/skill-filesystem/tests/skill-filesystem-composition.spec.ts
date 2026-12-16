import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Include from '@deepseek-ai/cordis-plugin-include'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import AgentRegistry, { type Agent } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import { SESSION_FORMAT_VERSION, Session, type SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SkillRegistry from '@deepseek-ai/dsh-skill'
import * as SkillFileSystem from '../src/index.ts'

async function collectGarbage(): Promise<void> {
  setFlagsFromString('--expose-gc')
  const gc = runInNewContext('gc') as () => void
  for (let pass = 0; pass < 5; pass += 1) {
    gc()
    await new Promise<void>((resolve) => { setImmediate(resolve) })
  }
}

function watcherResourceCount(): number {
  return process.getActiveResourcesInfo().filter(name => name === 'FSEventWrap' || name === 'FSWatcher' || name === 'StatWatcher').length
}

async function writeSkill(root: string, name: string): Promise<void> {
  const directory = join(root, name)
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, 'SKILL.md'), `---\nname: ${name}\ndescription: ${name}\n---\n\nBody.\n`)
}

async function composition(root: string, customRoot: string): Promise<Context> {
  const ctx = new Context()
  const configPath = join(root, 'cordis.yml')
  await writeFile(configPath, [
    "- name: 'cordis:sessionProjection'",
    "- name: 'cordis:agents'",
    "- name: 'cordis:skills'",
    "- name: 'cordis:skillFilesystem'",
    '  config:',
    '    includeDefaultRoots: false',
    `    customSkillDirs: [${JSON.stringify(customRoot)}]`,
    '    watch: true',
    '    watchPollIntervalMs: 20',
    '    watchStabilityThresholdMs: 20',
  ].join('\n') + '\n')
  ctx.baseUrl = pathToFileURL(root).href + '/'
  await ctx.plugin(Loader)
  Object.assign(ctx.loader.builtins, {
    include: Include,
    sessionProjection: SessionProjectionRegistry,
    agents: AgentRegistry,
    skills: SkillRegistry,
    skillFilesystem: SkillFileSystem,
  })
  await ctx.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(configPath).href } })
  await ctx.loader.await()
  for (const entry of ctx.loader.entries()) await entry.fiber?.await()
  return ctx
}

async function triggerUnderInitiator(ctx: Context, cwd: string): Promise<WeakRef<Agent>> {
  const id = brandString<SessionId>('skill-watch-composition')
  const session = Session.create(id, [], {
    version: SESSION_FORMAT_VERSION, id, createdAt: 0, cwd, isSeeded: false,
  })
  const agent = { id, session } as Agent
  await ctx.agents.withInitiator(agent, () => ctx.skills.list({ cwd }))
  return new WeakRef(agent)
}

describe('skill-filesystem through a real cordis.yml Loader composition', () => {
  it('updates the catalog after the creating Agent ends and closes every watcher on disposal', async () => {
    const temp = await mkdtemp(join(tmpdir(), 'dsh-skill-watch-composition-'))
    const skillsRoot = join(temp, 'skills')
    await writeSkill(skillsRoot, 'initial-skill')
    const baselineWatchers = watcherResourceCount()
    let ctx: Context | undefined
    onTestFinished(async () => {
      await ctx?.fiber.dispose().catch(() => {})
      await rm(temp, { recursive: true, force: true })
    })
    ctx = await composition(temp, skillsRoot)

    const agent = await triggerUnderInitiator(ctx, temp)
    await collectGarbage()
    expect(agent.deref()).toBeUndefined()

    expect((await ctx.skills.list({ cwd: temp })).map(skill => skill.name)).toContain('initial-skill')
    let changes = 0
    ctx.on('skills/change', () => { changes += 1 })
    expect(watcherResourceCount()).toBeGreaterThan(baselineWatchers)

    await writeSkill(skillsRoot, 'added-skill')
    await vi.waitFor(async () => {
      expect(changes).toBeGreaterThan(0)
      expect((await ctx!.skills.list({ cwd: temp })).map(skill => skill.name)).toContain('added-skill')
    }, { timeout: 5_000 })

    await ctx.fiber.dispose()
    ctx = undefined
    await vi.waitFor(() => {
      expect(watcherResourceCount()).toBe(baselineWatchers)
    }, { timeout: 5_000 })
  })
})
