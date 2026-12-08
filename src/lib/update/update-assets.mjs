// 各平台更新附件的校验与汇总：缺架构、错签名、日志不一致、额外文件都算失败。
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { createRequire } from 'node:module'
import {
  appcastExpectation,
  assertManifestMatchesArchive,
  validateAppcast,
  verifyArchiveSignature
} from './appcast.mjs'
import { isBuildVersion } from '../plan/build-version.mjs'
import { defaultTargets } from '../config/config.mjs'
import { isManifest, manifestName, readManifest } from '../plan/manifest.mjs'
import { artifactNames, installerOf, targetArtifacts } from '../plan/plan.mjs'
import { hashFile } from '../sparkle/sparkle-sdk.mjs'

const requireKit = createRequire(import.meta.url)
// js-yaml 到真正读写清单时才加载：version 等门禁命令在 npm ci 之前运行，那时还没有第三方包。
const yaml = () => requireKit('js-yaml')

export const installerPrefix = 'installer-'
// 发布时随附件一起生成的校验和文件。它每次都重新生成，不属于“发布目录里的意外文件”。
export const CHECKSUMS_FILE = 'SHA256SUMS.txt'

// 产物目录与工作流上传的 artifact 同名，平台部分用 mac / win / linux。
const FOLDER_PLATFORM = { darwin: 'mac', win32: 'win', linux: 'linux' }

export function installerFolder(target) {
  return `${installerPrefix}${FOLDER_PLATFORM[target.platform]}-${target.arch}`
}

// Actions 把匹配到的唯一一个 artifact 直接解到下载目录；多目标仍按 artifact 名分目录。
export function installerDirectory(input, target, targetCount) {
  const nested = join(input, installerFolder(target))
  return targetCount === 1 &&
    !existsSync(nested) &&
    existsSync(join(input, manifestName(target.platform, target.arch)))
    ? input
    : nested
}

// electron-updater 取 files 里文件名含当前架构的第一个，找不到则取 files[0]，所以 x64 排最前。
const x64First = (a, b) => Number(/x64|x86_64/.test(b)) - Number(/x64|x86_64/.test(a))

/**
 * electron-updater 读取的更新清单，按声明目标给出每份清单里应当出现的文件。
 * Windows 的各架构共用一份 latest.yml；Linux 的各架构各有一份。
 * 停发的 Windows 架构带进来的条目（carried.entries）也在共用清单里，排在这次声明的架构后面。
 */
function channelFiles(names, targets, carried) {
  const files = []
  const windows = targets.filter((target) => target.platform === 'win32')
  if (windows.length) {
    const file = names.win('x64').latest
    files.push({
      file,
      // 顺序与汇总时合并出来的一致（见 prepareUpdateAssets）。
      files: [
        ...windows.map((target) => installerOf(targetArtifacts(names, target))),
        ...(carried?.entries?.[file]?.entries ?? []).map((entry) => entry.url)
      ].sort(x64First)
    })
  }
  for (const target of targets) {
    if (target.platform !== 'linux') continue
    const artifacts = targetArtifacts(names, target)
    files.push({ file: artifacts.latest, files: [installerOf(artifacts)] })
  }
  return files
}

/**
 * 校验 electron-updater 的更新清单（Windows 的 latest.yml、Linux 的 latest-linux*.yml）：
 * 版本、文件列表、大小与 SHA-512、更新日志。files 是清单里应当出现的文件名，顺序即声明顺序。
 */
