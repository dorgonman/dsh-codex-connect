/** Start the published DSH profile resolver before importing an installed plugin. */
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const from = (anchor, specifier) => import(pathToFileURL(createRequire(anchor).resolve(specifier)).href)

/** The source SDK still exports the session plugin. Published alpha.4 splits store and data. */
export async function installSessionServices(ctx, importHost) {
  const sessions = await importHost('@deepseek-ai/dsh-session')
  if (sessions.default !== undefined) {
    await ctx.plugin(sessions.default)
    return
  }
  await ctx.plugin((await importHost('@deepseek-ai/dsh-session-store')).default)
  await ctx.plugin((await importHost('@deepseek-ai/dsh-session-data-persisted')).default)
}

/** Select the native root registry provided by the installed Host. */
export async function ensureNativeToolExecution(ctx, importHost) {
  if (typeof ctx.tools.setRoot === 'function') {
    await ctx.plugin(await importHost('@deepseek-ai/dsh-tool-registry-native'))
  } else {
    if (typeof ctx.tools.setExecutor !== 'function') return false
    await ctx.plugin(await importHost('@deepseek-ai/dsh-tool-executor-native'))
  }
  return true
}

/** Use the unmodified host's own runtime resolution for one installed-profile check. */
export async function createInstalledHostContext(profilePackagePath, hostPackagePath) {
  const profilePath = resolve(profilePackagePath)
  const hostPath = resolve(hostPackagePath)
  const [{ Context }, { PluginPackages, createRuntimeResolution, loadProfileDirectory }] = await Promise.all([
    from(hostPath, '@deepseek-ai/cordis'),
    from(hostPath, '@deepseek-ai/dsh-app-boot'),
  ])
  const profileDir = dirname(profilePath)
  const profile = loadProfileDirectory('dsh', profileDir, hostPath, { userLayer: false })
  const resolution = await createRuntimeResolution({
    installAnchor: hostPath,
    profile,
    home: dirname(dirname(profileDir)),
  })
  const ctx = new Context()
  try {
    await ctx.plugin(PluginPackages, { resolution })
  } catch (error) {
    await ctx.fiber.dispose()
    throw error
  }
  return {
    ctx,
    importHost: specifier => from(hostPath, specifier),
    importProfile: specifier => from(profilePath, specifier),
  }
}
