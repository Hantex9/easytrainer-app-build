import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { build, submit } from './build.mjs'
import { checkout } from './checkout.mjs'

function directory(t) {
  const dir = mkdtempSync(join(tmpdir(), 'runner-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('source checkout pins one protected revision across a moving branch without revealing credentials', async t => {
  const cwd = directory(t)
  const project = join(cwd, 'private')
  const env = {
    PATH: process.env.PATH, HOME: cwd, GITHUB_WORKSPACE: cwd, RUNNER_TEMP: cwd, GITHUB_REPOSITORY: 'owner/public',
    MOBILE_SOURCE_REPOSITORY: 'owner/private', MOBILE_SOURCE_TOKEN: 'dummy-credential', MOBILE_SOURCE_BRANCH: 'stable',
    GITHUB_RUN_ID: '42', RELEASE_ID: 'daa8c673-6978-4688-870b-d3802316b656',
    MOBILE_CI_TOKEN: 'synthetic'.repeat(4), MOBILE_API_URL: 'https://example.org/studio',
  }
  const git = (...args) => execFileSync('git', args, { cwd: project, env: { PATH: env.PATH, HOME: cwd }, stdio: 'ignore' })
  mkdirSync(project)
  git('init', '-b', 'stable')
  const include = ['frontend/android/app/build.gradle', 'frontend/ios/App/Info.plist', 'frontend/package-lock.json',
    'frontend/native-runtime.json', 'frontend/public/easytrainer-512.png', 'scripts/mobile/release.mjs',
    'fastlane/Fastfile', 'fastlane/store/common/rating.json']
  const exclude = ['api/server.js', 'data/db.json', 'frontend/.env', 'frontend/public/home.png', 'fastlane/metadata/home.txt']
  for (const file of [...include, ...exclude]) {
    const path = join(project, file)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, 'test')
  }
  git('add', '.')
  git('-c', 'user.email=test@example.org', '-c', 'user.name=Test', 'commit', '-m', 'test')
  const pinned = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: project, encoding: 'utf8' }).trim()
  git('-c', 'user.email=test@example.org', '-c', 'user.name=Test', 'commit', '--allow-empty', '-m', 'later')
  const run = (binary, args, options) => {
    assert.equal(binary, 'git')
    assert.ok(!JSON.stringify(args).includes(env.MOBILE_SOURCE_TOKEN))
    assert.ok(!options.env.MOBILE_SOURCE_TOKEN)
    assert.ok(!options.env.MOBILE_CI_TOKEN)
    if (args[0] === 'clone') {
      assert.equal(args.at(-2), 'https://github.com/owner/private.git')
      args[args.length - 2] = pathToFileURL(project).href
    }
    return execFileSync(binary, args, options)
  }
  let head
  const request = async (url, opts) => {
    assert.equal(url, 'https://example.org/studio/api/studio/mobile/source')
    assert.equal(opts.headers.Authorization, 'Bearer ' + env.MOBILE_CI_TOKEN)
    assert.equal(opts.redirect, 'error')
    const body = JSON.parse(opts.body)
    head = body.sha
    assert.notEqual(head, pinned)
    assert.deepEqual(body, { sha: head, id: env.RELEASE_ID, runUrl: 'https://github.com/owner/public/actions/runs/42' })
    return Response.json({ sha: pinned })
  }
  for (const patch of [{ MOBILE_SOURCE_BRANCH: '--upload-pack' }, { MOBILE_SOURCE_REPOSITORY: 'owner/public' }])
    await assert.rejects(checkout({ ...env, ...patch }, run, request), /Invalid source/)
  await checkout(env, run, request)
  assert.equal(readFileSync(join(cwd, 'source-commit'), 'utf8'), pinned)
  assert.ok(!readFileSync(join(cwd, 'source/.git/config'), 'utf8').includes('AUTHORIZATION'))
  for (const file of include) assert.ok(existsSync(join(cwd, 'source', file)), file)
  for (const file of exclude) assert.ok(!existsSync(join(cwd, 'source', file)), file)
  const second = directory(t)
  await checkout({ ...env, MOBILE_PHASE: 'submit', RUNNER_TEMP: second, GITHUB_WORKSPACE: second }, run, async () => Response.json({ sha: head }))
  assert.equal(readFileSync(join(second, 'source-commit'), 'utf8'), head)
  for (const file of include)
    assert.equal(existsSync(join(second, 'source', file)), /^(scripts|fastlane)\/|native-runtime/.test(file), file)
  const third = directory(t)
  await assert.rejects(checkout({ ...env, RUNNER_TEMP: third, GITHUB_WORKSPACE: third }, run,
    async () => Response.json({ sha: 'f'.repeat(40) })))
  assert.ok(!existsSync(join(third, 'source-commit')))
})

