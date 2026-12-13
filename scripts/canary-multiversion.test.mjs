import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDshAdmission } from '../src/dsh-admission.mjs'
import { classifyCandidateVersion, declaredDshVersions, runCanary } from './check-dsh-next.mjs'
import { buildCanaryTrackingIssue } from './canary-tracking.mjs'

const compatibility = JSON.parse(await readFile(new URL('../compatibility.json', import.meta.url), 'utf8'))
const versions = declaredDshVersions(compatibility)
const baseline = compatibility.dshPluginApi.version
const metadata = { runUrl: 'https://github.com/franksong2702/dsh-codex-connect/actions/runs/123', pluginCommit: 'a'.repeat(40) }
assert.deepEqual(declaredDshVersions({ dshPluginApi: { version: baseline } }), [baseline])
for (const bad of [null, [], [baseline, baseline], ['invalid'], ['0.1.9'], [baseline, null]]) {
  assert.throws(() => declaredDshVersions({ dshPluginApi: { version: baseline, versions: bad } }))
}
assert.throws(() => declaredDshVersions({ dshPluginApi: { version: null, versions } }))
for (const version of versions) assert.equal(classifyCandidateVersion(version, baseline, versions), 'declared')
// Preserve sparse historical coverage independently of the exact maintained host.
const sparse = ['0.2.1-alpha.1', '0.2.2-rc.5']
for (const version of ['0.2.1-alpha.6', '0.2.1', '0.2.2-alpha.2', '9.9.9']) {
  assert.equal(classifyCandidateVersion(version, sparse[0], sparse), 'newer')
}
const ranged = createDshAdmission(sparse, { minimum: '0.2.2-rc.1', before: '0.3.0-0', denied: [] })
assert.equal(ranged.classify('0.2.2-rc.6'), 'unverified-in-range')
const future = '0.2.3-alpha.5'
assert.equal(classifyCandidateVersion(future, baseline, versions), 'newer')
assert.equal(classifyCandidateVersion('0.1.1-rc.2', baseline, versions), 'not-newer')

