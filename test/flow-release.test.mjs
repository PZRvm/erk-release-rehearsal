import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, cpSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { delimiter, join } from 'node:path'
import { test } from 'node:test'
import {
  checksumsCommand,
  collectCommand,
  publishCommand
} from '../src/lib/release/flow-release.mjs'
import { prepareUpdateAssets } from '../src/lib/update/update-assets.mjs'
import { renderAppcast } from '../src/lib/update/appcast.mjs'
import { resolveTargets } from '../src/lib/config/config.mjs'
import { artifactNames } from '../src/lib/plan/plan.mjs'
import {
  ALL_TARGETS,
  BASE_TARGETS,
  MAC_ONLY,
  NOTES,
  TWO_TARGETS,
  WIN_ONLY,
  buildFixture,
  plan
} from './fixtures/release-assets.mjs'
import { commitAll, initRepo, json, makeKeys, signEd25519, tempDir, write } from './helpers.mjs'

const require = createRequire(import.meta.url)
const yaml = require('js-yaml')
const ORIGINAL_CWD = process.cwd()

/**
 * 一个能执行发布命令的项目：git 仓库、打包配置、发布说明，以及 collect 之后的两个目录
 * （各目标的产物目录与汇总后的附件目录）。当前工作目录切到项目里，测试结束后切回。
 * collect 为 false 时只准备产物目录，留给测试自己调用 erk collect。
 * buildVersion 给出时 macOS 产物带构建号。
 */
async function releaseProject(
  t,
  targets = BASE_TARGETS,
  { collect = true, config = {}, buildVersion } = {}
) {
  const dir = tempDir('erk-publish-')
  initRepo(dir)
  json(join(dir, 'package.json'), { name: 'demo-app', version: '1.2.3', main: 'index.js' })
  write(
    join(dir, 'electron-builder.yml'),
    'appId: com.octo.app\nproductName: Demo App\npublish:\n  provider: github\n  owner: octo\n  repo: app\n'
  )
  json(join(dir, 'release-kit.config.json'), {
    targets: targets.map((target) => target.id),
    ...config
  })
  write(join(dir, 'changelogs', 'release-notes-v1.2.3.md'), NOTES)
  const commit = commitAll(dir, 'app 1.2.3')

  // 只为声明的目标生成产物：没声明的目标不能出现在产物目录里。
  const fixture = buildFixture({ targets, buildVersion })
  process.env.SPARKLE_PUBLIC_ED_KEY = fixture.keys.publicKey
  const assets = join(dir, 'dist', 'release-assets')
  if (collect) await prepareUpdateAssets(fixture.root, assets, plan, NOTES, targets)

  process.chdir(dir)
  t.after(() => {
    process.chdir(ORIGINAL_CWD)
    delete process.env.SPARKLE_PUBLIC_ED_KEY
  })
  return { dir, assets, artifacts: fixture.root, commit, keys: fixture.keys }
}

// 不真的调用 GitHub：默认没有上一个 Release。releases 是 Release 列表，appcasts 是按附件 id 给出的内容。
function fakeApi({ releases = [], appcasts = {} } = {}) {
  // 和 GitHub REST 一样，必须按附件 id 读取上一版附件。
  const nameOfId = new Map(
    releases.flatMap((release) => (release.assets || []).map((asset) => [asset.id, asset.name]))
  )
  return {
    get(path) {
      return path.includes('/releases?') ? releases : null
    },
    asset(path) {
      const id = Number(/^repos\/[^/]+\/[^/]+\/releases\/assets\/(\d+)$/.exec(path)?.[1])
      return appcasts[nameOfId.get(id)] ?? appcasts[id] ?? null
    },
    removeAsset: () => ''
  }
}

// 上一版 v1.2.2 的 Release；默认六个目标都发过。
function previousRelease(
  names = [
    'appcast-arm64.xml',
    'appcast-x64.xml',
    'demo-app-1.2.2-mac-arm64.dmg',
    'demo-app-1.2.2-mac-arm64.zip',
    'demo-app-1.2.2-mac-x64.zip',
    'demo-app-1.2.2-win-x64-setup.exe',
    'demo-app-1.2.2-win-arm64-setup.exe',
    'demo-app-1.2.2-linux-x86_64.AppImage',
    'demo-app-1.2.2-linux-arm64.AppImage'
  ]
) {
  return [
    {
      tag_name: 'v1.2.2',
      draft: false,
      prerelease: false,
      assets: names.map((name, index) => ({ id: index + 1, name, size: 2048 }))
    }
  ]
}

// 不真的调用 GitHub：记下 publish 收到的内容并返回一个假地址。
function fakePublish(calls) {
  return async (input) => {
    calls.push(input)
    return { published: true, url: 'https://github.com/octo/app/releases/tag/v1.2.3' }
  }
}

test('单目标 Actions 下载平铺时，collect 与 checksums 使用真实的 macOS 构建清单', async (t) => {
  const targets = resolveTargets({ targets: ['mac-arm64'] })
  const { dir, assets, artifacts } = await releaseProject(t, targets, {
    collect: false,
    buildVersion: '1.2.3.7'
  })
  const input = join(dir, 'flat-artifacts')
  cpSync(join(artifacts, 'installer-mac-arm64'), input, { recursive: true })
  const planFile = join(dir, 'dist', 'release-plan.json')
  await collectCommand(input, assets, { planFile, api: fakeApi() })
  const written = JSON.parse(readFileSync(planFile, 'utf8'))
  assert.deepEqual(written.targets, ['mac-arm64'])
  assert.deepEqual(written.buildVersions, { 'mac-arm64': '1.2.3.7' })
  await checksumsCommand(assets, input, { planFile, api: fakeApi() })
  assert.ok(existsSync(join(assets, 'SHA256SUMS.txt')))
})

