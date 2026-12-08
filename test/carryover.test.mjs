// 停发架构与提高最低系统版本的过渡（T8b）：带进来、没带进来、摘要不一致、计划记录。
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { carryoverForValidation, prepareCarryover } from '../src/lib/release/carryover.mjs'
import { parseReleasePlan, writeReleasePlan } from '../src/lib/release/release-plan.mjs'
import { parseAppcast, renderAppcast, validateAppcast } from '../src/lib/update/appcast.mjs'
import { makeKeys, signEd25519, tempDir, write } from './helpers.mjs'

const repository = { owner: 'octo', repo: 'app' }
const NAME = 'demo-app'
const DATE = 'Fri, 04 Dec 2026 00:00:00 GMT'
const keys = makeKeys()
const LINUX = { id: 'linux-x64', platform: 'linux', arch: 'x64' }

// 造一个上一版（单条目规范 appcast + ZIP + exe + 更新清单）。
function previousFixture(version) {
  const zip = randomBytes(2048)
  const exe = randomBytes(1024)
  const names = {
    zip: `${NAME}-${version}-mac-arm64.zip`,
    exe: `${NAME}-${version}-win-x64-setup.exe`,
    appcast: 'appcast-arm64.xml',
    latest: 'latest.yml'
  }
  const signature = signEd25519(keys.privateKey, zip)
  const appcast = renderAppcast({
    baseName: NAME,
    productName: 'Demo App',
    version,
    arch: 'arm64',
    length: zip.length,
    signature,
    date: DATE,
    repository,
    minimumSystemVersion: '13.0'
  })
  const latest = [
    'version: ' + version,
    'path: ' + names.exe,
    'releaseNotes: 上一版说明',
    'files:',
    '  - url: ' + names.exe,
    '    sha512: ' + createHash('sha512').update(exe).digest('base64'),
    '    size: ' + exe.length,
    '    path: ' + names.exe
  ].join('\n')
  return { version, zip, exe, signature, names, appcast, latest }
}

const PREVIOUS = '1.0.0'
const plan = {
  baseName: NAME,
  productName: 'Demo App',
  version: '2.0.0',
  repository
}
const textAssetIds = { 'appcast-arm64.xml': 101, 'latest.yml': 102 }
const release = (names) => ({
  tag_name: `v${PREVIOUS}`,
  assets: names.map((name, index) => ({
    id: textAssetIds[name] ?? index + 1000,
    name,
    size: name.endsWith('.zip') ? 2048 : name.endsWith('.yml') ? 100 : 1234
  }))
})
const compatibility = {
  previous: PREVIOUS,
  dropped: ['mac-arm64'],
  raised: [],
  previousRelease: release(['appcast-arm64.xml', `${NAME}-1.0.0-mac-arm64.zip`])
}

function fakeApi(texts) {
  return {
    asset(path) {
      const match = /^repos\/octo\/app\/releases\/assets\/(\d+)$/.exec(path)
      if (!match) return null
      const name = Object.keys(texts).find(
        (assetName) => textAssetIds[assetName] === Number(match[1])
      )
      return texts[name] ?? null
    }
  }
}

// 伪 gh release download：按文件名写出夹具里的二进制（zip 或 exe），别的写 2048 个零。
function fakeRun() {
  return (command, args) => {
    const pattern = args[args.indexOf('--pattern') + 1]
    const dir = args[args.indexOf('--dir') + 1]
    writeFileSync(
      join(dir, pattern),
      pattern.endsWith('.zip')
        ? fixture.zip
        : pattern.endsWith('.exe')
          ? fixture.exe
          : Buffer.alloc(2048)
    )
    return { status: 0, stderr: '' }
  }
}

const fixture = previousFixture(PREVIOUS)
const itemOf = (text) => text.match(/^ {4}<item>\n[\s\S]*?^ {4}<\/item>$/m)[0]

test('带进来：mac 架构停发放行后，上一版 appcast 与更新 ZIP 原样进暂存目录，公钥验签通过', async () => {
  process.env.SPARKLE_PUBLIC_ED_KEY = keys.publicKey
  const staging = tempDir('erk-carry-')
  const result = await prepareCarryover({
    api: fakeApi({ 'appcast-arm64.xml': fixture.appcast }),
    repository,
    compatibility,
    targets: [LINUX],
    plan,
    staging,
    run: fakeRun()
  })
  // 每份带进来的附件记下它来自哪一版；大小与 SHA-256 由发布计划从发布目录里算。
  assert.deepEqual(result.carried, [
    { name: 'appcast-arm64.xml', from: PREVIOUS },
    { name: fixture.names.zip, from: PREVIOUS }
  ])
  assert.equal(readFileSync(join(staging, 'appcast-arm64.xml'), 'utf8'), fixture.appcast)
  assert.equal(readFileSync(join(staging, fixture.names.zip)).equals(fixture.zip), true)
})