const root = await mkdtemp(join(tmpdir(), 'canary-multiversion-'))
const previousStepSummary = process.env.GITHUB_STEP_SUMMARY
const summaryPath = join(root, 'summary.md')
process.env.GITHUB_STEP_SUMMARY = summaryPath
let fixtureRuns = 0
try {
  async function fixture(version, exitCode = 0, dedupeAgainst = []) {
    const index = ++fixtureRuns
    const observedPath = join(root, `observed-${index}.json`)
    const childPath = join(root, `child-${index}.mjs`)
    const outputPath = join(root, `report-${index}.json`)
    await writeFile(childPath, `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(observedPath)}, JSON.stringify({version: process.env.DSH_VERSION, undeclared: process.env.DSH_UNDECLARED_CANARY_VERSION ?? null}));\nprocess.exitCode = ${exitCode};\n`)
    const status = await runCanary({
      channel: 'next', dedupeAgainst, outputPath,
      resolvedDistTags: { latest: version, next: version, alpha: baseline },
    }, { candidateCheckPath: childPath })
    const report = JSON.parse(await readFile(outputPath, 'utf8'))
    let child
    try { child = JSON.parse(await readFile(observedPath, 'utf8')) } catch (error) { if (error.code !== 'ENOENT') throw error }
    assert.deepEqual(report.supportedVersions, versions)
    assert.equal(report.acceptanceScope, 'not-assessed')
    return { status, report, child }
  }

  // Exercise the real child path, not only the pure classification helper.
  const previous = process.env.DSH_UNDECLARED_CANARY_VERSION
  process.env.DSH_UNDECLARED_CANARY_VERSION = '1'
  try {
    for (const version of versions) {
      const result = await fixture(version)
      assert.equal(result.status, 0)
      assert.equal(result.report.classification, 'declared-compatible')
      assert.equal(result.report.declaredSupport, true)
      assert.equal(result.report.stage, 'isolated-install')
      assert.equal(result.report.checkExecuted, true)
      assert.deepEqual(result.child, { version, undeclared: null })
      assert.equal(buildCanaryTrackingIssue(result.report, undefined, metadata), undefined)
    }
  } finally {
    if (previous === undefined) delete process.env.DSH_UNDECLARED_CANARY_VERSION
    else process.env.DSH_UNDECLARED_CANARY_VERSION = previous
  }
  const hole = await fixture(future)
  assert.equal(hole.report.classification, 'candidate-compatible')
  assert.equal(hole.report.hostAdmission, 'outside-range')
  assert.equal(hole.report.declaredSupport, false)
  assert.deepEqual(hole.child, { version: future, undeclared: '1' })
  const tracker = buildCanaryTrackingIssue(hole.report, undefined, metadata)
  assert.equal(tracker.state, 'passed-needs-full-validation')
  assert.ok(tracker.body.includes('`' + baseline + '`'))
  assert.ok(tracker.body.includes('Full user acceptance: not assessed'))

  for (const version of ['0.1.7-rc.1', '0.1.7-rc.2', '0.2.0-rc.1', '0.2.0-rc.2', '0.2.1-alpha.6', '0.2.2-rc.6']) {
    const result = await fixture(version)
    assert.equal(result.report.status, 'skipped')
    assert.equal(result.report.checkExecuted, false)
    assert.equal(result.report.declaredSupport, false)
    assert.equal(result.child, undefined)
  }

  const candidate = await fixture(future, 1)
  assert.equal(candidate.report.hostAdmission, 'outside-range')
  assert.equal(candidate.report.declaredSupport, false)
  assert.equal(candidate.report.checkExecuted, true)
  const repeatedCandidate = await fixture(future, 1)
  assert.equal(buildCanaryTrackingIssue(candidate.report, repeatedCandidate.report, metadata).state, 'compatibility-failed')

  for (const result of [await fixture('0.1.1-rc.2'), await fixture(versions.at(-1), 0, ['latest'])]) {
    assert.equal(result.status, 0)
    assert.equal(result.child, undefined)
    assert.equal(result.report.status, 'skipped')
    assert.equal(result.report.checkExecuted, false)
    assert.equal(buildCanaryTrackingIssue(result.report, undefined, metadata), undefined)
  }
  const failed = await fixture(versions.at(-1), 1)
  const repeated = await fixture(versions.at(-1), 1)
  assert.equal(failed.status, 1)
  const regression = buildCanaryTrackingIssue(failed.report, repeated.report, metadata)
  assert.equal(regression.state, 'declared-regression')
  assert.equal(regression.label, 'bug')
  assert.equal(regression.marker, `<!-- dsh-canary-regression:${versions.at(-1)} -->`)
  assert.notEqual(regression.marker, `<!-- dsh-canary:${versions.at(-1)} -->`)
  assert.ok(regression.title.includes('regression on declared'))
  const infrastructure = await fixture(versions.at(-1), 2)
  assert.equal(infrastructure.status, 2)
  assert.equal(buildCanaryTrackingIssue(failed.report, infrastructure.report, metadata).state, 'infrastructure-blocked')
  const recovered = await fixture(versions.at(-1))
  assert.equal(buildCanaryTrackingIssue(failed.report, recovered.report, metadata), undefined)
  const summary = await readFile(summaryPath, 'utf8')
  assert.match(summary, /DSH next: skipped\n\n- Version: 0\.1\.1-rc\.2\n- Check executed: no/u)
  assert.ok(summary.includes(`DSH next: pass\n\n- Version: ${baseline}\n- Check executed: yes`))
  assert.ok(!Number.isNaN(Date.parse(recovered.report.checkedAt)))
  console.log(`canary multi-version regression: ${fixtureRuns} child-routing scenarios passed`)
} finally {
  if (previousStepSummary === undefined) delete process.env.GITHUB_STEP_SUMMARY
  else process.env.GITHUB_STEP_SUMMARY = previousStepSummary
  await rm(root, { recursive: true, force: true })
}
