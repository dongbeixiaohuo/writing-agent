import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { copyFileSync, readFileSync } from 'node:fs'
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { test } from 'node:test'
import { publishVerifiedRelease, selectUpgradeBaseline, selectVerifiedPrRun, verifyCandidate, verifySource } from '../apps/desktop/scripts/desktop-pr-release.mjs'

const repo = 'dongbeixiaohuo/writing-agent'
const head = 'a'.repeat(40)
const merge = 'b'.repeat(40)
const built = 'c'.repeat(40)
const tree = 'd'.repeat(40)
const version = '1.0.0-rc.150'
const exe = `Writing-Agent-Setup-${version}-x64.exe`
const blockmap = `${exe}.blockmap`
const sha256 = value => createHash('sha256').update(value).digest('hex')

function release(version, changes = {}) {
  return { tag_name: `desktop-v${version}`, draft: false, published_at: '2026-12-05', assets: [
    { name: `Writing-Agent-Setup-${version}-x64.exe`, state: 'uploaded' },
    { name: 'SHA256SUMS.txt', state: 'uploaded' },
  ], ...changes }
}

test('upgrade baseline finds the highest older public desktop version with both files', () => {
  const releases = [release('1.0.0-rc.99'), release('1.0.0-rc.148', { draft: true }), release(version),
    release('1.0.0-rc.149', { assets: [] }), release('1.0.0-rc.147'), release('0.11.0', { tag_name: 'v0.11.0' })]
  assert.equal(selectUpgradeBaseline(releases, version).version, '1.0.0-rc.147')
})

test('publication uses a successful run of the exact PR head and the same merged tree', () => {
  const pull = { merged: true, number: 73, merge_commit_sha: merge, head: { sha: head, repo: { full_name: repo } },
    base: { ref: 'main', repo: { full_name: repo } } }
  const run = { id: 12, event: 'pull_request', conclusion: 'success', head_sha: head, pull_requests: [{ number: 73 }] }
  assert.equal(selectVerifiedPrRun(pull, [{ ...run, event: 'push' }, { ...run, pull_requests: [{ number: 74 }] }, run], repo).id, 12)
  assert.equal(selectVerifiedPrRun(pull, [{ ...run, pull_requests: [] }], repo).id, 12)
  assert.throws(() => selectVerifiedPrRun({ ...pull, merged: false }, [run], repo), /merged into main/u)
  assert.throws(() => selectVerifiedPrRun(pull, [{ ...run, head_sha: built }], repo), /No successful/u)
  const tested = { sha: built, tree: { sha: tree }, parents: [{ sha: merge }, { sha: head }] }
  const proof = { repo, prNumber: 73, runId: '12', head, sourceRevision: built, tree }
  const merged = { sha: merge, tree: { sha: tree } }
  const candidate = { sourceRevision: built }
  assert.doesNotThrow(() => verifySource(pull, run, proof, candidate, tested, merged, repo))
  assert.throws(() => verifySource(pull, run, { ...proof, prNumber: 74 }, candidate, tested, merged, repo), /not bound/u)
  assert.throws(() => verifySource(pull, run, proof, candidate, tested, { tree: { sha: merge } }, repo), /source tree/u)
  assert.throws(() => verifySource(pull, run, proof, candidate, { ...tested, parents: [{}, { sha: merge }] }, merged, repo), /source tree/u)
})

async function writeCandidate(t) {
  const dir = await mkdtemp(join(tmpdir(), 'writing-agent-pr-release-'))
  t.after(() => rm(dir, { force: true, recursive: true }))
  const installer = 'packaged installer bytes'
  const map = 'blockmap bytes'
  const hash = sha256(installer)
  const put = (file, content) => writeFile(join(dir, file), typeof content === 'string' ? content : JSON.stringify(content))
  const install = { install: 'PASS', interactiveAutoLaunch: 'PASS', uninstall: 'PASS', installerSha256: hash,
    installerBytes: Buffer.byteLength(installer), smoke: { result: { status: 'ready', version } } }
  const upgrade = { upgrade: 'PASS', uninstall: 'PASS', appDataPreservedDuringUpgrade: 'PASS', workspacePreservedDuringUpgrade: 'PASS',
    current: { version, installerSha256: hash }, previous: { version: '1.0.0-rc.147', installerSha256: 'e'.repeat(64) } }
  await Promise.all([
    put(exe, installer), put(blockmap, map),
    put('build-manifest.json', { version, sourceRevision: built, artifacts: [exe, blockmap, 'latest.yml'] }),
    put('SHA256SUMS.txt', `${hash}  ${exe}\n${sha256(map)}  ${blockmap}\n`),
    put('installer-test.json', install), put('upgrade-test.json', upgrade),
  ])
  return { dir, hash, put, install, upgrade }
}

test('installer bytes must match clean-install and upgrade receipts before reuse', async t => {
  const { dir, hash, put, install, upgrade } = await writeCandidate(t)
  assert.equal((await verifyCandidate(dir, version)).hashes[exe], hash)
  await put('installer-test.json', { ...install, installerSha256: 'f'.repeat(64) })
  await assert.rejects(verifyCandidate(dir, version), /clean installation receipt/u)
  await put('installer-test.json', install)
  await put('upgrade-test.json', { ...upgrade, workspacePreservedDuringUpgrade: 'FAIL' })
  await assert.rejects(verifyCandidate(dir, version), /upgrade receipt/u)
  await put('upgrade-test.json', upgrade)
  await put(exe, 'different installer bytes')
  await assert.rejects(verifyCandidate(dir, version), /checksum mismatch/u)
})

test('publication uploads the verified bytes and preserves the same release on retry', async t => {
  const { dir, hash, put } = await writeCandidate(t)
  const tag = `desktop-v${version}`
  const plan = { ...await verifyCandidate(dir, version), merge, prNumber: '73', runId: 12 }
  await put('promotion.json', plan)
  const uploadedDir = join(dir, 'mock-github-assets')
  await mkdir(uploadedDir)
  const state = { tag_name: tag, draft: true, prerelease: true, target_commitish: merge, assets: [] }
  const writes = []
  const operations = {
    api: path => path.includes('matching-refs') ? [] : { sha: merge },
    releases: () => writes.length ? [state] : [],
    gh: (_group, command, releaseTag, ...args) => {
      assert.equal(releaseTag, tag)
      writes.push(command)
      if (command === 'edit') state.draft = false
      if (command === 'upload') {
        for (const path of args.slice(0, args.indexOf('--repo'))) {
          const file = basename(path)
          const bytes = readFileSync(path)
          copyFileSync(path, join(uploadedDir, file))
          state.assets.push({ name: file, state: 'uploaded', size: bytes.length, digest: `sha256:${sha256(bytes)}` })
        }
      }
    },
    downloadPublic: (url, path) => {
      assert.ok(url.endsWith(`/${tag}/${exe}`))
      return copyFile(join(uploadedDir, exe), path)
    },
  }
  await publishVerifiedRelease(repo, dir, operations)
  assert.deepEqual(writes, ['create', 'upload', 'edit'])
  assert.equal(sha256(await readFile(join(uploadedDir, exe))), hash)
  assert.equal(state.assets.some(asset => asset.name === 'latest.yml'), false)
  await rm(join(dir, 'release-assets'), { recursive: true })
  await publishVerifiedRelease(repo, dir, operations)
  assert.deepEqual(writes, ['create', 'upload', 'edit'])
})
