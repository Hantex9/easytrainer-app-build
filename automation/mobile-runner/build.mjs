// Shared release driver. A public run may expose step names but never receives
// build output, package names, source paths, metadata or signing files as logs.
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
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

export function scoped(env, names = []) {
  return Object.fromEntries([...system, ...names].filter(key => env[key]).map(key => [key, env[key]]))
}

export async function build(env, tools) {
  const { release, plan, firstPlay, privateArchive, exec = execFileSync } = tools
  const dir = env.RUNNER_TEMP
  const cfg = JSON.parse(readFileSync(join(dir, 'studio-release.json')))
  const mode = plan(cfg, env)
  if (mode.issue) return mode
  const { delivery, autoPublish, initial } = mode
  const { bundle, platform } = cfg
  const result = { delivery }
  const android = platform === 'android'
  const need = (...keys) => keys.some(k => !env[k])
  const action = issue => ({ ...result, issue })
  if (autoPublish && (delivery !== 'review' || env.MOBILE_AUTO_PUBLISH !== 'true'))
    return action('configure_delivery')
  function run(args, extra = {}) {
    // All untrusted content travels as data, never in the shell or a command name.
    exec('bundle', ['exec', ...args], { stdio: 'ignore', env: { ...scoped(env), ...extra } })
  }
  function lane(name, allow) {
    run(['fastlane', platform, name], {
      ...scoped(env, allow), BUNDLE: bundle, MOBILE_DELIVERY: delivery, MOBILE_AUTO_PUBLISH: String(autoPublish),
    })
  }
  if (need(...signing[platform].filter(k => k !== 'MATCH_GIT_BRANCH'))) return action('configure_signing')
  if (delivery !== 'artifact' && !android && need(...apiKey)) return action('configure_delivery')
  if (delivery !== 'artifact' && android && !initial && need('PLAY_SERVICE_ACCOUNT_JSON')) return action('configure_delivery')
  const firstPlayPending = android && initial && need('PLAY_FIRST_UPLOAD_URL', 'PLAY_FIRST_UPLOAD_TOKEN')
  if (android && delivery === 'review' && !firstPlayPending &&
      env.PLAY_MANAGED_PUBLISHING !== (autoPublish ? 'false' : 'true'))
    return action('configure_delivery')
  const requiresArchive = delivery === 'artifact'
  const publicRunner = env.MOBILE_PUBLIC_RUNNER === 'true'
  if (publicRunner && (requiresArchive || firstPlayPending) && need('MOBILE_ARCHIVE_REPOSITORY', 'MOBILE_ARCHIVE_TOKEN'))
    return action('private_archive')

  const client = {}
  if (android) {
    try { client.STUDIO_GOOGLE_SERVICES = await release('firebase', env) }
    catch { return action('configure_push') }
  }
  console.log('Preparing isolated phone and watch targets.')
  run(['node', 'scripts/prepare-studio-app.mjs', join(dir, 'studio-release.json'), join(dir, 'studio')], client)
  if (!android && initial && delivery !== 'artifact' && env.MOBILE_APPLE_BOOTSTRAP === 'true') {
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
  lane('package_app', signing[platform])
  await release('verify', env)

  async function archive() {
    if (publicRunner) {
      if (need('MOBILE_ARCHIVE_REPOSITORY', 'MOBILE_ARCHIVE_TOKEN')) return action('private_archive')
      try { await privateArchive(cfg, env) } catch { return action('private_archive') }
    } else writeFileSync(env.GITHUB_OUTPUT, 'archive=true\n', { flag: 'a' })
    return requiresArchive ? { ...result, status: 'built' } : action('first_upload')
  }
  if (requiresArchive || firstPlayPending) return archive()
  console.log('Delivering to the approved channel.')
  if (android && initial) {
    let response
    try { response = await firstPlay(cfg, mode, env) } catch { return archive() }
    if (response.issue === 'first_upload') return archive()
    return { ...result, ...response }
  }
  lane('submit_app', android ? ['PLAY_SERVICE_ACCOUNT_JSON', 'PLAY_MANAGED_PUBLISHING'] :
    [...apiKey, 'APPLE_SHARED_METADATA', 'APPLE_DEMO_USER', 'APPLE_DEMO_PASSWORD', 'APPLE_REVIEW_NOTES'])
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
    const result = await build(process.env, { ...await load('release'), ...await load('delivery') })
    writeFileSync(join(process.env.RUNNER_TEMP, 'studio-result.json'), JSON.stringify(result), { mode: 0o600, flag: 'wx' })
    if (result.issue) console.log('Pending configuration. See the superadmin dashboard.')
  } catch {
    console.error('Release failed. Inspect the private configuration and store before retrying.')
    process.exitCode = 1
  }
}
