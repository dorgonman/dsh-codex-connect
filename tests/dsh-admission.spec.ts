import { createRequire } from 'node:module'
import { expect, it } from 'vitest'
import { createDshAdmission, dshAdmission } from '../src/dsh-admission.mjs'

const semver = createRequire(import.meta.url)('semver') as {
  satisfies(version: string, range: string, options?: { includePrerelease: boolean }): boolean
}

it.each(['0.1.7-rc.1', '0.1.7-rc.2', '0.2.0-rc.1', '0.2.0-rc.2'])('excludes retired DSH %s from admission and npm peers', version => {
  expect(dshAdmission.classify(version)).toBe('outside-range')
  expect(dshAdmission.verifiedVersions).not.toContain(version)
  expect(semver.satisfies(version, dshAdmission.range, { includePrerelease: true })).toBe(false)
})

it('admits only the pinned alpha.4 Host in both runtime and npm', () => {
  const pinned = '0.2.3-alpha.4'
  expect(dshAdmission.range).toBe(pinned)
  expect(dshAdmission.verifiedVersions).toEqual([pinned])
  expect(dshAdmission.classify(pinned)).toBe('verified')
  expect(semver.satisfies(pinned, dshAdmission.range)).toBe(true)
  for (const version of ['0.2.2-rc.5', '0.2.3-alpha.2', '0.2.3-alpha.3', '0.2.3-alpha.5', '0.2.3', '0.3.0-rc.1']) {
    expect(dshAdmission.classify(version)).toBe('outside-range')
    expect(semver.satisfies(version, dshAdmission.range, { includePrerelease: true })).toBe(false)
  }
})

it('excludes denylisted versions from both native and regular peer checks', () => {
  const fixture = createDshAdmission(['0.2.1-rc.5', '0.2.2-rc.1', '0.2.2-rc.3'], {
    minimum: '0.2.2-rc.1',
    before: '0.3.0-0',
    denied: ['0.2.1-rc.5', '0.2.2-rc.1', '0.2.2-rc.3', '0.2.4'],
  })
  expect(fixture.verifiedVersions).toEqual([])
  for (const version of ['0.2.1-rc.5', '0.2.2-rc.1', '0.2.2-rc.3', '0.2.4', '0.2.4+local']) {
    expect(fixture.classify(version)).toBe('known-bad')
    expect(semver.satisfies(version, fixture.range)).toBe(false)
    expect(semver.satisfies(version, fixture.range, { includePrerelease: true })).toBe(false)
  }
  for (const version of ['0.2.2-rc.2', '0.2.2-rc.4', '0.2.3', '0.2.5']) {
    expect(fixture.classify(version)).toBe('unverified-in-range')
    expect(semver.satisfies(version, fixture.range)).toBe(true)
    expect(semver.satisfies(version, fixture.range, { includePrerelease: true })).toBe(true)
  }
})