test('publish 走完发布前的全部准备，正文里的安装包清单取自声明的目标', async (t) => {
  const { assets, artifacts, commit } = await releaseProject(t)
  const calls = []
  const api = fakeApi()
  const result = await publishCommand(assets, artifacts, { publish: fakePublish(calls), api })
  assert.deepEqual(result, {
    published: true,
    url: 'https://github.com/octo/app/releases/tag/v1.2.3'
  })
  assert.equal(calls.length, 1)
  const [input] = calls
  assert.equal(input.version, '1.2.3')
  assert.equal(input.productName, 'Demo App')
  assert.equal(input.commit, commit)
  assert.deepEqual(input.repository, { owner: 'octo', repo: 'app', source: 'publish' })
  assert.match(input.body, /^## 改进\n- 修复若干问题\n\n---\n\nDemo App v1\.2\.3\n/)
  assert.match(
    input.body,
    /安装包：macOS Apple Silicon（arm64）、macOS Intel（x64）、Windows x64。/
  )
  assert.equal(input.files.length, 10)
})

test('只声明两个目标时 publish 同样可用，正文只列出发布的平台', async (t) => {
  const { assets, artifacts } = await releaseProject(t, TWO_TARGETS)
  const calls = []
  const api = fakeApi()
  await publishCommand(assets, artifacts, { publish: fakePublish(calls), api })
  assert.match(calls[0].body, /安装包：macOS Apple Silicon（arm64）、Windows x64。/)
  assert.equal(calls[0].files.length, 7)
})

test('只发 Windows 时 publish 同样可用，全程不需要 Sparkle 密钥', async (t) => {
  const { assets, artifacts } = await releaseProject(t, WIN_ONLY)
  delete process.env.SPARKLE_PUBLIC_ED_KEY
  const calls = []
  const api = fakeApi()
  await publishCommand(assets, artifacts, { publish: fakePublish(calls), api })
  assert.match(calls[0].body, /安装包：Windows x64、Windows ARM64（arm64）。/)
  assert.deepEqual([...calls[0].files].sort(), [
    'demo-app-1.2.3-win-arm64-setup.exe',
    'demo-app-1.2.3-win-arm64-setup.exe.blockmap',
    'demo-app-1.2.3-win-x64-setup.exe',
    'demo-app-1.2.3-win-x64-setup.exe.blockmap',
    'latest.yml',
    'release-notes-v1.2.3.md'
  ])
  // 正文里没有 Sparkle 的说明：这次发布没有 macOS 安装包。
  assert.doesNotMatch(calls[0].body, /Sparkle/)
})

test('只发 macOS 时 publish 同样可用', async (t) => {
  const { assets, artifacts } = await releaseProject(t, MAC_ONLY)
  const calls = []
  const api = fakeApi()
  await publishCommand(assets, artifacts, { publish: fakePublish(calls), api })
  assert.match(calls[0].body, /安装包：macOS Apple Silicon（arm64）、macOS Intel（x64）。/)
  assert.equal(calls[0].files.length, 7)
  assert.match(calls[0].body, /Sparkle/)
})

test('只发 Windows 时演练同样走完发布准备：只生成校验和', async (t) => {
  const { assets, artifacts } = await releaseProject(t, WIN_ONLY)
  delete process.env.SPARKLE_PUBLIC_ED_KEY
  await checksumsCommand(assets, artifacts, { api: fakeApi() })
  const lines = readFileSync(join(assets, 'SHA256SUMS.txt'), 'utf8').trim().split('\n')
  assert.equal(lines.length, 6)
})

test('声明 Windows arm64 与 Linux 后，正文与附件都包含新目标', async (t) => {
  const { assets, artifacts } = await releaseProject(t, ALL_TARGETS)
  const calls = []
  const api = fakeApi()
  await publishCommand(assets, artifacts, { publish: fakePublish(calls), api })
  assert.match(
    calls[0].body,
    /安装包：macOS Apple Silicon（arm64）、macOS Intel（x64）、Windows x64、Windows ARM64（arm64）、Linux x64（AppImage）、Linux arm64（AppImage）。/
  )
  assert.equal(calls[0].files.length, 16)
  assert.ok(calls[0].files.includes('latest-linux-arm64.yml'))
})

test('演练模式走同一段发布准备：只生成校验和', async (t) => {
  const { assets, artifacts } = await releaseProject(t, TWO_TARGETS)
  await checksumsCommand(assets, artifacts, { api: fakeApi() })
  const lines = readFileSync(join(assets, 'SHA256SUMS.txt'), 'utf8').trim().split('\n')
  // 7 个附件各一行；校验和文件不记录它自己。
  assert.equal(lines.length, 7)
  assert.ok(lines.every((line) => /^[0-9a-f]{64}  \S+$/.test(line)))
})

// 隐患 8：本地重复运行 collect / checksums，或 checksums 之后再 publish，都不能被上一次的输出绊倒。
test('checksums 连续运行两次、之后再 publish 都能通过', async (t) => {
  const { assets, artifacts } = await releaseProject(t, TWO_TARGETS)
  const api = fakeApi()
  await checksumsCommand(assets, artifacts, { api })
  const once = readFileSync(join(assets, 'SHA256SUMS.txt'), 'utf8')
  await checksumsCommand(assets, artifacts, { api })
  // 每次都重新生成，内容与上一次相同。
  assert.equal(readFileSync(join(assets, 'SHA256SUMS.txt'), 'utf8'), once)
  const calls = []
  await publishCommand(assets, artifacts, { publish: fakePublish(calls), api })
  assert.equal(calls[0].files.length, 7)
})

test('erk collect 写出发布计划；带写权限的发布只认计划与核对过的附件，不需要项目的任何配置', async (t) => {
  const { dir, assets, artifacts, commit } = await releaseProject(t, BASE_TARGETS, {
    collect: false
  })
  const planFile = join(dir, 'dist', 'release-plan.json')
  await collectCommand(artifacts, assets, { planFile, api: fakeApi() })
  const written = JSON.parse(readFileSync(planFile, 'utf8'))
  assert.equal(written.version, '1.2.3')
  assert.equal(written.commit, commit)
  assert.deepEqual(written.repository, { owner: 'octo', repo: 'app' })
  assert.deepEqual(written.targets, ['mac-arm64', 'mac-x64', 'win-x64'])
  assert.match(written.body, /Demo App v1\.2\.3/)
  assert.equal(written.files.length, 10)
  assert.ok(written.files.every((entry) => /^[0-9a-f]{64}$/.test(entry.sha256)))

  // 发布任务在一个完全没有项目内容、也不在 git 仓库里的目录中执行：
  // 既没有 package.json、electron-builder 配置，也没有 Sparkle 公钥。
  const elsewhere = tempDir('erk-publish-job-')
  process.chdir(elsewhere)
  delete process.env.SPARKLE_PUBLIC_ED_KEY
  const calls = []
  await publishCommand(assets, undefined, {
    planFile,
    publish: fakePublish(calls),
    api: fakeApi()
  })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].commit, commit)
  assert.equal(calls[0].version, '1.2.3')
  assert.deepEqual([...calls[0].files].sort(), written.files.map((entry) => entry.name).sort())
  assert.match(
    calls[0].body,
    /安装包：macOS Apple Silicon（arm64）、macOS Intel（x64）、Windows x64。/
  )
})