function fixture(t) {
  const dir = directory(t)
  const env = {
    RUNNER_TEMP: dir, GITHUB_OUTPUT: join(dir, 'output'), MOBILE_PUBLIC_RUNNER: 'true',
    MOBILE_CI_TOKEN: 'hidden', MOBILE_ARCHIVE_REPOSITORY: 'owner/archive', MOBILE_ARCHIVE_TOKEN: 'hidden',
    ANDROID_KEY_ALIAS: 'key', ANDROID_KEYSTORE_BASE64: 'test', ANDROID_STORE_PASSWORD: 'pass', ANDROID_KEY_PASSWORD: 'pass',
    PLAY_SERVICE_ACCOUNT_JSON: 'private',
  }
  const cfg = { platform: 'android', bundle: 'org.example.phone' }
  const phases = []
  const tools = {
    plan: () => ({ delivery: 'review', autoPublish: false, initial: true }),
    seal: async (_, outcome) => {
      phases.push('seal')
      writeFileSync(join(dir, 'studio-package.json'), JSON.stringify(outcome))
    },
    privateArchive: async () => { phases.push('archive') },
    release: async name => { phases.push(name); return 'google-services.json' },
    exec: (binary, args, { stdio, env }) => {
      assert.equal(binary, 'bundle')
      assert.equal(stdio, 'ignore')
      for (const key of ['MOBILE_CI_TOKEN', 'MOBILE_ARCHIVE_TOKEN', 'PLAY_FIRST_UPLOAD_TOKEN', 'MOBILE_SOURCE_TOKEN'])
        assert.ok(!(key in env))
      const step = args[1] === 'node' ? 'stage' : args[3]
      assert.equal(!!env.ANDROID_STORE_PASSWORD, cfg.platform === 'android' && step === 'package_app')
      assert.equal(!!env.PLAY_SERVICE_ACCOUNT_JSON, cfg.platform === 'android' && step === 'submit_app')
      assert.equal(!!env.FASTLANE_SESSION, step === 'provision')
      assert.equal(!!env.ASC_KEY_BASE64, cfg.platform === 'ios' &&
        (step === 'submit_app' || step === 'package_app' && env.MOBILE_IOS_SIGNING === 'p12'))
      if (step !== 'package_app' || !env.MOBILE_IOS_SIGNING) {
        assert.ok(!env.IOS_DISTRIBUTION_PASSWORD && !env.IOS_DISTRIBUTION_ID && !env.IOS_DISTRIBUTION_P12_BASE64)
      } else {
        assert.ok(env.IOS_DISTRIBUTION_PASSWORD && env.IOS_DISTRIBUTION_ID && env.IOS_DISTRIBUTION_P12_BASE64)
        assert.equal(env.ASC_KEY_BASE64, 'profile-only')
        assert.ok(!env.FASTLANE_PASSWORD && !env.MATCH_PASSWORD && !env.PRODUCE_USERNAME)
      }
      phases.push(step)
    },
  }
  async function run() {
    writeFileSync(join(dir, 'studio-release.json'), JSON.stringify(cfg))
    env.MOBILE_FIRST_PLAY_ENABLED = String(!!(env.PLAY_FIRST_UPLOAD_URL && env.PLAY_FIRST_UPLOAD_TOKEN))
    const result = await build(env, tools)
    return result.status === 'packaged' ? submit(env, tools) : result
  }
  return { env, cfg, tools, phases, run }
}