export async function validateChannelYml(directory, { file, files, version, notes }) {
  const data = yaml().load(readFileSync(join(directory, file), 'utf8'))
  const urls = Array.isArray(data?.files) ? data.files.map((entry) => entry?.url) : []
  if (
    data?.version !== version ||
    urls.length !== files.length ||
    urls.some((url, index) => url !== files[index])
  ) {
    throw new Error(`更新清单的版本或文件错误：${file}`)
  }
  for (const entry of data.files) {
    if (
      typeof entry.url !== 'string' ||
      basename(entry.url) !== entry.url ||
      /[?#%\\]/.test(entry.url)
    ) {
      throw new Error(`更新清单 URL 非法：${entry.url}`)
    }
    const path = join(directory, entry.url)
    const stat = lstatSync(path)
    // 安装包可能有几百 MB：流式计算，不整个读进内存。
    const hash = await hashFile(path, 'sha512', 'base64')
    // 旧版 electron-builder 写的清单不带 size；有它时必须与文件一致。
    if (
      !stat.isFile() ||
      stat.size === 0 ||
      (entry.size !== undefined && stat.size !== entry.size) ||
      hash !== entry.sha512
    ) {
      throw new Error(`更新附件大小或 SHA-512 不符：${entry.url}`)
    }
  }
  if (
    data.path &&
    !data.files.some((entry) => entry.url === data.path && entry.sha512 === data.sha512)
  ) {
    throw new Error(`${file} 的兼容字段与 files 不一致`)
  }
  if (data.releaseNotes !== notes) throw new Error(`${file} 的更新日志与发布说明不一致`)
  return data
}

/**
 * 带进来的上一版产物必须在目录里，且是带进来的那一份。
 * 汇总时它们刚从上一版 Release 取来、核对过，只看它在不在；直接面对已汇总目录时
 * （erk checksums / publish 不带计划文件）逐份对上一版 Release 核对：expect 是它在上一版里的样子。
 */
async function assertCarriedFile(directory, entry) {
  const path = join(directory, entry.name)
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat?.isFile() || stat.size === 0) {
    throw new Error(`带进来的上一版产物缺失或为空：${entry.name}`)
  }
  const { expect } = entry
  if (!expect) return
  const mismatch = () =>
    new Error(`带进来的上一版产物与上一版 Release 里的那一份不一致：${entry.name}`)
  if (expect.text !== undefined) {
    if (readFileSync(path, 'utf8') !== expect.text) throw mismatch()
    return
  }
  const { size, sha256, sha512, ed25519 } = expect
  if (
    (size !== undefined && stat.size !== size) ||
    (sha256 !== undefined && (await hashFile(path)) !== sha256) ||
    (sha512 !== undefined && (await hashFile(path, 'sha512', 'base64')) !== sha512) ||
    (ed25519 !== undefined &&
      !verifyArchiveSignature(path, ed25519, process.env.SPARKLE_PUBLIC_ED_KEY))
  ) {
    throw mismatch()
  }
}

/**
 * 校验汇总目录恰好是一份完整的发布附件：声明的每个目标都在，没声明的目标不出现。
 * appcasts 按架构给出构建时实际写入的最低系统版本与发布时间（builtAt），缺省取发布计划；
 * 带构建号时再给出构建版本 buildVersion（应用的 CFBundleVersion）。
 * 发布说明是每次发布的附件，与声明了哪些平台无关。
 * carried 是放行停发 / 提高之后带进来的上一版产物（见 carryover.mjs）：它们算这次发布的一部分。
 */
export async function validateUpdateAssets(
  directory,
  { plan, notes, appcasts = {}, targets = defaultTargets(), carried = null }
) {
  const names = artifactNames(plan.baseName, plan.version)
  const channels = channelFiles(names, targets, carried)
  for (const channel of channels) {
    await validateChannelYml(directory, { ...channel, version: plan.version, notes })
  }
  const stored = readFileSync(join(directory, names.notes), 'utf8')
  if (stored !== notes) throw new Error('release-notes 附件与发布说明不一致')
  const macArchs = targets.flatMap((target) => (target.platform === 'darwin' ? [target.arch] : []))
  for (const arch of macArchs) {
    // 清单里记了构建版本（带构建号）时，appcast 的 sparkle:version 必须是它；
    // 提高了最低系统版本的架构，appcast 里还带着上一版兼容的条目。
    validateAppcast(directory, {
      ...appcastExpectation(plan, arch, appcasts[arch] ?? {}),
      ...(carried?.items?.[arch] && { carriedItem: carried.items[arch] })
    })
  }
  const required = [
    ...macArchs.flatMap((arch) => [
      names.mac(arch).dmg,
      names.mac(arch).zip,
      names.mac(arch).appcast
    ]),
    ...targets.flatMap((target) => {
      const installer = installerOf(targetArtifacts(names, target))
      return installer ? [installer] : []
    }),
    ...channels.map((channel) => channel.file),
    names.notes
  ]
  const optional = targets.flatMap((target) => {
    const artifacts = targetArtifacts(names, target)
    return artifacts.blockmap ? [artifacts.blockmap] : []
  })
  for (const file of required) {
    const stat = lstatSync(join(directory, file))
    if (!stat.isFile() || stat.size === 0) throw new Error(`附件为空：${file}`)
  }
  const all = readdirSync(directory)
  const carriedFiles = carried?.carried ?? []
  const carriedNames = carriedFiles.map((entry) => entry.name)
  // SHA256SUMS.txt 每次发布都重新生成，上一次运行留下的那份不算意外文件。
  const extra = all.filter(
    (file) =>
      !required.includes(file) &&
      !optional.includes(file) &&
      file !== CHECKSUMS_FILE &&
      !carriedNames.includes(file)
  )
  if (extra.length) throw new Error(`发布目录包含意外文件：${extra.join('、')}`)
  for (const entry of carriedFiles) await assertCarriedFile(directory, entry)
  return [...required, ...optional.filter((file) => all.includes(file)), ...carriedNames]
}