test('计划模式下附件被改动、多出文件或计划与附件对不上时拒绝发布', async (t) => {
  const { dir, assets, artifacts } = await releaseProject(t, TWO_TARGETS, { collect: false })
  const planFile = join(dir, 'dist', 'release-plan.json')
  await collectCommand(artifacts, assets, { planFile, api: fakeApi() })
  const publish = () =>
    publishCommand(assets, undefined, { planFile, publish: fakePublish([]), api: fakeApi() })

  // 附件内容被改动一个字节。
  const dmg = join(assets, 'demo-app-1.2.3-mac-arm64.dmg')
  const original = readFileSync(dmg)
  write(dmg, Buffer.from([original[0] ^ 0xff, ...original.subarray(1)]))
  await assert.rejects(publish(), /与发布计划不一致.*mac-arm64\.dmg/)
  write(dmg, original)

  // 目录里多出一个计划之外的文件。
  const extra = join(assets, 'extra.txt')
  write(extra, 'x')
  await assert.rejects(publish(), /发布计划之外的文件：extra\.txt/)
  rmSync(extra)
  await publish()

  // 计划被改成了别的版本：附件名里带着真正的版本号，对不上。
  const plan = JSON.parse(readFileSync(planFile, 'utf8'))
  write(planFile, JSON.stringify({ ...plan, version: '9.9.9' }))
  await assert.rejects(publish(), /发布计划与附件不一致.*v9\.9\.9/)
})

// 隐患 22：带写权限的发布任务不检出消费方的仓库，只运行 kit 自己。这里按 release.yml 的原样命令、
// 在同样的目录条件下走一遍：工作目录里只有下载下来的附件与发布计划，没有 package.json、node_modules，
// 也不是 git 仓库。gh 是假的（test/fixtures/fake-gh.cjs），不访问 GitHub。
test(
  '发布任务的原样命令：在没有项目文件的目录里按发布计划发布，计划与附件对不上时一次都不调用 gh',
  async (t) => {
    const { dir, assets, artifacts, commit } = await releaseProject(t, TWO_TARGETS, {
      collect: false
    })
    const planFile = join(dir, 'dist', 'release-plan.json')
    await collectCommand(artifacts, assets, { planFile, api: fakeApi() })
    const written = JSON.parse(readFileSync(planFile, 'utf8'))

    const job = tempDir('erk-publish-job-')
    cpSync(assets, join(job, 'dist', 'release-assets'), { recursive: true })
    cpSync(planFile, join(job, 'dist', 'release-plan.json'))
    const bin = tempDir('erk-publish-job-bin-')
    const stateFile = join(bin, 'state.json')
    cpSync(join(import.meta.dirname, 'fixtures', 'fake-gh.cjs'), join(bin, 'gh'))
    chmodSync(join(bin, 'gh'), 0o755)
    const runJob = () => {
      json(stateFile, { commit, tagExists: false, releases: [], latest: null, nextAssetId: 100 })
      return spawnSync(
        process.execPath,
        [
          join(import.meta.dirname, '..', 'cli.mjs'),
          'publish',
          'dist/release-assets',
          '--plan',
          'dist/release-plan.json'
        ],
        {
          cwd: job,
          encoding: 'utf8',
          // 没有 Sparkle 密钥，也没有项目的任何环境：发布计划里已经有发布所需的一切。
          env: {
            PATH: `${bin}${delimiter}${process.env.PATH}`,
            HOME: process.env.HOME,
            GH_TOKEN: 'test',
            FAKE_GH_STATE: stateFile
          }
        }
      )
    }

    // 附件被改动了一个字节：发布任务拒绝，并且没有向 GitHub 发出任何请求。
    const dmg = join(job, 'dist', 'release-assets', 'demo-app-1.2.3-mac-arm64.dmg')
    const original = readFileSync(dmg)
    write(dmg, Buffer.from([original[0] ^ 0xff, ...original.subarray(1)]))
    const refused = runJob()
    assert.notEqual(refused.status, 0)
    assert.match(`${refused.stdout}${refused.stderr}`, /与发布计划不一致.*mac-arm64\.dmg/)
    assert.equal(existsSync(join(bin, 'gh.log')), false)
    write(dmg, original)

    const published = runJob()
    assert.equal(published.status, 0, `${published.stdout}${published.stderr}`)
    assert.match(
      published.stdout,
      /已发布：https:\/\/github\.com\/octo\/app\/releases\/tag\/v1\.2\.3/
    )
    const state = JSON.parse(readFileSync(stateFile, 'utf8'))
    assert.equal(state.latest.draft, false)
    assert.deepEqual(
      state.latest.assets.map((asset) => asset.name).sort(),
      [...written.files.map((entry) => entry.name), 'SHA256SUMS.txt'].sort()
    )
    const calls = readFileSync(join(bin, 'gh.log'), 'utf8').trim().split('\n')
    assert.equal(
      calls.filter((line) => line.startsWith('release upload')).length,
      written.files.length + 1
    )
    assert.match(
      calls.find((line) => line.includes('--method PATCH')),
      /draft=false.*make_latest=true/
    )
  },
  { skip: process.platform === 'win32' }
)