test('manual packages are sealed even when no separate archive is configured', async t => {
  const { env, tools, phases, run } = fixture(t)
  delete env.MOBILE_ARCHIVE_TOKEN
  delete env.MOBILE_ARCHIVE_REPOSITORY
  assert.equal((await run()).issue, 'first_upload')
  assert.deepEqual(phases, ['firebase', 'stage', 'package_app', 'verify', 'seal'])
  assert.equal(readFileSync(env.GITHUB_OUTPUT, 'utf8'), 'sealed=true\n')
  tools.plan = () => ({ delivery: 'artifact', autoPublish: false, initial: true })
  assert.equal((await run()).status, 'built')
  assert.ok(!phases.includes('submit_app'))
  env.MOBILE_ARCHIVE_REPOSITORY = 'owner/archive'
  env.MOBILE_ARCHIVE_TOKEN = 'hidden'
  tools.privateArchive = async () => { throw Error('archive unavailable') }
  assert.equal((await run()).issue, 'private_archive')
})

test('inconclusive first upload retains both binaries and does not retry', async t => {
  const { env, tools, phases, run } = fixture(t)
  Object.assign(env, { PLAY_FIRST_UPLOAD_URL: 'https://example.org/', PLAY_FIRST_UPLOAD_TOKEN: 'test', PLAY_MANAGED_PUBLISHING: 'true' })
  tools.firstPlay = async () => { phases.push('first'); throw Error('unknown outcome') }
  assert.equal((await run()).issue, 'first_upload')
  assert.deepEqual(phases.slice(-2), ['first', 'archive'])
  env.MOBILE_PUBLIC_RUNNER = 'false'
  tools.firstPlay = async () => ({ issue: 'first_upload' })
  assert.equal((await run()).issue, 'first_upload')
  assert.equal(readFileSync(env.GITHUB_OUTPUT, 'utf8'), 'sealed=true\nsealed=true\n')
  tools.firstPlay = async () => ({ issue: 'prepare_listing', firstUploaded: true })
  assert.deepEqual(await run(), { delivery: 'review', issue: 'prepare_listing', firstUploaded: true })
  assert.ok(!phases.includes('submit_app'))
})

test('updates require managed publishing and a valid snapshot immediately before upload', async t => {
  const { env, tools, phases, run } = fixture(t)
  tools.plan = () => ({ delivery: 'review', autoPublish: false, initial: false })
  assert.equal((await run()).issue, 'configure_delivery')
  env.PLAY_MANAGED_PUBLISHING = 'true'
  await assert.rejects(run(), /studio-play.json/)
  const receipt = join(env.RUNNER_TEMP, 'studio-play.json')
  writeFileSync(receipt, JSON.stringify({ issue: 'prepare_listing' }))
  assert.equal((await run()).issue, 'prepare_listing')
  writeFileSync(receipt, JSON.stringify({ status: 'testing' }))
  await assert.rejects(run(), /Missing upload receipt/)
  writeFileSync(receipt, JSON.stringify({ status: 'submitted' }))
  phases.length = 0
  assert.deepEqual(await run(), { delivery: 'review', status: 'submitted', firstUploaded: true })
  assert.deepEqual(phases, ['firebase', 'stage', 'package_app', 'verify', 'seal', 'verify', 'submit_app'])
  tools.release = async stage => { if (stage === 'verify') throw Error('cancelled') }
  await assert.rejects(run(), /cancelled/)
  assert.equal(phases.at(-1), 'package_app')
})

