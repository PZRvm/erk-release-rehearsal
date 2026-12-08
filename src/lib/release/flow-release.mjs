// erk version / collect / checksums / publish：发布阶段使用的命令。
// version 是版本门禁，只用 Node 内置模块，可在 npm ci 之前运行。
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { TARGETS, loadKitConfig, resolveTargets } from '../config/config.mjs'
import { checkCompatibility } from './compatibility.mjs'
import { carryoverForValidation, prepareCarryover } from './carryover.mjs'
import {
  collectAssets,
  createApi,
  git,
  publishRelease,
  renderReleaseBody
} from './github-release.mjs'
import { manifestPath } from '../plan/manifest.mjs'
import { loadPlan } from '../plan/plan.mjs'
import { readPlanReleaseNotes } from '../update/release-notes.mjs'
import { readReleasePlan, verifyPlannedAssets, writeReleasePlan } from './release-plan.mjs'
import { kitVersion } from '../sparkle/sparkle-sdk.mjs'
import { assertPublicRepository } from '../update/update-source.mjs'
import {
  installerDirectory,
  prepareUpdateAssets,
  validateUpdateAssets
} from '../update/update-assets.mjs'
import { checkVersion } from './version-gate.mjs'

const PLATFORM_LABELS = {
  'darwin-arm64': 'macOS Apple Silicon（arm64）',
  'darwin-x64': 'macOS Intel（x64）',
  'win32-x64': 'Windows x64',
  'win32-arm64': 'Windows ARM64（arm64）',
  'linux-x64': 'Linux x64（AppImage）',
  'linux-arm64': 'Linux arm64（AppImage）'
}

/**
 * 版本门禁：输出 version、base_name、publish、kit_major 与各目标的开关，供后续任务使用。
 * 补发时再输出 ref（标签所在的提交），工作流据此决定检出哪个提交。
 */