test('演练模式回读 erk collect 写好的计划并核对附件；没有计划时 checksums 会补写', async (t) => {
  const { dir, assets, artifacts } = await releaseProject(t, WIN_ONLY, { collect: false })
  const planFile = join(dir, 'dist', 'release-plan.json')
  await collectCommand(artifacts, assets, { planFile, api: fakeApi() })
  const before = readFileSync(planFile, 'utf8')
  await checksumsCommand(assets, artifacts, { planFile, api: fakeApi() })
  // 计划不被改写；校验和文件照常生成。
  assert.equal(readFileSync(planFile, 'utf8'), before)
  assert.ok(existsSync(join(assets, 'SHA256SUMS.txt')))

  // 计划文件不存在时（本地直接跑 checksums）：在这里写出，之后 publish --plan 就能用。
  rmSync(planFile)
  await checksumsCommand(assets, artifacts, { planFile, api: fakeApi() })
  assert.ok(existsSync(planFile))

  await assert.rejects(
    publishCommand(assets, undefined, {
      planFile: join(dir, 'nowhere.json'),
      publish: fakePublish([])
    }),
    /找不到发布计划.*--plan/
  )
})

test('停发上一版发布过的架构时 collect 拒绝，并且不在输出目录留下半成品', async (t) => {
  // 上一版六个目标都发过；这次不再发 Intel Mac、Windows arm64 与 Linux。
  const { dir, assets, artifacts } = await releaseProject(t, TWO_TARGETS, { collect: false })
  const planFile = join(dir, 'dist', 'release-plan.json')
  await assert.rejects(
    collectCommand(artifacts, assets, {
      planFile,
      api: fakeApi({ releases: previousRelease() })
    }),
    /不再包含上一版（v1\.2\.2）发布过的目标：mac-x64、win-arm64、linux-x64、linux-arm64.*allowDroppedTargets/
  )
  assert.equal(existsSync(assets), false)
  assert.equal(existsSync(planFile), false)
})

test('release.allowDroppedTargets 打开后放行，放行的目标记进发布计划', async (t) => {
  const original = console.warn
  const warnings = []
  console.warn = (message) => warnings.push(message)
  t.after(() => {
    console.warn = original
  })
  const { dir, assets, artifacts, keys } = await releaseProject(t, TWO_TARGETS, {
    collect: false,
    config: { release: { allowDroppedTargets: true } }
  })
  const planFile = join(dir, 'dist', 'release-plan.json')
  // 停发目标 = 上一版发过、这次没声明的 mac-x64：上一版的 appcast 与更新 ZIP 用公钥验过
  // EdDSA 签名之后原样带进这次发布（上一版与这一版同一把密钥）。
  const previousAppcast = renderAppcast({
    baseName: 'demo-app',
    productName: 'Demo App',
    version: '1.2.2',
    arch: 'x64',
    length: 2048,
    signature: signEd25519(keys.privateKey, Buffer.alloc(2048)),
    date: 'Fri, 04 Dec 2026 00:00:00 GMT',
    repository: { owner: 'octo', repo: 'app' },
    minimumSystemVersion: '13.0'
  })
  await collectCommand(artifacts, assets, {
    planFile,
    api: fakeApi({
      releases: previousRelease([
        'appcast-arm64.xml',
        'appcast-x64.xml',
        'demo-app-1.2.2-mac-arm64.zip',
        'demo-app-1.2.2-mac-x64.zip'
      ]),
      appcasts: { 'appcast-x64.xml': previousAppcast }
    }),
    run: (_command, args) => {
      const pattern = args[args.indexOf('--pattern') + 1]
      const dir = args[args.indexOf('--dir') + 1]
      writeFileSync(join(dir, pattern), Buffer.alloc(2048))
      return { status: 0, stderr: '' }
    }
  })
  const written = JSON.parse(readFileSync(planFile, 'utf8'))
  assert.equal(written.compatibility.previous, '1.2.2')
  assert.deepEqual(written.compatibility.dropped, ['mac-x64'])
  assert.ok(warnings.some((line) => /已放行.*mac-x64/.test(line)))
  // 发布计划记下带进来的旧产物。
  assert.equal(written.carried.length, 2)
  assert.deepEqual(
    written.carried.map((entry) => entry.name),
    ['appcast-x64.xml', 'demo-app-1.2.2-mac-x64.zip']
  )
})

test('提高 macOS 最低系统版本时 collect 拒绝', async (t) => {
  // 上一版 arm64 的 appcast 里写的是 12.0；这次构建的清单是 13.0。
  const api = fakeApi({
    releases: previousRelease(['appcast-arm64.xml']),
    appcasts: {
      1: '<rss><sparkle:minimumSystemVersion>12.0</sparkle:minimumSystemVersion></rss>'
    }
  })
  const { assets, artifacts } = await releaseProject(t, MAC_ONLY, { collect: false })
  await assert.rejects(
    collectCommand(artifacts, assets, { api }),
    /提高了 macOS 的最低系统版本（mac-arm64：12\.0 → 13\.0）.*allowRaisedMinimumSystemVersion/
  )
  assert.equal(existsSync(assets), false)
})

test('release.allowRaisedMinimumSystemVersion 打开后放行', async (t) => {
  const original = console.warn
  const warnings = []
  console.warn = (message) => warnings.push(message)
  t.after(() => {
    console.warn = original
  })
  const { dir, assets, artifacts } = await releaseProject(t, MAC_ONLY, {
    collect: false,
    config: { release: { allowRaisedMinimumSystemVersion: true } }
  })
  const planFile = join(dir, 'dist', 'release-plan.json')
  await collectCommand(artifacts, assets, {
    planFile,
    api: fakeApi({
      releases: previousRelease(['appcast-arm64.xml']),
      appcasts: {
        'appcast-arm64.xml': renderAppcast({
          baseName: 'demo-app',
          productName: 'Demo App',
          version: '1.2.2',
          arch: 'arm64',
          length: 2048,
          signature: 'A'.repeat(86) + '==',
          date: 'Fri, 04 Dec 2026 00:00:00 GMT',
          repository: { owner: 'octo', repo: 'app' },
          minimumSystemVersion: '12.0'
        })
      }
    })
  })
  const written = JSON.parse(readFileSync(planFile, 'utf8'))
  assert.deepEqual(written.compatibility.raised, [
    { target: 'mac-arm64', from: '12.0', to: '13.0' }
  ])
  assert.ok(warnings.some((line) => /已放行.*12\.0 提高到 13\.0/.test(line)))
})

