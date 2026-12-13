import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'

// Match the source fixture alias in vitest.config.ts only for the pinned SDK.
// The installed Host matrix always loads the published session store directly.
const sdk = JSON.parse(readFileSync(new URL('../node_modules/@deepseek-ai/dsh-session/package.json', import.meta.url), 'utf8'))
if (sdk.name === '@deepseek-ai/dsh-session' && sdk.version === '0.1.7-rc.1') {
  registerHooks({
    resolve(specifier, context, nextResolve) {
      const resolved = nextResolve(specifier, context)
      // Require the declared peer to resolve in the importing profile first.
      return specifier === '@deepseek-ai/dsh-session-store'
        ? nextResolve('@deepseek-ai/dsh-session/surface', context)
        : resolved
    },
  })
}
