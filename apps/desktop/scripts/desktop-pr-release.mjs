import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'

const workflow = 'packaging.yml'
const artifactName = 'writing-agent-pr-desktop-validation'
const requiredJobs = [
  'check (ubuntu-latest)', 'check (windows-latest)',
  'm0-foundation (ubuntu-latest)', 'm0-foundation (windows-latest)', 'desktop-pr',
]
const versionPattern = /^(\d+)\.(\d+)\.(\d+)(?:-rc\.(\d+))?$/u
const shaPattern = /^[a-f0-9]{40}$/u
const installerName = version => `Writing-Agent-Setup-${version}-x64.exe`
const loadJson = async path => JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/u, ''))

function gh(...args) {
  return execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }).trim()
}

function api(path, ...args) {
  return JSON.parse(gh('api', path, ...args))
}

async function digest(path) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest('hex')
}

function checksum(text, name) {
  const rows = text.replace(/^\uFEFF/u, '').split(/\r?\n/u)
    .map(row => /^([a-f0-9]{64}) {2}(.+)$/iu.exec(row))
    .filter(row => row?.[2] === name)
  if (rows.length !== 1) throw new Error(`Expected exactly one checksum for ${name}`)
  return rows[0][1].toLowerCase()
}

function compareVersions(left, right) {
  const parts = version => versionPattern.exec(version).slice(1).map(value => value === undefined ? Infinity : Number(value))
  const a = parts(left), b = parts(right)
  const different = a.findIndex((value, index) => value !== b[index])
  return different === -1 ? 0 : a[different] > b[different] ? 1 : -1
}

export function selectUpgradeBaseline(releases, currentVersion) {
  if (!versionPattern.test(currentVersion)) throw new Error('Unsupported desktop version')
  return releases.flatMap(release => {
    const version = release.tag_name?.replace(/^desktop-v/u, '')
    if (release.draft !== false || !release.published_at || !versionPattern.test(version) ||
        release.tag_name !== `desktop-v${version}` || compareVersions(version, currentVersion) >= 0) return []
    const installer = release.assets.find(asset => asset.name === installerName(version) && asset.state === 'uploaded')
    const sums = release.assets.find(asset => asset.name === 'SHA256SUMS.txt' && asset.state === 'uploaded')
    return installer && sums ? [{ tag: release.tag_name, version, installer }] : []
  }).sort((a, b) => compareVersions(b.version, a.version))[0]
}

function releases(repo) {
  return api(`repos/${repo}/releases?per_page=100`, '--paginate', '--slurp').flat()
}

function publicUrl(repo, tag, file) {
  return `https://github.com/${repo}/releases/download/${tag}/${file}`
}

function downloadPublic(url, path) {
  execFileSync(process.platform === 'win32' ? 'curl.exe' : 'curl', [
    '--fail', '--silent', '--show-error', '--location', '--retry', '2', '--retry-all-errors', '--connect-timeout', '20',
    '--max-time', '180', '--output', path, url,
  ], { stdio: 'inherit' })
}

async function baseline(repo, dir) {
  const { version } = await loadJson(new URL('../package.json', import.meta.url))
  const previous = selectUpgradeBaseline(releases(repo), version)
  if (!previous) throw new Error(`No public desktop installer before ${version}`)
  const { tag, installer } = previous
  await mkdir(dir, { recursive: true })
  gh('release', 'download', tag, '--repo', repo, '--dir', dir, '--pattern', installer.name, '--pattern', 'SHA256SUMS.txt')
  const expected = checksum(await readFile(join(dir, 'SHA256SUMS.txt'), 'utf8'), installer.name)
  const path = join(dir, installer.name)
  if ((await stat(path)).size !== installer.size || await digest(path) !== expected ||
      (installer.digest && installer.digest !== `sha256:${expected}`)) throw new Error('Previous public installer checksum mismatch')
  console.log(path)
}

export function selectVerifiedPrRun(pull, runs, repo) {
  if (!pull.merged || pull.head?.repo?.full_name !== repo || pull.base?.repo?.full_name !== repo ||
      pull.base.ref !== 'main' || !shaPattern.test(pull.merge_commit_sha)) {
    throw new Error('Expected a same-repository PR merged into main')
  }
  const run = runs.find(run => run.event === 'pull_request' && run.conclusion === 'success' &&
    run.head_sha === pull.head.sha && (!run.pull_requests?.length || run.pull_requests.some(pr => pr.number === pull.number)))
  if (!run) throw new Error('No successful packaging run for the merged PR head')
  return run
}

export function verifySource(pull, run, proof, candidate, tested, merged, repo) {
  if (proof.repo !== repo || proof.prNumber !== pull.number || proof.runId !== String(run.id) ||
      proof.head !== pull.head.sha || proof.sourceRevision !== candidate.sourceRevision || proof.tree !== tested.tree.sha) {
    throw new Error('Archived installer is not bound to this PR and workflow run')
  }
  if (tested.sha !== candidate.sourceRevision || merged.sha !== pull.merge_commit_sha ||
      tested.parents?.[1]?.sha !== pull.head.sha || tested.tree.sha !== merged.tree.sha) {
    throw new Error('Tested PR source tree does not match the merged source tree')
  }
}