test('首次发布没有可比的上一版；草稿、预发布与更高的版本都不参与比较', async (t) => {
  const { artifacts } = await releaseProject(t, TWO_TARGETS)
  const run = (name, releases) =>
    collectCommand(artifacts, join(artifacts, '..', name), { api: fakeApi({ releases }) })
  await run('first-release', [])
  await run('newer-exists', [{ tag_name: 'v9.0.0', draft: false, prerelease: false, assets: [] }])
  await run('invisible', [
    { tag_name: 'v1.2.2', draft: true, prerelease: false, assets: [] },
    { tag_name: 'v1.2.1', draft: false, prerelease: true, assets: [] }
  ])
})

// ---------------------------------------------------------------------------
// 构建号（T9a）：汇总校验与发布计划。构建版本是应用实际的 CFBundleVersion，与发布版本分开记录；
// appcast 的 sparkle:version 用它，Sparkle 按它比较新旧。
// ---------------------------------------------------------------------------

test('带构建号：汇总通过，发布计划记下各 macOS 架构的构建版本；不带构建号时计划里没有这一项', async (t) => {
  const built = await releaseProject(t, MAC_ONLY, { collect: false, buildVersion: '1.2.3.7' })
  const planFile = join(built.dir, 'dist', 'release-plan.json')
  await collectCommand(built.artifacts, built.assets, { planFile, api: fakeApi() })
  const written = JSON.parse(readFileSync(planFile, 'utf8'))
  assert.deepEqual(written.buildVersions, { 'mac-arm64': '1.2.3.7', 'mac-x64': '1.2.3.7' })
  for (const arch of ['arm64', 'x64']) {
    const appcast = readFileSync(join(built.assets, `appcast-${arch}.xml`), 'utf8')
    assert.ok(appcast.includes('<sparkle:version>1.2.3.7</sparkle:version>'), arch)
    assert.ok(appcast.includes('<sparkle:shortVersionString>1.2.3</sparkle:shortVersionString>'))
  }
  // 演练：回读发布计划，附件与它（含构建版本）核对一致。
  await checksumsCommand(built.assets, built.artifacts, { planFile, api: fakeApi() })

  // 不带构建号：发布计划与以前逐项相同，没有 buildVersions 这一项。
  const plain = await releaseProject(t, MAC_ONLY, { collect: false })
  const plainPlan = join(plain.dir, 'dist', 'release-plan.json')
  await collectCommand(plain.artifacts, plain.assets, { planFile: plainPlan, api: fakeApi() })
  const plainWritten = JSON.parse(readFileSync(plainPlan, 'utf8'))
  assert.equal('buildVersions' in plainWritten, false)
  assert.deepEqual(
    Object.keys(plainWritten),
    Object.keys(written).filter((key) => key !== 'buildVersions')
  )
})

test('构建版本回退时 collect 拒绝，不在输出目录留下半成品', async (t) => {
  const { assets, artifacts } = await releaseProject(t, MAC_ONLY, {
    collect: false,
    buildVersion: '4999'
  })
  const api = fakeApi({
    releases: previousRelease(['appcast-arm64.xml', 'appcast-x64.xml']),
    appcasts: {
      1: '<rss><sparkle:version>5000</sparkle:version></rss>',
      2: '<rss><sparkle:version>5000</sparkle:version></rss>'
    }
  })
  await assert.rejects(
    collectCommand(artifacts, assets, { api }),
    /构建版本（CFBundleVersion）不高于上一版（v1\.2\.2）：mac-arm64：5000 → 4999，mac-x64：5000 → 4999/
  )
  assert.equal(existsSync(assets), false)
})

test('清单、归档与 appcast 对不上构建版本时汇总拒绝', async (t) => {
  const folder = 'installer-mac-arm64'
  const manifestFile = `${folder}/erk-manifest-darwin-arm64.json`
  const appcastFile = `${folder}/appcast-arm64.xml`
  const withBuildVersion = (buildVersion) => async (t) => {
    const { artifacts } = await releaseProject(t, MAC_ONLY, { collect: false, buildVersion })
    return artifacts
  }
  const patchJson = (root, file, patcher) => {
    const full = join(root, file)
    write(full, JSON.stringify(patcher(JSON.parse(readFileSync(full, 'utf8')))))
  }
  const patchText = (root, file, from, to) => {
    const full = join(root, file)
    const text = readFileSync(full, 'utf8')
    assert.ok(text.includes(from), `${file} 里找不到 ${from}`)
    write(full, text.replace(from, to))
  }
  const reject = (root, message) =>
    assert
      .rejects(
        prepareUpdateAssets(root, join(root, 'release-assets'), plan, NOTES, MAC_ONLY),
        message,
        '汇总必须拒绝，并且不在输出目录留下半成品'
      )
      .then(() => assert.equal(existsSync(join(root, 'release-assets')), false))

  // 不带构建号的产物，清单与 appcast 被一起改成带构建号：签名有效、appcast 与清单也对得上，只有 ZIP 里的应用还说自己是 1.2.3。
  const plain = await withBuildVersion()(t)
  patchJson(plain, manifestFile, (manifest) => ({ ...manifest, buildVersion: '1.2.3.7' }))
  patchText(
    plain,
    appcastFile,
    '<sparkle:version>1.2.3</sparkle:version>',
    '<sparkle:version>1.2.3.7</sparkle:version>'
  )
  await reject(plain, /构建清单与更新 ZIP 里的应用不一致：CFBundleVersion（清单里是 1\.2\.3\.7）/)

  // 带构建号的产物：appcast 的 sparkle:version 被改回发布版本。
  const reverted = await withBuildVersion('1.2.3.7')(t)
  patchText(
    reverted,
    appcastFile,
    '<sparkle:version>1.2.3.7</sparkle:version>',
    '<sparkle:version>1.2.3</sparkle:version>'
  )
  await reject(reverted, /appcast 格式、版本或 URL 不符/)

  // 带构建号的产物：清单里的构建版本被删掉，appcast 还写着 1.2.3.7。
  const erased = await withBuildVersion('1.2.3.7')(t)
  patchJson(erased, manifestFile, (manifest) => {
    delete manifest.buildVersion
    return manifest
  })
  await reject(erased, /appcast 格式、版本或 URL 不符/)

  // 清单里的构建版本不是受控的格式。
  const malformed = await withBuildVersion()(t)
  patchJson(malformed, manifestFile, (manifest) => ({ ...manifest, buildVersion: '1.2.3-rc.7' }))
  await reject(
    malformed,
    /构建清单里的构建版本（CFBundleVersion）不是受支持的格式：.*"1\.2\.3-rc\.7"/
  )
})