test('摘要不一致：带进来的更新 ZIP 与上一版附件大小不符时拒绝', async () => {
  const broken = {
    ...compatibility,
    previousRelease: {
      tag_name: `v${PREVIOUS}`,
      assets: [
        { id: textAssetIds['appcast-arm64.xml'], name: 'appcast-arm64.xml', size: 1234 },
        { name: `${NAME}-1.0.0-mac-arm64.zip`, size: 999999 }
      ]
    }
  }
  await assert.rejects(
    prepareCarryover({
      api: fakeApi({ 'appcast-arm64.xml': fixture.appcast }),
      repository,
      compatibility: broken,
      targets: [LINUX],
      plan,
      staging: tempDir('erk-carry2-'),
      run: fakeRun()
    }),
    /大小不符/
  )
})

test('摘要不一致：带进来的安装包与上一版清单里的 SHA-512 不符时拒绝', async () => {
  const staging = tempDir('erk-carry3-')
  const tampered = previousFixture(PREVIOUS)
  tampered.exe = randomBytes(900)
  await assert.rejects(
    prepareCarryover({
      api: fakeApi({ 'latest.yml': fixture.latest }),
      repository,
      compatibility: {
        previous: PREVIOUS,
        dropped: ['win-x64'],
        raised: [],
        previousRelease: release([fixture.names.exe, 'latest.yml'])
      },
      targets: [LINUX],
      plan,
      staging,
      run: () => {
        writeFileSync(join(staging, fixture.names.exe), tampered.exe)
        return { status: 0, stderr: '' }
      }
    }),
    /SHA-512 不符/
  )
})

test('校验路径用的最小信息不下载二进制：名单、条目，以及每份附件在上一版 Release 里的样子', async () => {
  const carried = await carryoverForValidation({
    api: fakeApi({ 'appcast-arm64.xml': fixture.appcast }),
    repository,
    compatibility,
    plan,
    targets: [LINUX]
  })
  assert.deepEqual(carried.items, {})
  assert.deepEqual(
    carried.carried.map((entry) => entry.name),
    ['appcast-arm64.xml', fixture.names.zip]
  )
  // 文本附件带原文；更新 ZIP 带 enclosure 的大小与 EdDSA 签名（还有 GitHub 给的附件大小）。
  assert.deepEqual(carried.carried[0], {
    name: 'appcast-arm64.xml',
    from: PREVIOUS,
    expect: { text: fixture.appcast }
  })
  assert.deepEqual(carried.carried[1], {
    name: fixture.names.zip,
    from: PREVIOUS,
    expect: { size: 2048, ed25519: fixture.signature }
  })
})

test('提高最低系统版本：上一版的全部条目原样带进 appcast', async () => {
  const older = previousFixture('0.9.0')
  const twoItems = renderAppcast({
    baseName: NAME,
    productName: 'Demo App',
    version: PREVIOUS,
    arch: 'arm64',
    length: fixture.zip.length,
    signature: fixture.signature,
    date: DATE,
    repository,
    minimumSystemVersion: '12.0',
    carriedItem: itemOf(older.appcast)
  })
  const raised = {
    previous: PREVIOUS,
    dropped: [],
    raised: [{ target: 'mac-arm64', from: '12.0', to: '13.0' }],
    previousRelease: release(['appcast-arm64.xml'])
  }
  const texts = { 'appcast-arm64.xml': twoItems }
  const result = await prepareCarryover({
    api: fakeApi(texts),
    repository,
    compatibility: raised,
    targets: [{ id: 'mac-arm64', platform: 'darwin', arch: 'arm64' }],
    plan,
    staging: tempDir('erk-carry-raised-')
  })
  const first = twoItems.match(/^ {4}<item>[\s\S]*?^ {4}<\/item>$/m)[0]
  assert.equal(result.items.arm64, `${first}\n${itemOf(older.appcast)}`)
  // 只有一条时不带换行。
  const single = await carryoverForValidation({
    api: fakeApi({ 'appcast-arm64.xml': fixture.appcast }),
    repository,
    compatibility: raised,
    plan,
    targets: [{ id: 'mac-arm64', platform: 'darwin', arch: 'arm64' }]
  })
  assert.equal(single.items.arm64, itemOf(fixture.appcast))
})