export async function verifyCandidate(dir, version) {
  if (!versionPattern.test(version)) throw new Error('Expected a desktop version')
  const manifest = await loadJson(join(dir, 'build-manifest.json'))
  const name = installerName(version)
  const assets = [name, `${name}.blockmap`]
  if (manifest.version !== version || !shaPattern.test(manifest.sourceRevision) || !assets.every(file => manifest.artifacts.includes(file))) {
    throw new Error('Candidate build manifest does not match the merged version')
  }
  const sums = await readFile(join(dir, 'SHA256SUMS.txt'), 'utf8')
  const hashes = {}
  for (const file of assets) {
    if (!(await stat(join(dir, file))).size) throw new Error(`Empty candidate asset: ${file}`)
    hashes[file] = await digest(join(dir, file))
    if (hashes[file] !== checksum(sums, file)) throw new Error(`Candidate checksum mismatch: ${file}`)
  }
  const install = await loadJson(join(dir, 'installer-test.json'))
  const upgrade = await loadJson(join(dir, 'upgrade-test.json'))
  if (install.install !== 'PASS' || install.interactiveAutoLaunch !== 'PASS' || install.uninstall !== 'PASS' ||
      install.smoke?.result?.version !== version || install.smoke?.result?.status !== 'ready' ||
      install.installerSha256 !== hashes[name] || install.installerBytes !== (await stat(join(dir, name))).size) {
    throw new Error('Candidate does not match the clean installation receipt')
  }
  if (upgrade.upgrade !== 'PASS' || upgrade.workspacePreservedDuringUpgrade !== 'PASS' ||
      upgrade.appDataPreservedDuringUpgrade !== 'PASS' || upgrade.uninstall !== 'PASS' ||
      upgrade.current?.version !== version || upgrade.current?.installerSha256 !== hashes[name] ||
      !versionPattern.test(upgrade.previous?.version) || compareVersions(upgrade.previous.version, version) >= 0 ||
      !/^[a-f0-9]{64}$/u.test(upgrade.previous.installerSha256)) {
    throw new Error('Candidate does not match the data-preserving upgrade receipt')
  }
  return { version, sourceRevision: manifest.sourceRevision, assets, hashes, previousVersion: upgrade.previous.version }
}

async function seal(repo, dir) {
  const { version } = await loadJson(new URL('../package.json', import.meta.url))
  const candidate = await verifyCandidate(dir, version)
  const event = await loadJson(process.env.GITHUB_EVENT_PATH)
  const revision = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  const tree = execFileSync('git', ['rev-parse', 'HEAD^{tree}'], { encoding: 'utf8' }).trim()
  const runId = process.env.GITHUB_RUN_ID
  if (revision !== candidate.sourceRevision || !event.pull_request?.number || !runId) throw new Error('Missing PR build provenance')
  await writeFile(join(dir, 'pr-build.json'), JSON.stringify({ repo, prNumber: event.pull_request.number,
    runId, head: event.pull_request.head.sha, sourceRevision: revision, tree }, null, 2))
}

async function verify(repo, dir, prNumber) {
  if (!/^[1-9]\d*$/u.test(prNumber)) throw new Error('Enter a positive PR number')
  const pull = api(`repos/${repo}/pulls/${prNumber}`)
  if (!shaPattern.test(pull.head?.sha)) throw new Error('Invalid PR head commit')
  const runs = api(`repos/${repo}/actions/workflows/${workflow}/runs?event=pull_request&status=success&head_sha=${pull.head.sha}`).workflow_runs
  const run = selectVerifiedPrRun(pull, runs, repo)
  const jobs = api(`repos/${repo}/actions/runs/${run.id}/jobs?filter=all&per_page=100`).jobs.sort((a, b) => b.id - a.id)
  if (!requiredJobs.every(name => jobs.find(job => job.name === name)?.conclusion === 'success')) {
    throw new Error('Packaging run is missing a required successful check')
  }
  execFileSync('gh', ['run', 'download', String(run.id), '--repo', repo, '--name', artifactName, '--dir', dir], { stdio: 'inherit' })
  const merge = pull.merge_commit_sha
  const info = api(`repos/${repo}/contents/apps/desktop/package.json?ref=${merge}`)
  const { version } = JSON.parse(Buffer.from(info.content, 'base64').toString('utf8'))
  const candidate = await verifyCandidate(dir, version)
  const proof = await loadJson(join(dir, 'pr-build.json'))
  verifySource(pull, run, proof, candidate, api(`repos/${repo}/git/commits/${candidate.sourceRevision}`),
    api(`repos/${repo}/git/commits/${merge}`), repo)
  const plan = { ...candidate, merge, prNumber, runId: run.id }
  await writeFile(join(dir, 'promotion.json'), JSON.stringify(plan, null, 2))
  console.log(`Verified ${installerName(version)} for PR #${prNumber}, SHA-256 ${candidate.hashes[installerName(version)]}`)
}