test('计划模式发布：appcast 的 sparkle:version 与计划记录的构建版本对不上时拒绝，一次 GitHub 请求都不发', async (t) => {
  const { dir, assets, artifacts } = await releaseProject(t, MAC_ONLY, {
    collect: false,
    buildVersion: '1.2.3.7'
  })
  const planFile = join(dir, 'dist', 'release-plan.json')
  await collectCommand(artifacts, assets, { planFile, api: fakeApi() })
  const plan = JSON.parse(readFileSync(planFile, 'utf8'))

  // 计划里的构建版本被改动：与附件里的 appcast 对不上。
  write(
    planFile,
    JSON.stringify({ ...plan, buildVersions: { ...plan.buildVersions, 'mac-arm64': '1.2.3.8' } })
  )
  const calls = []
  const requests = []
  const api = {
    ...fakeApi(),
    get: (path) => {
      requests.push(path)
      return null
    }
  }
  await assert.rejects(
    publishCommand(assets, undefined, { planFile, publish: fakePublish(calls), api }),
    /发布计划与附件不一致：appcast-arm64\.xml 的 sparkle:version 是 1\.2\.3\.7，计划里记录的构建版本是 1\.2\.3\.8/
  )
  assert.deepEqual(calls, [])
  assert.deepEqual(requests, [])

  // 记录本身无效：不是受控的格式、不是 macOS 的目标，或不是一个对象。
  for (const buildVersions of [
    { 'mac-arm64': '1.2.3-rc.7' },
    { 'win-x64': '1.2.3.7' },
    { mac: '1.2.3.7' },
    [],
    '1.2.3.7'
  ]) {
    write(planFile, JSON.stringify({ ...plan, buildVersions }))
    await assert.rejects(
      publishCommand(assets, undefined, { planFile, publish: fakePublish(calls), api: fakeApi() }),
      /发布计划里的 macOS 构建版本记录无效/
    )
  }
  assert.deepEqual(calls, [])

  // 改回去：照常发布。
  write(planFile, JSON.stringify(plan))
  await publishCommand(assets, undefined, { planFile, publish: fakePublish(calls), api: fakeApi() })
  assert.equal(calls.length, 1)
})

// ---- 过渡方案（T8b）：停发与提高之后的每一次发布都走得通 ----

const sha512 = (bytes) => createHash('sha512').update(bytes).digest('base64')
const itemOf = (text) => text.match(/^ {4}<item>\n[\s\S]*?^ {4}<\/item>$/m)[0]

// 上一版的 appcast（与这次的产物同一把密钥）：enclosure 对应伪 gh 下载写出的 2048 个零。
const previousAppcast = (
  keys,
  arch,
  { version = '1.2.2', minimumSystemVersion = '13.0', carriedItem } = {}
) =>
  renderAppcast({
    baseName: 'demo-app',
    productName: 'Demo App',
    version,
    arch,
    length: 2048,
    signature: signEd25519(keys.privateKey, Buffer.alloc(2048)),
    date: 'Fri, 04 Dec 2026 00:00:00 GMT',
    repository: { owner: 'octo', repo: 'app' },
    minimumSystemVersion,
    carriedItem
  })

// 伪 gh release download：更新 ZIP 写 2048 个零（上一版 appcast 的签名对应它），其余按 contents 写。
const fakeDownload =
  (contents = {}) =>
  (_command, args) => {
    const name = args[args.indexOf('--pattern') + 1]
    writeFileSync(join(args[args.indexOf('--dir') + 1], name), contents[name] ?? Buffer.alloc(2048))
    return { status: 0, stderr: '' }
  }

const silenceWarnings = (t) => {
  const original = console.warn
  console.warn = () => {}
  t.after(() => {
    console.warn = original
  })
}

const DROPPED = { release: { allowDroppedTargets: true } }

test('停发之后的第二次发布：上一版 Release 里的 x64 产物是更早一版带过来的，照样带得动', async (t) => {
  silenceWarnings(t)
  const { dir, assets, artifacts, keys } = await releaseProject(t, TWO_TARGETS, {
    collect: false,
    config: DROPPED
  })
  const planFile = join(dir, 'dist', 'release-plan.json')
  // 上一版 v1.2.2 自己就停发过 mac-x64：它 Release 里的 x64 产物是从 v1.2.1 带过来的。
  await collectCommand(artifacts, assets, {
    planFile,
    api: fakeApi({
      releases: previousRelease([
        'appcast-arm64.xml',
        'demo-app-1.2.2-mac-arm64.zip',
        'appcast-x64.xml',
        'demo-app-1.2.1-mac-x64.zip'
      ]),
      appcasts: {
        'appcast-arm64.xml': previousAppcast(keys, 'arm64'),
        'appcast-x64.xml': previousAppcast(keys, 'x64', { version: '1.2.1' })
      }
    }),
    run: fakeDownload()
  })
  const written = JSON.parse(readFileSync(planFile, 'utf8'))
  assert.deepEqual(written.compatibility.dropped, ['mac-x64'])
  // 带进来的还是 v1.2.1 的那两份，from 记的是它们真正来自哪一版。
  assert.deepEqual(
    written.carried.map((entry) => [entry.name, entry.from]),
    [
      ['appcast-x64.xml', '1.2.1'],
      ['demo-app-1.2.1-mac-x64.zip', '1.2.1']
    ]
  )
  // 带进来的附件记了大小与 SHA-256，发布时据此核对。
  assert.equal(written.carried[1].size, 2048)
  assert.equal(
    written.carried[1].sha256,
    createHash('sha256').update(Buffer.alloc(2048)).digest('hex')
  )
})