test('server-prepared iOS targets use only the signing identity and team API key on macOS', async t => {
  const { env, cfg, tools, phases, run } = fixture(t)
  cfg.platform = 'ios'
  env.MOBILE_IOS_SIGNING = 'p12'
  for (const key of ['IOS_PROFILE_KEY_ID', 'IOS_PROFILE_ISSUER_ID', 'IOS_PROFILE_KEY_BASE64']) env[key] = 'profile-only'
  env.MOBILE_APPLE_BOOTSTRAP = 'true'
  for (const key of ['APPLE_TEAM_ID', 'IOS_DISTRIBUTION_PASSWORD', 'IOS_DISTRIBUTION_ID',
    'IOS_DISTRIBUTION_P12_BASE64', 'ASC_KEY_ID', 'ASC_ISSUER_ID', 'ASC_KEY_BASE64',
    'FASTLANE_SESSION', 'FASTLANE_PASSWORD', 'MATCH_PASSWORD', 'PRODUCE_USERNAME']) env[key] = 'test'
  assert.equal((await run()).issue, 'configure_signing')
  cfg.applePrepared = true
  assert.equal((await run()).issue, 'prepare_listing')
  assert.deepEqual(phases, [])
  tools.plan = () => ({ delivery: 'artifact', initial: true })
  assert.equal((await run()).status, 'built')
  assert.deepEqual(phases, ['stage', 'package_app', 'verify', 'seal', 'archive'])
  phases.length = 0
  cfg.appleId = '12345'
  tools.plan = () => ({ delivery: 'internal', initial: true, autoPublish: false })
  writeFileSync(join(env.RUNNER_TEMP, 'studio-apple.json'), JSON.stringify({ appleId: '12345', firstUploaded: true }))
  assert.equal((await run()).status, 'testing')
  assert.deepEqual(phases, ['stage', 'package_app', 'verify', 'seal', 'verify', 'submit_app'])
  delete cfg.applePrepared
  tools.plan = () => ({ delivery: 'artifact', initial: false })
  assert.equal((await run()).status, 'built')
  delete env.IOS_DISTRIBUTION_ID
  assert.equal((await run()).issue, 'configure_signing')
})

test('iOS provisioning is explicit and credentials are limited to individual lanes', async t => {
  const { env, cfg, phases, run } = fixture(t)
  cfg.platform = 'ios'
  for (const key of ['APPLE_TEAM_ID', 'MATCH_PASSWORD', 'MATCH_GIT_URL', 'MATCH_GIT_BASIC_AUTHORIZATION',
    'MATCH_BOOTSTRAP_AUTHORIZATION', 'ASC_KEY_ID', 'ASC_ISSUER_ID', 'ASC_KEY_BASE64']) env[key] = 'test'
  env.MOBILE_APPLE_BOOTSTRAP = 'true'
  assert.equal((await run()).issue, 'apple_session')
  phases.length = 0
  for (const key of ['PRODUCE_USERNAME', 'FASTLANE_SESSION', 'FASTLANE_PASSWORD', 'FASTLANE_ITC_TEAM_ID']) env[key] = 'test'
  writeFileSync(join(env.RUNNER_TEMP, 'studio-provision.json'), JSON.stringify({ appleId: '12345' }))
  writeFileSync(join(env.RUNNER_TEMP, 'studio-apple.json'), JSON.stringify({ appleId: '12345', firstUploaded: true, issue: 'prepare_listing' }))
  assert.deepEqual(await run(), { delivery: 'review', firstUploaded: true, appleId: '12345', issue: 'prepare_listing' })
  assert.deepEqual(phases, ['stage', 'verify', 'provision', 'package_app', 'verify', 'seal', 'verify', 'submit_app'])
})

test('automatic Play publishing requires independent permissions and a matching Play setting', async t => {
  const { env, tools, run, phases } = fixture(t)
  let delivery = 'review'
  tools.plan = () => ({ delivery, autoPublish: true, initial: true })
  Object.assign(env, { PLAY_FIRST_UPLOAD_URL: 'https://example.org/', PLAY_FIRST_UPLOAD_TOKEN: 'test' })
  tools.firstPlay = async (_, mode) => ({ status: mode.autoPublish ? 'submitted' : 'testing', firstUploaded: true })
  assert.equal((await run()).issue, 'configure_delivery')
  env.MOBILE_AUTO_PUBLISH = 'true'
  assert.equal((await run()).issue, 'configure_delivery')
  env.PLAY_MANAGED_PUBLISHING = 'true'
  assert.equal((await run()).issue, 'configure_delivery')
  env.PLAY_MANAGED_PUBLISHING = 'false'
  delivery = 'internal'
  assert.equal((await run()).issue, 'configure_delivery')
  assert.deepEqual(phases, [])
  delivery = 'review'
  assert.equal((await run()).status, 'submitted')
})

