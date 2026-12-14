// Shared release driver. A public run may expose step names but never receives
// build output, package names, source paths, metadata or signing files as logs.
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync, appendFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const system = [
  'PATH', 'HOME', 'USER', 'SHELL', 'LANG', 'LC_ALL', 'TMPDIR', 'CI', 'RUNNER_TEMP', 'DEVELOPER_DIR',
  'JAVA_HOME', 'ANDROID_HOME', 'ANDROID_SDK_ROOT', 'BUNDLE_GEMFILE', 'BUNDLE_PATH', 'GEM_PATH', 'GEM_HOME',
  'FASTLANE_SKIP_UPDATE_CHECK', 'FASTLANE_OPT_OUT', 'CAPACITOR_DISABLE_STATS',
]
const signing = {
  ios: ['APPLE_TEAM_ID', 'MATCH_GIT_URL', 'MATCH_GIT_BRANCH', 'MATCH_PASSWORD', 'MATCH_GIT_BASIC_AUTHORIZATION'],
  android: ['ANDROID_KEYSTORE_BASE64', 'ANDROID_KEY_ALIAS', 'ANDROID_STORE_PASSWORD', 'ANDROID_KEY_PASSWORD'],
}
const apiKey = ['ASC_KEY_ID', 'ASC_ISSUER_ID', 'ASC_KEY_BASE64']
const profileKey = ['IOS_PROFILE_KEY_ID', 'IOS_PROFILE_ISSUER_ID', 'IOS_PROFILE_KEY_BASE64']
const distribution = ['APPLE_TEAM_ID', 'MOBILE_IOS_SIGNING', 'IOS_DISTRIBUTION_P12_BASE64',
  'IOS_DISTRIBUTION_ID', 'IOS_DISTRIBUTION_PASSWORD', ...profileKey]

export function scoped(env, names = []) {
  return Object.fromEntries([...system, ...names].filter(key => env[key]).map(key => [key, env[key]]))
}

function driver(env, tools, frozen) {
  const { plan, exec = execFileSync } = tools
  const dir = env.RUNNER_TEMP
  const cfg = JSON.parse(readFileSync(join(dir, 'studio-release.json')))
  const mode = plan(frozen ? { ...cfg, delivery: frozen.delivery } : cfg, env)
  if (mode.issue) return { error: mode }
  const { delivery, autoPublish, initial } = mode
  const { bundle, platform } = cfg
  const result = { delivery }
  const android = platform === 'android'
  const need = (...keys) => keys.some(k => !env[k])
  const action = issue => ({ ...result, issue })
  if (autoPublish && (delivery !== 'review' || env.MOBILE_AUTO_PUBLISH !== 'true'))
    return { error: action('configure_delivery') }
  function run(args, extra = {}) {
    // All untrusted content travels as data, never in the shell or a command name.
    exec('bundle', ['exec', ...args], { stdio: 'ignore', env: { ...scoped(env), ...extra } })
  }
  function lane(name, allow) {
    const secrets = scoped(env, allow)
    // The signing lane uses its own profile key. Never forward the submission
    // credentials to the build job or the distribution P12 to the submitter.
    if (allow === distribution) {
      for (const [i, key] of profileKey.entries()) {
        secrets[apiKey[i]] = secrets[key]
        delete secrets[key]
      }
    }
    run(['fastlane', platform, name], {
      ...secrets, BUNDLE: bundle, MOBILE_DELIVERY: delivery, MOBILE_AUTO_PUBLISH: String(autoPublish),
    })
  }
  return { dir, cfg, mode, result, android, need, action, run, lane }
}

async function archive(cfg, env, tools, outcome) {
  // A separate private draft is an optional convenience for operators. The
  // encrypted, short-lived Actions handoff remains available independently.
  if (env.MOBILE_ARCHIVE_REPOSITORY || env.MOBILE_ARCHIVE_TOKEN) {
    try {
      if (!env.MOBILE_ARCHIVE_REPOSITORY || !env.MOBILE_ARCHIVE_TOKEN) throw Error()
      await tools.privateArchive(cfg, env)
    } catch { return { ...outcome, status: undefined, issue: 'private_archive' } }
  }
  return outcome
}