/**
 * 汇总各目标的产物：先在临时目录里逐份校验、复制，全部通过后再整体替换输出目录。
 * 所以中途失败不会在输出目录里留下半成品，重复运行的结果与第一次相同。
 */
export async function prepareUpdateAssets(
  input,
  output,
  plan,
  notes,
  targets = defaultTargets(),
  carried = null
) {
  const names = artifactNames(plan.baseName, plan.version)
  const folders = targets.map(installerFolder)
  // 没声明的目标即使构建过也不发布，更不能悄悄混进这次发布。
  for (const entry of readdirSync(input)) {
    if (entry.startsWith(installerPrefix) && !folders.includes(entry)) {
      throw new Error(
        `产物目录含发布目标之外的构建：${entry}（需要发布就在 release-kit.config.json 的 targets 里声明它）`
      )
    }
  }
  mkdirSync(dirname(output), { recursive: true })
  const staging = mkdtempSync(join(dirname(output), `.${basename(output)}.tmp-`))
  try {
    // 带进来的上一版产物先放进暂存目录：与这次的产物一起接受校验，一起进发布计划。
    for (const entry of carried?.carried ?? []) {
      copyFileSync(join(carried.carriedDir, entry.name), join(staging, entry.name))
    }
    const manifests = {}
    const channels = []
    for (const target of targets) {
      const folder = installerFolder(target)
      const directory = installerDirectory(input, target, targets.length)
      const manifest = readManifest(directory, target.platform, target.arch)
      if (
        manifest.baseName !== plan.baseName ||
        manifest.version !== plan.version ||
        manifest.repository?.owner !== plan.repository.owner ||
        manifest.repository?.repo !== plan.repository.repo
      ) {
        throw new Error(`构建清单与当前仓库配置不一致：${folder}`)
      }
      // appcast 的发布时间取自清单，汇总时逐字核对。清单里没有它就无从核对：按缺少产物处理，不静默放行。
      if (
        target.platform === 'darwin' &&
        (typeof manifest.builtAt !== 'string' || !manifest.builtAt)
      ) {
        throw new Error(
          `构建清单缺少 builtAt（appcast 的发布时间）：${folder}。请用当前版本的 electron-release-kit 重新构建`
        )
      }
      // 带构建号时清单记着应用实际的 CFBundleVersion：它必须是受控的格式，Sparkle 才能按它比较新旧。
      if (
        target.platform === 'darwin' &&
        manifest.buildVersion !== undefined &&
        !isBuildVersion(manifest.buildVersion)
      ) {
        throw new Error(
          `构建清单里的构建版本（CFBundleVersion）不是受支持的格式：${folder} 的 ${JSON.stringify(manifest.buildVersion)}。请用当前版本的 electron-release-kit 重新构建`
        )
      }
      manifests[`${target.platform}-${target.arch}`] = manifest
      const artifacts = targetArtifacts(names, target)
      const installer = installerOf(artifacts)
      // 发布说明由 afterPack 钩子在所有平台写出：它不只是 macOS 的附件。
      const allowed = installer
        ? [installer, artifacts.latest, artifacts.blockmap, names.notes]
        : [artifacts.zip, artifacts.dmg, artifacts.appcast, names.notes]
      for (const asset of allowed.filter((file) => !file.endsWith('.blockmap'))) {
        // 缺失与不是普通文件都算缺少：给出的是附件名，而不是底层 ENOENT 的路径。
        if (!lstatSync(join(directory, asset), { throwIfNoEntry: false })?.isFile()) {
          throw new Error(`缺少普通附件：${folder}/${asset}`)
        }
      }
      if (readFileSync(join(directory, names.notes), 'utf8') !== notes) {
        throw new Error(`各平台更新日志不一致：${folder}/${names.notes}`)
      }
      if (installer) {
        // 每个 Windows / Linux 构建各写一份只含自己安装包的更新清单。
        channels.push({
          target,
          file: artifacts.latest,
          data: await validateChannelYml(directory, {
            file: artifacts.latest,
            files: [installer],
            version: plan.version,
            notes
          })
        })
      } else {
        // 这次发布是谁以当前的发布计划为准：清单与 appcast 一起被改动、指向别的包名或仓库时，这里能发现。
        validateAppcast(directory, appcastExpectation(plan, target.arch, manifest))
        // 清单是没有签名的 JSON，刚才却是校验 appcast 的依据。再把它用到的每一项与已验签的更新 ZIP
        // 里的 Info.plist 比对：清单与 appcast 一起被改动时，这里能发现。
        assertManifestMatchesArchive(join(directory, names.mac(target.arch).zip), manifest)
      }
      for (const asset of readdirSync(directory)) {
        // 构建清单随产物一起上传，供发布命令读取；它不进入发布附件。
        if (isManifest(asset)) {
          if (asset !== manifestName(target.platform, target.arch)) {
            throw new Error(`意外 artifact：${folder}/${asset}`)
          }
          if (!lstatSync(join(directory, asset)).isFile()) {
            throw new Error(`附件不是普通文件：${asset}`)
          }
          continue
        }
        if (!allowed.includes(asset)) throw new Error(`意外 artifact：${folder}/${asset}`)
        const source = join(directory, asset)
        if (!lstatSync(source).isFile()) throw new Error(`附件不是普通文件：${asset}`)
        // Windows 的各架构清单等所有目标处理完后合并成一份。
        if (target.platform === 'win32' && asset === artifacts.latest) continue
        // 发布说明由每个构建各带一份，内容一致时只保留一份。
        if (existsSync(join(staging, asset))) {
          if (
            asset === names.notes &&
            readFileSync(source).equals(readFileSync(join(staging, asset)))
          ) {
            continue
          }
          throw new Error(`重复 artifact：${asset}`)
        }
        copyFileSync(source, join(staging, asset))
      }
    }
    // Windows 的各架构共用一份 latest.yml：分开构建时每个架构只写自己那一条，这里合并。
    // 停发的 Windows 架构带进来的条目（carried.entries）也并进来；校验时按同样的顺序核对。
    // 没有谁再用这份清单时（整个平台停发），上一版的清单由 carryover 原样带进来，不在这一步处理。
    const windows = channels.filter((channel) => channel.target.platform === 'win32')
    if (windows.length) {
      const { file, data } = windows[0]
      const carriedEntries = carried?.entries?.[file]?.entries ?? []
      const merged = [...windows.flatMap((channel) => channel.data.files), ...carriedEntries]
      merged.sort((a, b) => x64First(a.url, b.url))
      writeFileSync(join(staging, file), yaml().dump({ ...data, files: merged }, { lineWidth: -1 }))
    }
    // 提高最低系统版本的 macOS 架构：appcast 追加上一版兼容的条目，供旧系统上的客户端挑到。
    for (const [arch, item] of Object.entries(carried?.items ?? {})) {
      const path = join(staging, `appcast-${arch}.xml`)
      const text = readFileSync(path, 'utf8')
      writeFileSync(path, text.replace('\n  </channel>', `\n${item}\n  </channel>`))
    }
    const appcasts = {}
    for (const { platform, arch } of targets) {
      if (platform === 'darwin') appcasts[arch] = manifests[`darwin-${arch}`]
    }
    const assets = await validateUpdateAssets(staging, { plan, notes, appcasts, targets, carried })
    // 校验全部通过，才用新目录替换输出目录。
    rmSync(output, { recursive: true, force: true })
    renameSync(staging, output)
    return { assets, manifests, carried }
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
}