test('停发 win-arm64：上一版的安装包带进来，条目并进这次的 latest.yml', async (t) => {
  silenceWarnings(t)
  const { dir, assets, artifacts, keys } = await releaseProject(t, TWO_TARGETS, {
    collect: false,
    config: DROPPED
  })
  const previous = artifactNames('demo-app', '1.2.2')
  const arm64 = previous.win('arm64').exe
  const x64 = previous.win('x64').exe
  const exe = Buffer.alloc(1024, 7)
  const api = fakeApi({
    releases: previousRelease(['appcast-arm64.xml', x64, arm64, 'latest.yml']),
    appcasts: {
      'appcast-arm64.xml': previousAppcast(keys, 'arm64'),
      'latest.yml': yaml.dump(
        {
          version: '1.2.2',
          path: x64,
          files: [
            { url: x64, sha512: sha512(Buffer.alloc(900)), size: 900 },
            { url: arm64, sha512: sha512(exe), size: 1024 }
          ],
          releaseNotes: NOTES
        },
        { lineWidth: -1 }
      )
    }
  })
  const planFile = join(dir, 'dist', 'release-plan.json')
  await collectCommand(artifacts, assets, { planFile, api, run: fakeDownload({ [arm64]: exe }) })
  // x64 依旧是这次的那一条，排在最前；arm64 是上一版的条目。
  const merged = yaml.load(readFileSync(join(assets, 'latest.yml'), 'utf8'))
  assert.equal(merged.version, '1.2.3')
  assert.deepEqual(
    merged.files.map((entry) => entry.url),
    ['demo-app-1.2.3-win-x64-setup.exe', arm64]
  )
  const written = JSON.parse(readFileSync(planFile, 'utf8'))
  assert.deepEqual(
    written.carried.map((entry) => [entry.name, entry.from]),
    [[arm64, '1.2.2']]
  )
  // 发布任务只认计划：带进来的安装包与计划核对一致。
  await checksumsCommand(assets, artifacts, { planFile, api })
})

test('停发 linux-arm64：上一版的 AppImage 与它那份更新清单原样带进来', async (t) => {
  silenceWarnings(t)
  const { dir, assets, artifacts, keys } = await releaseProject(
    t,
    resolveTargets({ targets: ['mac-arm64', 'win-x64', 'linux-x64'] }),
    { collect: false, config: DROPPED }
  )
  const previous = artifactNames('demo-app', '1.2.2')
  const linux = previous.linux('arm64')
  const image = Buffer.alloc(1024, 7)
  const manifest = yaml.dump(
    {
      version: '1.2.2',
      files: [{ url: linux.appImage, sha512: sha512(image) }],
      releaseNotes: '上一版说明'
    },
    { lineWidth: -1 }
  )
  const planFile = join(dir, 'dist', 'release-plan.json')
  await collectCommand(artifacts, assets, {
    planFile,
    api: fakeApi({
      releases: previousRelease([
        'appcast-arm64.xml',
        previous.win('x64').exe,
        previous.linux('x64').appImage,
        linux.appImage,
        linux.latest
      ]),
      appcasts: { 'appcast-arm64.xml': previousAppcast(keys, 'arm64'), [linux.latest]: manifest }
    }),
    run: fakeDownload({ [linux.appImage]: image })
  })
  assert.equal(readFileSync(join(assets, linux.latest), 'utf8'), manifest)
  const written = JSON.parse(readFileSync(planFile, 'utf8'))
  assert.deepEqual(
    written.carried.map((entry) => [entry.name, entry.from]),
    [
      [linux.appImage, '1.2.2'],
      [linux.latest, '1.2.2']
    ]
  )
})

test('整个 Windows 平台停发：上一版的安装包与 latest.yml 原样带进来', async (t) => {
  silenceWarnings(t)
  const { dir, assets, artifacts, keys } = await releaseProject(t, MAC_ONLY, {
    collect: false,
    config: DROPPED
  })
  const previous = artifactNames('demo-app', '1.2.2')
  const exe = previous.win('x64').exe
  const bytes = Buffer.alloc(1024, 7)
  const manifest = yaml.dump(
    { version: '1.2.2', files: [{ url: exe, sha512: sha512(bytes) }], releaseNotes: '上一版说明' },
    { lineWidth: -1 }
  )
  const planFile = join(dir, 'dist', 'release-plan.json')
  await collectCommand(artifacts, assets, {
    planFile,
    api: fakeApi({
      releases: previousRelease([
        'appcast-arm64.xml',
        'appcast-x64.xml',
        'demo-app-1.2.2-mac-x64.zip',
        exe,
        'latest.yml'
      ]),
      appcasts: {
        'appcast-arm64.xml': previousAppcast(keys, 'arm64'),
        'appcast-x64.xml': previousAppcast(keys, 'x64'),
        'latest.yml': manifest
      }
    }),
    run: fakeDownload({ [exe]: bytes })
  })
  assert.equal(readFileSync(join(assets, 'latest.yml'), 'utf8'), manifest)
  const written = JSON.parse(readFileSync(planFile, 'utf8'))
  assert.deepEqual(written.compatibility.dropped, ['win-x64'])
  assert.deepEqual(
    written.carried.map((entry) => entry.name),
    [exe, 'latest.yml']
  )
})

