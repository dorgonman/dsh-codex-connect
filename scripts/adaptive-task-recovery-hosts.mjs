/** Build the synthetic saved-Task fixtures against the last release with verified recovery hosts. */
import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import semver from 'semver'
import compatibility from '../compatibility.json' with { type: 'json' }
import history from '../verified-compatibility.json' with { type: 'json' }
import { hasVerifiedTaskHostOwnershipVersion } from '../src/adaptive-task-host-versions.mjs'

const previous = history.pluginVersions.find(entry => entry.version === '0.2.0-alpha.17')
const hosts = previous.verifiedDshVersions.filter(version => semver.lt(version, '0.2.3-0'))
const requiresNewNode = ['0.2.2-rc.4', '0.2.2-rc.5']

export function recoveryFixtureVersions(nodeVersion) {
  assert.equal(hosts.length, 16)
  assert.equal(new Set(hosts).size, hosts.length)
  // Validate the actual fork's denial independently of historical recovery coverage.
  for (const version of [...hosts, ...compatibility.dshPluginApi.versions]) {
    assert.equal(hasVerifiedTaskHostOwnershipVersion(version), false)
  }
  return hosts.filter(version => !requiresNewNode.includes(version) || semver.satisfies(nodeVersion, '>=24.9.0'))
}

export async function recoveryFixtureBuild(directory) {
  // Only these isolated test bundles read the published recovery profile. No production
  // admission changes and no authority for these versions in the installed plugin.
  const manifest = join(directory, 'recovery-compatibility.json')
  await writeFile(manifest, JSON.stringify({
    ...compatibility,
    dshPluginApi: {
      ...compatibility.dshPluginApi,
      version: hosts[0], versions: hosts, admission: { exact: true }, hostRequirements: {},
      node: { range: '>=24.9.0', dshVersions: requiresNewNode },
      cordis: { range: '^4.1.0', dshVersions: requiresNewNode },
    },
  }))
  return {
    alias: { '../compatibility.json': manifest },
    // The published 0.2.1/0.2.2 SDK exposes foldSurface on this entry point.
    outputOptions: { paths: { '@deepseek-ai/dsh-session-store': '@deepseek-ai/dsh-session/surface' } },
  }
}