export async function versionCommand({ dryRun = false, api, repository } = {}) {
  const { config } = await loadKitConfig(process.cwd())
  const result = checkVersion({ config, dryRun, api, repository })
  if (process.env.GITHUB_OUTPUT) {
    const kitMajor = kitVersion.split('.')[0]
    appendFileSync(
      process.env.GITHUB_OUTPUT,
      `version=${result.version}\nbase_name=${result.baseName}\npublish=${result.publish}\nkit_major=${kitMajor}\nreason=${result.reason}\n`
    )
    // 只在补发时写出 ref：没有这一行时，工作流沿用默认的检出规则。
    if (result.ref) appendFileSync(process.env.GITHUB_OUTPUT, `ref=${result.ref}\n`)
    // 工作流据此跳过未声明目标的构建任务。
    for (const { id } of TARGETS) {
      appendFileSync(
        process.env.GITHUB_OUTPUT,
        `build_${id.replaceAll('-', '_')}=${result.targets.includes(id)}\n`
      )
    }
  }
  console.log(result.reason)
  if (process.env.GITHUB_STEP_SUMMARY)
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${result.reason}\n`)
  return result
}

async function loadReleaseContext() {
  const context = await loadPlan()
  return {
    ...context,
    body: readPlanReleaseNotes(context).body,
    targets: resolveTargets(context.kitConfig)
  }
}

// appcast 的最低系统版本与发布时间以各构建写下的清单为准；带构建号时还有构建版本（应用的 CFBundleVersion）。
function appcastsFrom(artifactsDir, targets) {
  const appcasts = {}
  for (const target of targets) {
    if (target.platform !== 'darwin') continue
    const folder = installerDirectory(artifactsDir, target, targets.length)
    const file = manifestPath(folder, target.platform, target.arch)
    if (!existsSync(file)) continue
    const manifest = JSON.parse(readFileSync(file, 'utf8'))
    appcasts[target.arch] = {
      minimumSystemVersion: manifest.minimumSystemVersion,
      builtAt: manifest.builtAt,
      buildVersion: manifest.buildVersion,
      // signedFeed 打开时，appcast 校验要求签名块存在；这一项也从构建清单来。
      ...(manifest.sparkle?.signedFeed === true && { sparkle: { signedFeed: true } })
    }
  }
  return appcasts
}

/** Release 正文：发布说明加页脚，安装包清单取自声明的目标。 */
function releaseBodyOf(context, commit) {
  const { plan, targets, kitConfig } = context
  return renderReleaseBody({
    notes: context.body,
    productName: plan.productName,
    version: plan.version,
    repository: plan.repository,
    commit,
    platforms: targets.map((target) => PLATFORM_LABELS[`${target.platform}-${target.arch}`]),
    footer: kitConfig.release.bodyFooter
  })
}

const appcastsFor = (artifactsDir, context) =>
  artifactsDir ? appcastsFrom(resolve(artifactsDir), context.targets) : {}

// 与上一个公开版本比较：停发某个架构、提高 macOS 的最低系统版本，都会让老客户端收不到更新，默认拒绝。
function checkClientCompatibility(context, appcasts, api) {
  const { plan, targets, kitConfig } = context
  const result = checkCompatibility({
    repository: plan.repository,
    version: plan.version,
    targets,
    appcasts,
    release: kitConfig.release,
    api
  })
  for (const id of result.dropped) {
    console.warn(
      `[erk] 已放行：这次发布不再包含上一版（v${result.previous}）发布过的目标 ${id}，它的老用户收不到更新`
    )
  }
  for (const item of result.raised) {
    console.warn(
      `[erk] 已放行：${item.target} 的最低系统版本从 ${item.from} 提高到 ${item.to}，旧系统上的用户收不到更新`
    )
  }
  return result
}

/** 把“发布什么、发到哪里”写成发布计划：带写权限的发布任务只认它，不检出项目、不运行项目代码。 */
async function writePlan(
  planFile,
  context,
  appcasts,
  { directory, files, compatibility, carried }
) {
  // previousRelease 是整个 Release 对象：附件清单已经是它的内容，计划里只记结论。
  const recorded = compatibility && {
    previous: compatibility.previous,
    dropped: compatibility.dropped,
    raised: compatibility.raised
  }
  const { plan } = context
  const commit = git(['rev-parse', 'HEAD'])
  // 带构建号的 macOS 目标：记下各架构的构建版本（应用的 CFBundleVersion）。不带构建号时没有这一项，
  // 发布计划与以前逐字节相同。
  const buildVersions = Object.fromEntries(
    context.targets.flatMap(({ id, platform, arch }) =>
      platform === 'darwin' && typeof appcasts[arch]?.buildVersion === 'string'
        ? [[id, appcasts[arch].buildVersion]]
        : []
    )
  )
  return writeReleasePlan(resolve(planFile), {
    directory,
    files,
    repository: { owner: plan.repository.owner, repo: plan.repository.repo },
    version: plan.version,
    baseName: plan.baseName,
    productName: plan.productName,
    commit,
    body: releaseBodyOf(context, commit),
    targets: context.targets.map((target) => target.id),
    compatibility: recorded,
    carried: carried?.carried,
    ...(Object.keys(buildVersions).length && { buildVersions })
  })
}

/**
 * 汇总各构建目标的产物：逐份验签后放进同一个目录，再做一次完整性校验，最后与上一个公开版本比较。
 * planFile 给出时再写一份发布计划，供带写权限的发布任务使用。
 */
export async function collectCommand(input, output, { planFile, api = createApi(), run } = {}) {
  const context = await loadReleaseContext()
  const { plan, body, targets } = context
  // 私有仓库发不出自动更新：在写任何输出之前明确拒绝（与兼容性检查一样，只用读权限的令牌）。
  assertPublicRepository(api, plan.repository)
  // 先与上一个公开版本比较：不通过时不产生任何输出，也不留下半成品。
  const appcasts = appcastsFor(input, context)
  const compatibility = checkClientCompatibility(context, appcasts, api)
  // signedFeed 与“提高最低系统版本”的组合不支持：插入上一版条目需要重签更新源，汇总步骤没有私钥。
  if (compatibility.raised.length && context.kitConfig.sparkle.signedFeed) {
    throw new Error(
      'sparkle.signedFeed 与 allowRaisedMinimumSystemVersion 不能同时使用：给 appcast 插入上一版条目需要重签更新源，而汇总步骤拿不到私钥'
    )
  }
  const outputDir = resolve(output)
  mkdirSync(dirname(outputDir), { recursive: true })
  const carriedDir = mkdtempSync(join(dirname(outputDir), '.erk-carryover-'))
  let carried
  let assets
  try {
    carried = await prepareCarryover({
      api,
      repository: plan.repository,
      compatibility,
      targets,
      plan,
      staging: carriedDir,
      run
    })
    assets = (await prepareUpdateAssets(resolve(input), outputDir, plan, body, targets, carried))
      .assets
    if (planFile) {
      await writePlan(planFile, context, appcasts, {
        directory: outputDir,
        files: assets,
        compatibility,
        carried
      })
    }
  } finally {
    rmSync(carriedDir, { recursive: true, force: true })
  }
  console.log(`[erk] 已汇总并校验 ${assets.length} 个附件：${output}`)
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(
      process.env.GITHUB_STEP_SUMMARY,
      `### 更新附件校验通过\n\n${assets.map((file) => `- \`${file}\``).join('\n')}\n`
    )
  }
}