export async function build(env, tools) {
  const { release } = tools
  const { error, dir, cfg, mode, result, android, need, action, run, lane } = driver(env, tools)
  if (error) return error
  const { delivery, autoPublish, initial } = mode
  const { platform } = cfg
  const p12 = !android && env.MOBILE_IOS_SIGNING === 'p12'
  const credentials = p12 ? distribution : signing[platform]
  if ((!android && env.MOBILE_IOS_SIGNING && !['match', 'p12'].includes(env.MOBILE_IOS_SIGNING)) ||
      need(...credentials.filter(k => k !== 'MATCH_GIT_BRANCH'))) return action('configure_signing')
  if (!android && initial && cfg.applePrepared) {
    if (cfg.appleId) result.appleId = cfg.appleId
    if (delivery !== 'artifact' && !cfg.appleId) return action('prepare_listing')
  } else if (p12 && initial) {
    // A P12 environment must never fall back to an Apple ID login on CI.
    return action('configure_signing')
  }
  const firstPlayPending = android && initial && env.MOBILE_FIRST_PLAY_ENABLED !== 'true'
  if (android && delivery === 'review' && !firstPlayPending &&
      env.PLAY_MANAGED_PUBLISHING !== (autoPublish ? 'false' : 'true'))
    return action('configure_delivery')

  const client = {}
  if (android) {
    try { client.STUDIO_GOOGLE_SERVICES = await release('firebase', env) }
    catch { return action('configure_push') }
  }
  console.log('Preparing isolated phone and watch targets.')
  run(['node', 'scripts/prepare-studio-app.mjs', join(dir, 'studio-release.json'), join(dir, 'studio')], client)
  if (!android && initial && !cfg.applePrepared && delivery !== 'artifact' && env.MOBILE_APPLE_BOOTSTRAP === 'true') {
    await release('verify', env)
    const session = ['PRODUCE_USERNAME', 'FASTLANE_SESSION', 'FASTLANE_PASSWORD', 'FASTLANE_ITC_TEAM_ID']
    if (need(...session)) return action('apple_session')
    if (need('MATCH_BOOTSTRAP_AUTHORIZATION')) return action('configure_signing')
    console.log('Preparing store identifiers and distribution profiles.')
    try {
      lane('provision', [...signing.ios, ...session, 'MATCH_BOOTSTRAP_AUTHORIZATION', 'MOBILE_APPLE_BOOTSTRAP', 'APPLE_SHARED_METADATA'])
      const apple = JSON.parse(readFileSync(join(dir, 'studio-provision.json')))
      result.appleId = apple.appleId
      if (apple.issue) return action(apple.issue)
    } catch { return action('apple_session') }
  }
  console.log('Building and signing native packages.')
  lane('package_app', credentials)
  await release('verify', env)

  const submit = delivery !== 'artifact' && !firstPlayPending
  const outcome = submit ? { ...result, status: 'packaged', autoPublish } :
    delivery === 'artifact' ? { ...result, status: 'built' } : action('first_upload')
  await tools.seal(env, outcome)
  appendFileSync(env.GITHUB_OUTPUT, 'sealed=true\n')
  return submit ? outcome : archive(cfg, env, tools, outcome)
}

export async function submit(env, tools) {
  const frozen = JSON.parse(readFileSync(join(env.RUNNER_TEMP, 'studio-package.json')))
  const { error, dir, cfg, mode, result, android, need, action, lane } = driver(env, tools, frozen)
  // Recheck the environment's current permission ceiling. Never promote a
  // restored artifact when someone changes the default channel between jobs.
  if (error || frozen.status !== 'packaged' || !['review', 'internal'].includes(mode.delivery)
      || mode.autoPublish !== frozen.autoPublish || cfg.delivery && cfg.delivery !== mode.delivery)
    throw Error('Delivery authorization changed.')
  const { delivery, autoPublish, initial } = mode
  if (!android && need(...apiKey) || android && (initial ? need('PLAY_FIRST_UPLOAD_URL', 'PLAY_FIRST_UPLOAD_TOKEN') :
      need('PLAY_SERVICE_ACCOUNT_JSON'))) throw Error('Missing store credentials.')
  if (android && delivery === 'review' && env.PLAY_MANAGED_PUBLISHING !== (autoPublish ? 'false' : 'true'))
    throw Error('Check Play publishing settings.')
  if (frozen.appleId) result.appleId = frozen.appleId
  await tools.release('verify', env)
  console.log('Delivering to the approved channel.')
  if (android && initial) {
    let response
    try { response = await tools.firstPlay(cfg, mode, env) } catch { return archive(cfg, env, tools, action('first_upload')) }
    if (response.issue === 'first_upload') return archive(cfg, env, tools, action('first_upload'))
    return { ...result, ...response }
  }
  // Credentials for one product must not follow another app sharing its team.
  const demo = !android && delivery === 'review' && env.APPLE_DEMO_BUNDLE === cfg.bundle
    ? ['APPLE_DEMO_BUNDLE', 'APPLE_DEMO_USER', 'APPLE_DEMO_PASSWORD', 'APPLE_REVIEW_NOTES'] : []
  lane('submit_app', android ? ['PLAY_SERVICE_ACCOUNT_JSON', 'PLAY_MANAGED_PUBLISHING'] :
    [...apiKey, 'APPLE_SHARED_METADATA', ...demo])
  if (android) {
    const play = JSON.parse(readFileSync(join(dir, 'studio-play.json')))
    if (play.issue === 'prepare_listing') return action(play.issue)
    if (play.status !== (delivery === 'internal' ? 'testing' : 'submitted')) throw Error('Missing upload receipt.')
  } else {
    const apple = JSON.parse(readFileSync(join(dir, 'studio-apple.json')))
    result.appleId = apple.appleId
    if (apple.issue) return { ...action(apple.issue), firstUploaded: apple.firstUploaded }
  }
  return { ...result, status: delivery === 'internal' ? 'testing' : 'submitted', firstUploaded: true }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const load = name => import(pathToFileURL(resolve('scripts/mobile', name + '.mjs')))
    const phase = process.argv[2]
    if (phase !== 'package' && phase !== 'submit') throw Error('Missing phase.')
    const execute = phase === 'package' ? build : submit
    const result = await execute(process.env, { ...await load('release'), ...await load('delivery'), ...await load('transfer') })
    writeFileSync(join(process.env.RUNNER_TEMP, 'studio-result.json'), JSON.stringify(result), { mode: 0o600, flag: 'wx' })
    if (result.status === 'packaged') appendFileSync(process.env.GITHUB_OUTPUT, 'submit=true\n')
    if (result.issue) console.log('Pending configuration. See the superadmin dashboard.')
  } catch {
    console.error('Release failed. Inspect the private configuration and store before retrying.')
    process.exitCode = 1
  }
}