async function checkReleaseAssets(release, files, allowMissing) {
  if (release.assets.some(asset => !files.some(file => basename(file) === asset.name))) throw new Error('Unexpected release asset')
  const missing = []
  for (const path of files) {
    const asset = release.assets.find(asset => asset.name === basename(path))
    if (!asset && allowMissing) missing.push(path)
    else if (asset?.state !== 'uploaded' || asset.size !== (await stat(path)).size || asset.digest !== `sha256:${await digest(path)}`) {
      throw new Error(`Release asset mismatch: ${basename(path)}`)
    }
  }
  return missing
}

export async function publishVerifiedRelease(repo, dir, operations = { gh, api, releases, downloadPublic }) {
  const plan = await loadJson(join(dir, 'promotion.json'))
  const candidate = await verifyCandidate(dir, plan.version)
  if (!shaPattern.test(plan.merge) || candidate.sourceRevision !== plan.sourceRevision ||
      !candidate.assets.every(file => candidate.hashes[file] === plan.hashes[file])) throw new Error('Verified artifact changed before publication')
  if (!candidate.version.includes('-rc.')) throw new Error('This workflow publishes desktop RCs')
  const tag = `desktop-v${candidate.version}`
  const tagRef = `refs/tags/${tag}`
  const existingTags = operations.api(`repos/${repo}/git/matching-refs/tags/${tag}`)
  if (existingTags.some(ref => ref.ref === tagRef) && operations.api(`repos/${repo}/commits/${tag}`).sha !== plan.merge) {
    throw new Error('Existing release tag points to a different commit')
  }
  const sums = candidate.assets.map(file => `${candidate.hashes[file]}  ${file}`).join('\n') + '\n'
  const publicDir = join(dir, 'release-assets')
  await mkdir(publicDir)
  const sumPath = join(publicDir, 'SHA256SUMS.txt')
  await writeFile(sumPath, sums)
  const files = [...candidate.assets.map(file => join(dir, file)), sumPath]
  const notesPath = join(publicDir, 'notes.md')
  const comparison = `desktop-v${candidate.previousVersion}`
  const notes = `适用于 Windows x64。此 RC 提供手动安装。\n\n已验证新装、安装结束自动启动及从 ${candidate.previousVersion} 升级时的数据保留。[查看构建和验证](https://github.com/${repo}/actions/runs/${plan.runId})。安装包可用 SHA256SUMS.txt 校验。\n`
  await writeFile(notesPath, notes)
  let release = operations.releases(repo).find(entry => entry.tag_name === tag)
  if (!release) {
    operations.gh('release', 'create', tag, '--repo', repo, '--draft', '--prerelease', '--latest=false',
      '--target', plan.merge, '--title', `Writing Agent 桌面版 ${candidate.version}（Windows x64）`,
      '--generate-notes', '--notes-start-tag', comparison, '--notes-file', notesPath)
    release = operations.releases(repo).find(entry => entry.tag_name === tag)
  }
  if (!release?.prerelease || release.target_commitish !== plan.merge) {
    throw new Error('Existing release does not match the verified publish plan')
  }
  const missing = await checkReleaseAssets(release, files, release.draft)
  if (release.draft) {
    if (missing.length) {
      operations.gh('release', 'upload', tag, ...missing, '--repo', repo)
      await checkReleaseAssets(operations.releases(repo).find(entry => entry.tag_name === tag), files, false)
    }
    operations.gh('release', 'edit', tag, '--repo', repo, '--draft=false', '--prerelease', '--latest=false')
  }
  if (operations.api(`repos/${repo}/commits/${tag}`).sha !== plan.merge) throw new Error('Release tag does not resolve to the verified merge commit')
  const name = installerName(candidate.version)
  const publicInstaller = join(publicDir, 'public-download.exe')
  await operations.downloadPublic(publicUrl(repo, tag, name), publicInstaller)
  if (await digest(publicInstaller) !== candidate.hashes[name]) throw new Error('Public installer checksum mismatch')
  console.log(`Verified public release https://github.com/${repo}/releases/tag/${tag}`)
}

if (import.meta.main) {
  const [command, directory, prNumber] = process.argv.slice(2)
  const repo = process.env.GITHUB_REPOSITORY
  if (!repo || !/^[\w.-]+\/[\w.-]+$/u.test(repo) || !directory) throw new Error('Expected GITHUB_REPOSITORY and an artifact directory')
  const dir = resolve(directory)
  if (command === 'baseline') await baseline(repo, dir)
  else if (command === 'seal') await seal(repo, dir)
  else if (command === 'verify') await verify(repo, dir, prNumber)
  else if (command === 'publish') await publishVerifiedRelease(repo, dir)
  else throw new Error('Expected baseline, seal, verify, or publish')
}
