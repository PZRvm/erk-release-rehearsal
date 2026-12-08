// 停发架构与提高最低系统版本的过渡方案：release.allowDroppedTargets /
// release.allowRaisedMinimumSystemVersion 放行之后，给老客户端留一条路（erk collect 在汇总时准备）。
//
//   停发架构：上一版该架构的更新源（macOS 的 appcast + 更新 ZIP）或安装包与清单条目（Windows /
//   Linux 的安装包 + 清单条目），按摘要核对后原样带进这次 Release——那个架构的客户端照旧读到
//   自己的更新源，看到最后一个兼容版本，不会再拿到 404；Windows 的 ARM 设备也不会被回退装成 x64。
//   停发之后的每一次发布都继续带着：上一版 Release 里带进来的旧产物，文件名里还是它当时那个版本号。
//
//   提高最低系统版本：appcast 里保留上一版的全部条目。Sparkle 先按条目的最低系统版本过滤
//   （SUAppcastDriver.m 的 filterSupportedAppcast），再在剩下的条目里挑最高的——旧系统上的客户端
//   拿到的就是它装得上的那一条，不会被推一个装不上的新版本。连续提高也成立：每一条都留给它兼容的那批系统。
//
// 带进来的东西都要核对：macOS 的 appcast 必须是 kit 的规范格式、更新 ZIP 用公钥验 EdDSA 签名；
// Windows / Linux 的安装包对上一版更新清单里的 SHA-512。私钥不参与（kit 的公钥各版本通用）。
// 每份带进来的文件都记进发布计划。
import { mkdirSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { parseAppcast, validateAppcast, validateAppcastText } from '../update/appcast.mjs'
import { artifactNames, targetArtifacts } from '../plan/plan.mjs'
import { STABLE_VERSION, hashFile } from '../sparkle/sparkle-sdk.mjs'
import { TARGETS } from '../config/config.mjs'

const yaml = () => createRequire(import.meta.url)('js-yaml')

const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * 某个停发目标在上一版 Release 里留下的那一份二进制产物：macOS 是更新 ZIP，Windows / Linux 是安装包。
 * 按文件名的约定找，版本号取自文件名——停发之后的第二次、第三次发布里，它是更早的一版带进来、又被带了一次的旧产物。
 */
function carriedBinaryOf(assets, baseName, target) {
  const suffix = {
    darwin: `mac-${target.arch}.zip`,
    win32: `win-${target.arch}-setup.exe`,
    linux: `linux-${target.arch === 'x64' ? 'x86_64' : target.arch}.AppImage`
  }[target.platform]
  const pattern = new RegExp(
    `^${escapeRegExp(baseName)}-(\\d+\\.\\d+\\.\\d+)-${escapeRegExp(suffix)}$`
  )
  const found = assets.flatMap((asset) => {
    const version = pattern.exec(asset.name)?.[1]
    return version && STABLE_VERSION.test(version) ? [{ asset, version }] : []
  })
  if (found.length !== 1) {
    throw new Error(
      `上一版 Release 里找不到唯一的 ${baseName}-<版本>-${suffix}（找到 ${found.length} 份），无法带进这次发布`
    )
  }
  return found[0]
}

/** 上一版某个文本附件（appcast、更新清单）的内容。 */
function previousText(api, repository, assets, name) {
  const id = assets.find((asset) => asset.name === name)?.id
  if (!Number.isSafeInteger(id) || id <= 0)
    throw new Error(`上一版 Release 缺少有效的附件 ID：${name}`)
  const text = api.asset(`repos/${repository.owner}/${repository.repo}/releases/assets/${id}`)
  if (typeof text !== 'string' || !text) throw new Error(`上一版附件下载失败：${name}`)
  return text
}

/** 下载上一版的二进制附件（gh release download）。run 可以在测试里替换。 */
function downloadBinary({ repository, tag, name, outDir, run = spawnSync }) {
  const result = run(
    'gh',
    [
      'release',
      'download',
      `v${tag}`,
      '--repo',
      `${repository.owner}/${repository.repo}`,
      '--pattern',
      name,
      '--dir',
      outDir
    ],
    { encoding: 'utf8' }
  )
  if (result.status !== 0) {
    throw new Error(`上一版附件下载失败：${name}（${result.stderr || result.error}）`)
  }
  return join(outDir, name)
}

/** 上一版更新清单里某个安装包的条目；给出磁盘上的文件时再核对 SHA-512。取不到或对不上都拒绝。 */
async function carriedEntryOf(ymlText, name, installerPath) {
  const data = yaml().load(ymlText)
  const entry = (data?.files || []).find((item) => item?.url === name)
  if (!entry) throw new Error(`上一版更新清单里没有这个架构的条目：${name}`)
  if (installerPath && entry.sha512 !== (await hashFile(installerPath, 'sha512', 'base64'))) {
    throw new Error(`带进来的安装包与上一版清单里的 SHA-512 不符：${name}`)
  }
  return entry
}

// electron-updater 的更新清单：Windows 的各架构共用 latest.yml，Linux 的各架构各有一份。
const sharesChannel = (target, other) =>
  target.platform === other.platform && (target.platform !== 'linux' || target.arch === other.arch)

/**
 * 原样带进来的一份更新清单（这次没有谁再用它：整个平台停发，或某个 Linux 架构停发）。
 * 它只能引用这次同样带进来的安装包，并给出它的版本号（发布计划记为 from）。
 */
function assertCarriedChannel(text, file, installers) {
  const data = yaml().load(text)
  const urls = (data?.files || []).map((item) => item?.url)
  if (
    typeof data?.version !== 'string' ||
    !STABLE_VERSION.test(data.version) ||
    !urls.length ||
    urls.some((url) => !installers.has(url))
  ) {
    throw new Error(
      `上一版的 ${file} 缺少版本号，或引用了这次没有带进来的安装包，无法原样带进这次发布`
    )
  }
  return data.version
}

/**
 * 放行后的过渡：把上一版的东西带进这次发布。
 * compatibility 是 checkCompatibility 的结果（previous/previousRelease/dropped/raised），targets 是这次声明的目标。
 * 返回 null 表示没有要带的东西；否则返回 { carried, items, entries, carriedDir }：
 *   carried    已复制进输出目录的上一版附件，每项记下它来自哪一版（from）：{ name, from }
 *   items      提高最低系统版本的架构：appcast 要追加的上一版条目（原文），键是架构
 *   entries    停发的 Windows 架构：并进这次 latest.yml 的上一版条目，键是清单文件名
 */
export async function prepareCarryover({
  api,
  repository,
  compatibility,
  targets,
  plan,
  staging,
  run
}) {
  const { previous, dropped = [], raised = [] } = compatibility
  if (!previous || (!dropped.length && !raised.length)) return null
  const previousRelease = compatibility.previousRelease
  if (!previousRelease) throw new Error('上一版 Release 的附件不可见，无法准备过渡产物')
  const assets = previousRelease.assets || []
  const textOf = (name) => previousText(api, repository, assets, name)
  mkdirSync(staging, { recursive: true })
  const result = { carried: [], items: {}, entries: {}, carriedDir: staging }

  // 停发的 macOS 架构：带进上一版的 appcast 与更新 ZIP，并用公钥验 EdDSA 签名与逐字规范格式。
  // appcast 可能带着更早的条目（之前提高过最低系统版本）：每一条都核对过是 kit 渲染的原文才带。
  for (const id of dropped.filter((target) => target.startsWith('mac-'))) {
    const arch = id.slice(4)
    const { asset: zipAsset, version } = carriedBinaryOf(assets, plan.baseName, {
      platform: 'darwin',
      arch
    })
    const appcastName = `appcast-${arch}.xml`
    const text = textOf(appcastName)
    const { expectation } = parseAppcast(text, arch)
    if (expectation.version !== version) {
      throw new Error(
        `上一版的 ${appcastName}（v${expectation.version}）与更新 ZIP（${zipAsset.name}）不是同一个版本，无法带进这次发布`
      )
    }
    writeFileSync(join(staging, appcastName), text)
    downloadBinary({ repository, tag: previous, name: zipAsset.name, outDir: staging, run })
    const zipPath = join(staging, zipAsset.name)
    if (zipAsset.size !== undefined && statSync(zipPath).size !== zipAsset.size) {
      throw new Error(`带进来的更新 ZIP 与上一版附件大小不符：${zipAsset.name}`)
    }
    validateAppcast(staging, expectation, { key: process.env.SPARKLE_PUBLIC_ED_KEY })
    result.carried.push(
      { name: appcastName, from: version },
      { name: zipAsset.name, from: version }
    )
  }

  // 停发的 Windows / Linux 架构：带进上一版的安装包，条目取自上一版的更新清单并核对 SHA-512。
  const installers = new Set()
  const channels = new Map()
  for (const id of dropped.filter((target) => !target.startsWith('mac-'))) {
    const target = TARGETS.find((item) => item.id === id)
    const { asset, version } = carriedBinaryOf(assets, plan.baseName, target)
    const file = targetArtifacts(artifactNames(plan.baseName, version), target).latest
    if (!channels.has(file)) {
      channels.set(file, { target, text: textOf(file), entries: [] })
    }
    const channel = channels.get(file)
    downloadBinary({ repository, tag: previous, name: asset.name, outDir: staging, run })
    channel.entries.push(await carriedEntryOf(channel.text, asset.name, join(staging, asset.name)))
    installers.add(asset.name)
    result.carried.push({ name: asset.name, from: version })
  }
  for (const [file, { target, text, entries }] of channels) {
    if (targets.some((current) => sharesChannel(current, target))) {
      // 这次还有别的架构在用这份清单：停发架构的条目并进去（见 update-assets 的合并）。
      result.entries[file] = { file, entries }
      continue
    }
    // 这次没有谁再用它：整份原样带进来，老客户端照旧读到自己的清单。
    writeFileSync(join(staging, file), text)
    result.carried.push({ name: file, from: assertCarriedChannel(text, file, installers) })
  }

  // 提高最低系统版本的 macOS 架构：appcast 追加上一版的全部条目（原文），供旧系统上的客户端挑到。
  // 手头只有文本、没有上一版的更新包：核对它是 kit 的规范格式（每一条的字段重渲染后逐字相同），
  // 签过名的再验更新源自己的 EdDSA 签名。
  for (const { target } of raised) {
    const arch = target.slice(4)
    const appcastName = `appcast-${arch}.xml`
    const text = textOf(appcastName)
    const { items, expectation } = parseAppcast(text, arch)
    validateAppcastText(text, expectation, { key: process.env.SPARKLE_PUBLIC_ED_KEY })
    result.items[arch] = items.join('\n')
  }
  return result
}

/** 附件在 GitHub 上的样子：大小一定有，sha256 digest 要看 GitHub 给没给。 */
const remoteDigestOf = (asset) => ({
  size: asset.size,
  ...(/^sha256:([0-9a-f]{64})$/.exec(asset.digest || '') && {
    sha256: asset.digest.slice('sha256:'.length)
  })
})

/**
 * 校验路径用的过渡信息（erk checksums / publish 直接面对已汇总目录时）：带进来的附件名单，
 * 以及每份附件在上一版 Release 里的样子（expect，validateUpdateAssets 据此核对目录里的那一份）、
 * 并进 Windows 清单的条目、appcast 要追加的上一版条目。不下载二进制附件。
 * expect 有三种：{ text } 是文本附件的原文；{ size, sha256?, sha512? } 是安装包；
 * { size, ed25519 } 是更新 ZIP（enclosure 的大小与 EdDSA 签名）。
 */
export async function carryoverForValidation({
  api,
  repository,
  compatibility,
  plan,
  targets = []
}) {
  const { previous, dropped = [], raised = [] } = compatibility
  if (!previous || (!dropped.length && !raised.length)) return null
  const assets = compatibility.previousRelease?.assets || []
  const textOf = (name) => previousText(api, repository, assets, name)
  const carried = { carried: [], items: {}, entries: {} }

  for (const id of dropped.filter((target) => target.startsWith('mac-'))) {
    const arch = id.slice(4)
    const { asset, version } = carriedBinaryOf(assets, plan.baseName, { platform: 'darwin', arch })
    const appcastName = `appcast-${arch}.xml`
    const text = textOf(appcastName)
    const { expectation } = parseAppcast(text, arch)
    if (expectation.version !== version) {
      throw new Error(
        `上一版的 ${appcastName}（v${expectation.version}）与更新 ZIP（${asset.name}）不是同一个版本，无法带进这次发布`
      )
    }
    carried.carried.push(
      { name: appcastName, from: version, expect: { text } },
      {
        name: asset.name,
        from: version,
        expect: { ...remoteDigestOf(asset), ed25519: expectation.signature }
      }
    )
  }

  const channels = new Map()
  const installers = new Set()
  for (const id of dropped.filter((target) => !target.startsWith('mac-'))) {
    const target = TARGETS.find((item) => item.id === id)
    const { asset, version } = carriedBinaryOf(assets, plan.baseName, target)
    const file = targetArtifacts(artifactNames(plan.baseName, version), target).latest
    const text = textOf(file)
    const entry = await carriedEntryOf(text, asset.name)
    if (!channels.has(file)) channels.set(file, { target, text })
    installers.add(asset.name)
    carried.carried.push({
      name: asset.name,
      from: version,
      expect: { size: entry.size ?? asset.size, sha512: entry.sha512 }
    })
    if (targets.some((current) => sharesChannel(current, target))) {
      const merged = (carried.entries[file] ??= { file, entries: [] })
      merged.entries.push(entry)
    }
  }
  for (const [file, { target, text }] of channels) {
    if (targets.some((current) => sharesChannel(current, target))) continue
    carried.carried.push({
      name: file,
      from: assertCarriedChannel(text, file, installers),
      expect: { text }
    })
  }

  for (const { target } of raised) {
    const arch = target.slice(4)
    const text = textOf(`appcast-${arch}.xml`)
    const { items, expectation } = parseAppcast(text, arch)
    validateAppcastText(text, expectation, { key: process.env.SPARKLE_PUBLIC_ED_KEY })
    carried.items[arch] = items.join('\n')
  }
  return carried
}