test('先提高过最低系统版本、再停发该架构：带着旧条目的 appcast 原样带进来', async (t) => {
  silenceWarnings(t)
  const { dir, assets, artifacts, keys } = await releaseProject(
    t,
    resolveTargets({ targets: ['mac-arm64'] }),
    { collect: false, config: DROPPED }
  )
  const twoItems = previousAppcast(keys, 'x64', {
    carriedItem: itemOf(
      previousAppcast(keys, 'x64', { version: '1.2.1', minimumSystemVersion: '12.0' })
    )
  })
  const planFile = join(dir, 'dist', 'release-plan.json')
  await collectCommand(artifacts, assets, {
    planFile,
    api: fakeApi({
      releases: previousRelease([
        'appcast-arm64.xml',
        'appcast-x64.xml',
        'demo-app-1.2.2-mac-x64.zip'
      ]),
      appcasts: { 'appcast-arm64.xml': previousAppcast(keys, 'arm64'), 'appcast-x64.xml': twoItems }
    }),
    run: fakeDownload()
  })
  assert.equal(readFileSync(join(assets, 'appcast-x64.xml'), 'utf8'), twoItems)
})

const RAISED = { release: { allowRaisedMinimumSystemVersion: true } }

test('连续两次提高最低系统版本：上一版的全部条目都带进这次的 appcast', async (t) => {
  silenceWarnings(t)
  const { dir, assets, artifacts, keys } = await releaseProject(t, TWO_TARGETS, {
    collect: false,
    config: RAISED
  })
  // 上一版 v1.2.2 自己就提高过一次（12.0），还带着 v1.2.1（11.0）的条目。
  const twoItems = previousAppcast(keys, 'arm64', {
    minimumSystemVersion: '12.0',
    carriedItem: itemOf(
      previousAppcast(keys, 'arm64', { version: '1.2.1', minimumSystemVersion: '11.0' })
    )
  })
  const planFile = join(dir, 'dist', 'release-plan.json')
  await collectCommand(artifacts, assets, {
    planFile,
    api: fakeApi({
      releases: previousRelease(['appcast-arm64.xml', 'demo-app-1.2.2-win-x64-setup.exe']),
      appcasts: { 'appcast-arm64.xml': twoItems }
    })
  })
  const text = readFileSync(join(assets, 'appcast-arm64.xml'), 'utf8')
  const items = text.match(/^ {4}<item>\n[\s\S]*?^ {4}<\/item>$/gm)
  // 新条目在最前（这次的 13.0），后面是上一版的两个条目：macOS 12 与 11 上的客户端各挑到它装得上的那条。
  assert.equal(items.length, 3)
  assert.match(items[0], /<title>1\.2\.3<\/title>/)
  assert.match(items[0], /<sparkle:minimumSystemVersion>13\.0</)
  // 第二个条目起到结尾，与上一版 appcast 从它第一个条目起到结尾逐字相同。
  const fromFirstItem = (appcast) => appcast.slice(appcast.indexOf('    <item>'))
  const rest = fromFirstItem(text)
  assert.equal(rest.slice(rest.indexOf('    <item>', 1)), fromFirstItem(twoItems))
  assert.match(items[1], /<sparkle:minimumSystemVersion>12\.0</)
  assert.match(items[2], /<sparkle:minimumSystemVersion>11\.0</)
})

test('提高最低系统版本：上一版 appcast 不是规范格式时拒绝，不带没核对过的条目', async (t) => {
  silenceWarnings(t)
  const { dir, assets, artifacts, keys } = await releaseProject(t, TWO_TARGETS, {
    collect: false,
    config: RAISED
  })
  const tampered = previousAppcast(keys, 'arm64', { minimumSystemVersion: '12.0' }).replace(
    '<enclosure url=',
    '<enclosure foo="1" url='
  )
  await assert.rejects(
    collectCommand(artifacts, assets, {
      planFile: join(dir, 'dist', 'release-plan.json'),
      api: fakeApi({
        releases: previousRelease(['appcast-arm64.xml']),
        appcasts: { 'appcast-arm64.xml': tampered }
      })
    }),
    /不是 kit 的规范格式/
  )
})

test('不带计划文件发布：目录里带进来的上一版产物被改动时拒绝', async (t) => {
  silenceWarnings(t)
  const { assets, artifacts, keys } = await releaseProject(t, TWO_TARGETS, {
    collect: false,
    config: DROPPED
  })
  const api = fakeApi({
    releases: previousRelease([
      'appcast-arm64.xml',
      'appcast-x64.xml',
      'demo-app-1.2.2-mac-arm64.zip',
      'demo-app-1.2.2-mac-x64.zip'
    ]),
    appcasts: {
      'appcast-arm64.xml': previousAppcast(keys, 'arm64'),
      'appcast-x64.xml': previousAppcast(keys, 'x64')
    }
  })
  await collectCommand(artifacts, assets, { api, run: fakeDownload() })
  // 原样：照常通过。
  await checksumsCommand(assets, artifacts, { api })
  const appcast = join(assets, 'appcast-x64.xml')
  writeFileSync(
    appcast,
    readFileSync(appcast, 'utf8').replace('<title>1.2.2</title>', '<title>9.9.9</title>')
  )
  await assert.rejects(
    checksumsCommand(assets, artifacts, { api }),
    /带进来的上一版产物与上一版 Release 里的那一份不一致：appcast-x64\.xml/
  )
  // 更新 ZIP 多了一个字节：大小与上一版附件对不上，EdDSA 签名也不再覆盖它。
  writeFileSync(appcast, previousAppcast(keys, 'x64'))
  const zip = join(assets, 'demo-app-1.2.2-mac-x64.zip')
  writeFileSync(zip, Buffer.concat([readFileSync(zip), Buffer.from([0])]))
  await assert.rejects(
    checksumsCommand(assets, artifacts, { api }),
    /带进来的上一版产物与上一版 Release 里的那一份不一致：demo-app-1\.2\.2-mac-x64\.zip/
  )
})