/**
 * 发布前的全部准备（不带计划文件的发布路径）：校验附件、兼容性检查、定位提交、生成 Release 正文。
 * 演练与正式发布共用这一段，发布路径上的错误才会在演练里提前暴露。
 */
async function preparePublish(directory, artifactsDir, api) {
  const context = await loadReleaseContext()
  const appcasts = appcastsFor(artifactsDir, context)
  const compatibility = checkClientCompatibility(context, appcasts, api)
  // 校验放行的停发/提高：目录里带着过渡产物与上一版条目（erk collect 放进去的）。
  const carried = await carryoverForValidation({
    api,
    repository: context.plan.repository,
    compatibility,
    plan: context.plan,
    targets: context.targets
  })
  const files = await validateUpdateAssets(directory, {
    plan: context.plan,
    notes: context.body,
    targets: context.targets,
    appcasts,
    carried
  })
  const commit = git(['rev-parse', 'HEAD'])
  return {
    ...context,
    appcasts,
    files,
    compatibility,
    carried,
    commit,
    releaseBody: releaseBodyOf(context, commit)
  }
}

/**
 * 只生成 SHA256SUMS.txt，不创建标签和 Release；用于发布流程演练。
 * planFile 给出时，顺带演练发布任务要做的事：回读发布计划并核对附件与计划一致。
 */
export async function checksumsCommand(
  directory,
  artifactsDir,
  { planFile, api = createApi() } = {}
) {
  const context = await preparePublish(resolve(directory), artifactsDir, api)
  const assets = await collectAssets(resolve(directory), context.files)
  let planned = null
  if (planFile) {
    // 演练发布任务要做的事：计划通常由 erk collect 写好，这里回读并核对附件；没有时在这里补写。
    if (existsSync(resolve(planFile))) {
      await verifyPlannedAssets(resolve(directory), readReleasePlan(resolve(planFile)))
      console.log(`[erk] 发布计划与附件核对一致：${planFile}`)
    } else {
      planned = await writePlan(planFile, context, context.appcasts, {
        directory: resolve(directory),
        files: context.files,
        compatibility: context.compatibility,
        carried: context.carried
      })
      console.log(`[erk] 已写出发布计划：${planFile}`)
    }
  }
  console.log(`[erk] 已生成 SHA256SUMS.txt，共 ${assets.length} 个附件（演练模式，未发布）`)
  return planned
}

/** 原子发布：建标签、建草稿、上传并逐个对账，全部一致后才公开。publish 与 api 只在测试里替换。 */
export async function publishCommand(
  directory,
  artifactsDir,
  { publish = publishRelease, api = createApi(), planFile } = {}
) {
  if (planFile) {
    // 计划模式：不读项目配置、不依赖项目安装的依赖，只认计划文件与核对过的附件。
    const plan = readReleasePlan(resolve(planFile))
    const major = kitVersion.split('.')[0]
    if (plan.kitVersion.split('.')[0] !== major) {
      throw new Error(
        `发布计划由 electron-release-kit ${plan.kitVersion} 生成，执行发布的是 ${kitVersion}：两者的大版本必须相同`
      )
    }
    await verifyPlannedAssets(resolve(directory), plan)
    return publish({
      directory: resolve(directory),
      files: plan.files.map((entry) => entry.name),
      repository: plan.repository,
      commit: plan.commit,
      version: plan.version,
      productName: plan.productName,
      body: plan.body,
      api
    })
  }
  const { plan, files, commit, releaseBody } = await preparePublish(
    resolve(directory),
    artifactsDir,
    api
  )
  return publish({
    directory: resolve(directory),
    files,
    repository: plan.repository,
    commit,
    version: plan.version,
    productName: plan.productName,
    body: releaseBody,
    api
  })
}
