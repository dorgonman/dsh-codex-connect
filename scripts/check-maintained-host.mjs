#!/usr/bin/env node
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { mock } from 'node:test'
import { createInstalledHostContext } from './installed-host-context.mjs'
import { validateRuntimeProjection } from './check-installed-runtime.mjs'

const digest = async path => createHash('sha256').update(await readFile(path)).digest('hex')

// Drive the compiled Host's public terminal stream. Only the OAuth document and
// HTTP responses are synthetic. No sockets or persistent profile are available.
async function checkAuthFailures(llm, codex, home, catalog) {
  const provider = 'openai-codex'
  const filename = codex.openAICodexAuthPath()
  assert.equal(dirname(filename), home)
  const cases = [
    ['missing', 'MISSING_CREDENTIAL', /select an account or sign in/u],
    ['malformed', 'INVALID_CREDENTIAL', /Check the selected account directory/u],
    ['refresh', 'ACCOUNT_SIGN_IN_REQUIRED', /Sign in again/u],
    [401, 'AUTH', /Sign in again/u],
    [403, 'AUTH', /Check model access/u],
  ]
  for (const [scenario, code, guidance] of cases) {
    let intercepted = 0
    globalThis.fetch = async input => {
      intercepted++
      if (scenario === 'refresh') {
        assert.ok(String(input).endsWith('/oauth/token'))
        return Response.json({ error: 'invalid_grant' }, { status: 401 })
      }
      assert.equal(String(input), 'https://chatgpt.com/backend-api/codex/responses')
      assert.equal(typeof scenario, 'number')
      return Response.json({ error: { message: 'synthetic-provider-denial' } }, { status: scenario })
    }
    if (scenario === 'malformed') await writeFile(filename, '{}', { mode: 0o600 })
    if (scenario === 'refresh' || typeof scenario === 'number') {
      const accountId = 'synthetic-only'
      const access = 'e30.' + Buffer.from(JSON.stringify({
        'https://api.openai.com/auth': { chatgpt_account_id: accountId },
      })).toString('base64url') + '.fixture'
      await new codex.OpenAICodexCredentialStore().modify(provider, async () => ({
        type: 'oauth', accountId, access, refresh: 'synthetic-only', expires: scenario === 'refresh' ? 1 : Date.now() + 3_600_000,
      }))
    }
    const before = scenario === 'missing' ? undefined : await digest(filename)
    const prepared = await llm.prepareCall({ provider, model: 'gpt-6.3-astra' })
    const events = []
    for await (const event of prepared.stream({ ...prepared.config, messages: [] })) events.push(event)
    assert.equal(events.filter(event => event.type === 'finish').length, 1)
    const terminal = events.at(-1)
    assert.equal(terminal.type, 'finish')
    assert.equal(terminal.reason.kind, 'error')
    const failure = terminal.reason.failure
    assert.equal(failure.code, code, String(scenario))
    assert.equal(failure.status, typeof scenario === 'number' ? scenario : undefined)
    assert.match(failure.message, guidance)
    assert.doesNotMatch(JSON.stringify(events), /synthetic-provider-denial|synthetic-only|\.fixture|TypeError/u)
    assert.equal(intercepted, scenario === 'missing' || scenario === 'malformed' ? 0 : 1)
    assert.deepEqual(await llm.listModels(provider), catalog)
    assert.equal(llm.modelPendingReason('held-provider', 'held'), 'Await owner admission')
    await assert.rejects(llm.prepareCall({ provider: 'held-provider', model: 'held' }), { code: 'MODEL_PENDING' })
    if (before === undefined) await assert.rejects(readFile(filename), { code: 'ENOENT' })
    else assert.equal(await digest(filename), before)
    await rm(filename, { force: true })
    console.log({ scenario, code, intercepted })
  }
}

// Exercise the actual bundle and Host resolver, without loading either daily profile.
const [hostDir, pluginDir = join(import.meta.dirname, '..')] = process.argv.slice(2)
assert.ok(hostDir, 'Pass the built Harness checkout directory')
const host = resolve(hostDir, 'apps/cli/package.json')
const pkg = JSON.parse(await readFile(join(pluginDir, 'package.json'), 'utf8'))
const version = JSON.parse(await readFile(host, 'utf8')).version
assert.equal(version, '0.3.0-rc.1')
assert.equal(pkg.name, 'dsh-codex-connect')
const home = await mkdtemp(join(tmpdir(), 'codex-maintained-'))
process.env.DSH_HOME = home
const sockets = mock.method(Socket.prototype, 'connect', () => { throw new Error('No sockets in the maintained Host check') })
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
    await ctx.plugin(await importHost('@deepseek-ai/dsh-llm-pi-ai'), {
      providers: { 'held-provider': { models: [{ id: 'held', pendingReason: 'Await owner admission' }] } },
    })
    const codex = await importProfile(pkg.name)
    const registration = await ctx.plugin(codex, {})
    const provider = 'openai-codex'
    const catalog = await ctx.llm.listModels(provider)
    for (const id of ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.2-astra']) assert.ok(catalog.some(model => model.id === id), id)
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
    await checkAuthFailures(ctx.llm, codex, home, catalog)
    assert.equal(sockets.mock.callCount(), 0)
    await registration.dispose()
    assert.equal(ctx.llm.listProviders().some(entry => entry.id === provider), false)
  } finally {
    await ctx.fiber.dispose()
  }
} finally {
  sockets.mock.restore()
  await rm(home, { recursive: true, force: true })
}