test('parseAppcast：规范格式的单条目与多条目都读得出来；改过的、夹带的、顺序颠倒的都拒绝', () => {
  const single = parseAppcast(fixture.appcast, 'arm64')
  assert.equal(single.items.length, 1)
  assert.equal(single.expectation.version, PREVIOUS)
  assert.equal(single.expectation.minimumSystemVersion, '13.0')
  assert.equal(single.expectation.carriedItem, undefined)
  const older = itemOf(previousFixture('0.9.0').appcast)
  const twoItems = renderAppcast({
    baseName: NAME,
    productName: 'Demo App',
    version: PREVIOUS,
    arch: 'arm64',
    length: fixture.zip.length,
    signature: fixture.signature,
    date: DATE,
    repository,
    minimumSystemVersion: '12.0',
    carriedItem: older
  })
  const parsed = parseAppcast(twoItems, 'arm64')
  assert.equal(parsed.items.length, 2)
  assert.deepEqual(parsed.items, [itemOf(fixture.appcast).replace('13.0', '12.0'), older])
  assert.equal(parsed.expectation.carriedItem, older)
  for (const [label, text] of [
    ['改了版本号', twoItems.replace(`<title>${PREVIOUS}</title>`, '<title>9.9.9</title>')],
    ['条目里夹带属性', twoItems.replace('<enclosure url=', '<enclosure foo="1" url=')],
    [
      '地址不在同一个仓库',
      twoItems.replace(
        'github.com/octo/app/releases/download',
        'github.com/evil/app/releases/download'
      )
    ],
    ['没有条目', '<rss></rss>'],
    // 旧条目排在前面：兼容性检查把第一条当作上一版。
    [
      '顺序颠倒',
      renderAppcast({
        baseName: NAME,
        productName: 'Demo App',
        version: '0.9.0',
        arch: 'arm64',
        length: fixture.zip.length,
        signature: fixture.signature,
        date: DATE,
        repository,
        minimumSystemVersion: '12.0',
        carriedItem: itemOf(fixture.appcast)
      })
    ]
  ]) {
    assert.throws(() => parseAppcast(text, 'arm64'), /不是 kit 的规范格式/, label)
  }
})

test('提高最低系统版本：上一版 appcast 不是规范格式时拒绝，不带没核对过的条目', async () => {
  process.env.SPARKLE_PUBLIC_ED_KEY = keys.publicKey
  const raised = {
    previous: PREVIOUS,
    dropped: [],
    raised: [{ target: 'mac-arm64', from: '12.0', to: '13.0' }],
    previousRelease: release(['appcast-arm64.xml'])
  }
  const api = fakeApi({
    'appcast-arm64.xml': fixture.appcast.replace('<enclosure url=', '<enclosure foo="1" url=')
  })
  const targets = [{ id: 'mac-arm64', platform: 'darwin', arch: 'arm64' }]
  await assert.rejects(
    prepareCarryover({
      api,
      repository,
      compatibility: raised,
      targets,
      plan,
      staging: tempDir('erk-carry-bad-')
    }),
    /不是 kit 的规范格式/
  )
  await assert.rejects(
    carryoverForValidation({ api, repository, compatibility: raised, targets, plan }),
    /不是 kit 的规范格式/
  )
})

test('停发 win-arm64：条目并进这次的 latest.yml；整个 Windows 停发时清单原样带进来', async () => {
  const x64 = { id: 'win-x64', platform: 'win32', arch: 'x64' }
  const arm64 = { id: 'win-arm64', platform: 'win32', arch: 'arm64' }
  const names = { x64: fixture.names.exe, arm64: `${NAME}-${PREVIOUS}-win-arm64-setup.exe` }
  const exe = randomBytes(1024)
  const entry = (url, bytes) => ({
    url,
    sha512: createHash('sha512').update(bytes).digest('base64'),
    size: bytes.length
  })
  const latest = [
    'version: ' + PREVIOUS,
    'files:',
    `  - url: ${names.x64}`,
    `    sha512: ${entry(names.x64, fixture.exe).sha512}`,
    `    size: 1024`,
    `  - url: ${names.arm64}`,
    `    sha512: ${entry(names.arm64, exe).sha512}`,
    `    size: 1024`
  ].join('\n')
  const previousRelease = release([names.x64, names.arm64, 'latest.yml'])
  const run = (command, args) => {
    const name = args[args.indexOf('--pattern') + 1]
    writeFileSync(
      join(args[args.indexOf('--dir') + 1], name),
      name === names.arm64 ? exe : fixture.exe
    )
    return { status: 0, stderr: '' }
  }
  // 这次还发 x64：arm64 的安装包带进来，条目并进这次合并出来的 latest.yml。
  const merged = await prepareCarryover({
    api: fakeApi({ 'latest.yml': latest }),
    repository,
    compatibility: { previous: PREVIOUS, dropped: ['win-arm64'], raised: [], previousRelease },
    targets: [x64],
    plan,
    staging: tempDir('erk-carry-win-'),
    run
  })
  assert.deepEqual(merged.carried, [{ name: names.arm64, from: PREVIOUS }])
  assert.deepEqual(merged.entries['latest.yml'].entries, [entry(names.arm64, exe)])
  // 这次 Windows 一个都不发：安装包与整份清单原样带进来，清单只能引用这次同样带进来的安装包。
  const whole = await prepareCarryover({
    api: fakeApi({ 'latest.yml': latest }),
    repository,
    compatibility: {
      previous: PREVIOUS,
      dropped: ['win-x64', 'win-arm64'],
      raised: [],
      previousRelease
    },
    targets: [LINUX],
    plan,
    staging: tempDir('erk-carry-win-all-'),
    run
  })
  assert.deepEqual(whole.entries, {})
  assert.deepEqual(whole.carried, [
    { name: names.x64, from: PREVIOUS },
    { name: names.arm64, from: PREVIOUS },
    { name: 'latest.yml', from: PREVIOUS }
  ])
  // 只停发 x64、却还要带着 arm64 的条目：清单引用了这次没带进来的安装包，拒绝。
  await assert.rejects(
    prepareCarryover({
      api: fakeApi({ 'latest.yml': latest }),
      repository,
      compatibility: { previous: PREVIOUS, dropped: ['win-x64'], raised: [], previousRelease },
      targets: [LINUX],
      plan,
      staging: tempDir('erk-carry-win-bad-'),
      run
    }),
    /引用了这次没有带进来的安装包/
  )
})

