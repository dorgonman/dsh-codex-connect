#!/usr/bin/env node
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createInstalledHostContext } from './installed-host-context.mjs'
import { validateRuntimeProjection } from './check-installed-runtime.mjs'

// Exercise the actual bundle and Host resolver, without loading either daily profile.
const [hostDir, pluginDir = join(import.meta.dirname, '..')] = process.argv.slice(2)
assert.ok(hostDir, 'Pass the built Harness checkout directory')
const host = resolve(hostDir, 'apps/cli/package.json')
const pkg = JSON.parse(await readFile(join(pluginDir, 'package.json'), 'utf8'))
const version = JSON.parse(await readFile(host, 'utf8')).version
assert.equal(version, '0.2.3-alpha.4')
assert.equal(pkg.name, 'dsh-codex-connect')
const home = await mkdtemp(join(tmpdir(), 'codex-maintained-'))
process.env.DSH_HOME = home
globalThis.fetch = () => { throw new Error('No network in the maintained Host check') }
try {
  const profile = join(home, 'profiles', 'test')
  const plugin = join(profile, 'node_modules', pkg.name)
  await mkdir(plugin, { recursive: true })
  for (const name of ['lib', 'package.json', 'cordis.patch.yml']) {
    await cp(join(pluginDir, name), join(plugin, name), { recursive: true })
  }
  for (const name of Object.keys(pkg.dependencies)) {
    const target = join(plugin, 'node_modules', name)
    await mkdir(dirname(target), { recursive: true })
    await symlink(await realpath(join(pluginDir, 'node_modules', name)), target,
      process.platform === 'win32' ? 'junction' : 'dir')
  }
  const manifest = join(profile, 'package.json')
  await writeFile(manifest, JSON.stringify({
    private: true,
    dependencies: { [pkg.name]: pkg.version },
    dsh: { profile: { bundles: [pkg.name] } },
  }))
  const digest = async path => createHash('sha256').update(await readFile(path)).digest('hex')
  const adapter = createRequire(host).resolve('@deepseek-ai/dsh-llm-pi-ai')
  assert.equal(await realpath(adapter), await realpath(resolve(hostDir, 'packages/llm/llm-pi-ai/lib/index.js')))
  console.log({
    version, plugin: pkg.version, entry: await digest(join(plugin, 'lib/index.js')),
    adapter: await digest(adapter),
  })
  const { ctx, importHost, importProfile } = await createInstalledHostContext(manifest, host)
  try {
    const { default: LlmRuntime } = await importHost('@deepseek-ai/dsh-llm')
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(await importHost('@deepseek-ai/dsh-llm-pi-ai'), {})
    const codex = await importProfile(pkg.name)
    const registration = await ctx.plugin(codex, {})
    const provider = 'openai-codex'
    const catalog = await ctx.llm.listModels(provider)
    for (const id of ['gpt-6.2-sol', 'gpt-6.2-astra']) assert.ok(catalog.some(model => model.id === id), id)
    const resolved = []
    for (const { id } of catalog) {
      const model = await ctx.llm.resolveModelInfo(provider, id)
      assert.equal(model.id, id)
      assert.equal(ctx.llm.modelPendingReason(provider, id), undefined)
      const prepared = await ctx.llm.prepareCall({ provider, model: id })
      assert.equal(prepared.config.provider, provider)
      assert.equal(prepared.config.model, id)
      resolved.push(model)
    }
    console.log(validateRuntimeProjection(ctx.llm.listProviders(), resolved))
    await registration.dispose()
    assert.equal(ctx.llm.listProviders().some(entry => entry.id === provider), false)
  } finally {
    await ctx.fiber.dispose()
  }
} finally {
  await rm(home, { recursive: true, force: true })
}