test('only the submission is repeated, without staging, provisioning or signing secrets', async t => {
  const { env, cfg, phases, tools } = fixture(t)
  tools.plan = () => ({ delivery: 'internal', autoPublish: false, initial: false })
  writeFileSync(join(env.RUNNER_TEMP, 'studio-release.json'), JSON.stringify(cfg))
  const result = await build(env, tools)
  assert.equal(result.status, 'packaged')
  assert.equal(phases.includes('submit_app'), false)
  const clean = { RUNNER_TEMP: env.RUNNER_TEMP, PLAY_SERVICE_ACCOUNT_JSON: 'private' }
  await assert.rejects(submit(clean, tools), /studio-play.json/)
  writeFileSync(join(env.RUNNER_TEMP, 'studio-play.json'), JSON.stringify({ status: 'testing' }))
  assert.equal((await submit(clean, tools)).status, 'testing')
  assert.deepEqual(phases, ['firebase', 'stage', 'package_app', 'verify', 'seal', 'verify', 'submit_app', 'verify', 'submit_app'])
  tools.plan = () => ({ issue: 'configure_delivery' })
  await assert.rejects(submit(clean, tools), /authorization/)
  assert.equal(phases.length, 9)
})

test('only the matching iOS review receives demo credentials and notes, including on an update', async t => {
  const { env, cfg, tools, run } = fixture(t)
  cfg.platform = 'ios'
  Object.assign(env, { APPLE_DEMO_USER: 'demo', APPLE_DEMO_PASSWORD: 'dummy', APPLE_REVIEW_NOTES: 'demo instructions',
    APPLE_SHARED_METADATA: 'true', APPLE_TEAM_ID: 'test', MOBILE_IOS_SIGNING: 'p12',
    IOS_DISTRIBUTION_PASSWORD: 'test', IOS_DISTRIBUTION_ID: 'test', IOS_DISTRIBUTION_P12_BASE64: 'test',
    IOS_PROFILE_KEY_ID: 'test', IOS_PROFILE_ISSUER_ID: 'test', IOS_PROFILE_KEY_BASE64: 'profile-only',
    ASC_KEY_ID: 'key', ASC_ISSUER_ID: 'issuer', ASC_KEY_BASE64: 'test' })
  const exec = tools.exec
  let delivery = 'review', reviews = 0
  tools.plan = () => ({ delivery, initial: false, autoPublish: false })
  tools.exec = (cmd, args, options) => {
    exec(cmd, args, options)
    const send = args[3] === 'submit_app'
    if (send) {
      reviews++
      assert.equal(options.env.APPLE_SHARED_METADATA, 'true')
    }
    const allowed = send && delivery === 'review' && env.APPLE_DEMO_BUNDLE === cfg.bundle
    for (const name of ['APPLE_DEMO_BUNDLE', 'APPLE_DEMO_USER', 'APPLE_DEMO_PASSWORD', 'APPLE_REVIEW_NOTES'])
      assert.equal(options.env[name], allowed ? env[name] : undefined)
  }
  writeFileSync(join(env.RUNNER_TEMP, 'studio-apple.json'), JSON.stringify({ appleId: '12345', firstUploaded: true }))
  for (const target of [undefined, 'org.example.different', cfg.bundle]) {
    env.APPLE_DEMO_BUNDLE = target
    assert.equal((await run()).status, 'submitted')
  }
  delivery = 'internal'
  assert.equal((await run()).status, 'testing')
  assert.equal(reviews, 4)
})

test('the Actions workflow uploads only sealed ciphertext and never invokes the test suites', () => {
  const text = readFileSync(new URL('../../.github/workflows/mobile-release.yml', import.meta.url), 'utf8')
  const [pack, send] = text.split('\n  submit:\n')
  assert.ok(send)
  assert.match(pack, /actions\/upload-artifact@\w+/)
  assert.match(pack, /sealed\/\*\.bin/)
  assert.doesNotMatch(pack, /PLAY_SERVICE_ACCOUNT_JSON|ASC_KEY_BASE64|APPLE_DEMO_|output\/\*\.(ipa|aab)/)
  assert.match(send, /APPLE_DEMO_BUNDLE: .*secrets.APPLE_DEMO_BUNDLE/)
  assert.match(send, /needs: build/)
  assert.match(send, /actions\/download-artifact@\w+/)
  assert.match(send, /artifact-ids: .*needs.build.outputs.artifact/)
  assert.doesNotMatch(send, /IOS_DISTRIBUTION|IOS_PROFILE_KEY|ANDROID_KEYSTORE|MATCH_PASSWORD|setup-java|build.mjs" package/)
  assert.doesNotMatch(text, /node --test|_test\.rb|npm (test|run test)|vitest/)
})