test('带进来的条目进 appcast 后仍通过 validateAppcast（逐字重建 + 验签）', async () => {
  process.env.SPARKLE_PUBLIC_ED_KEY = keys.publicKey
  const dir = tempDir('erk-carry4-')
  // 这次发布（2.0.0）的 appcast + ZIP。
  const zip = randomBytes(1024)
  write(join(dir, 'demo-app-2.0.0-mac-arm64.zip'), zip)
  write(
    join(dir, 'appcast-arm64.xml'),
    renderAppcast({
      baseName: NAME,
      productName: 'Demo App',
      version: '2.0.0',
      arch: 'arm64',
      length: zip.length,
      signature: signEd25519(keys.privateKey, zip),
      date: DATE,
      repository,
      minimumSystemVersion: '14.0'
    })
  )
  // 汇总时插入上一版条目（update-assets 的做法）。
  const item = itemOf(fixture.appcast)
  const path = join(dir, 'appcast-arm64.xml')
  writeFileSync(
    path,
    readFileSync(path, 'utf8').replace('\n  </channel>', `\n${item}\n  </channel>`)
  )
  validateAppcast(dir, {
    baseName: NAME,
    productName: 'Demo App',
    version: '2.0.0',
    arch: 'arm64',
    repository,
    minimumSystemVersion: '14.0',
    date: DATE,
    carriedItem: item
  })
  // 条目被改动时拒绝。
  writeFileSync(path, readFileSync(path, 'utf8').replace(PREVIOUS, '9.9.9'))
  assert.throws(
    () =>
      validateAppcast(dir, {
        baseName: NAME,
        productName: 'Demo App',
        version: '2.0.0',
        arch: 'arm64',
        repository,
        minimumSystemVersion: '14.0',
        date: DATE,
        carriedItem: item
      }),
    /appcast 格式、版本或 URL 不符/
  )
})

test('发布计划记录带进来的旧产物：大小与 SHA-256 取自发布目录；格式不对时拒绝', async () => {
  const directory = tempDir('erk-carry5-')
  write(join(directory, 'demo-app-2.0.0-mac-arm64.zip'), Buffer.alloc(8))
  write(join(directory, 'demo-app-1.0.0-mac-arm64.zip'), fixture.zip)
  const record = {
    kitVersion: '1.4.0',
    repository,
    version: '2.0.0',
    baseName: NAME,
    productName: 'Demo App',
    commit: 'a'.repeat(40),
    body: 'body',
    targets: ['mac-arm64'],
    files: ['demo-app-2.0.0-mac-arm64.zip']
  }
  const file = join(directory, 'plan.json')
  const planFile = await writeReleasePlan(file, {
    ...record,
    carried: [{ name: 'demo-app-1.0.0-mac-arm64.zip', from: PREVIOUS }],
    directory
  })
  assert.equal(planFile.carried.length, 1)
  assert.deepEqual(planFile.carried[0], {
    name: 'demo-app-1.0.0-mac-arm64.zip',
    from: PREVIOUS,
    size: fixture.zip.length,
    sha256: createHash('sha256').update(fixture.zip).digest('hex')
  })
  assert.equal(parseReleasePlan(readFileSync(file, 'utf8')).carried[0].from, PREVIOUS)
  await assert.rejects(
    writeReleasePlan(join(directory, 'bad.json'), {
      ...record,
      carried: [{ name: '../escape', from: PREVIOUS }],
      directory
    }),
    /过渡记录无效/
  )
})
