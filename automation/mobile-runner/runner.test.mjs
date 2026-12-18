import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build, submit, legacyPlay } from './build.mjs'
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
    'frontend/native-runtime.json', 'frontend/public/easytrainer-512.png', 'scripts/mobile/release.mjs', 'scripts/mobile/play-preflight.mjs',
    'fastlane/Fastfile', 'fastlane/store/common/rating.json']
  const exclude = ['api/server.js', 'data/db.json', 'frontend/.env', 'frontend/public/home.png', 'fastlane/metadata/home.txt']
  const worker = ['automation/play-first/runner.mjs', 'automation/play-first/legacy-generic.json', 'automation/play-first/package-lock.json']
  exclude.push('automation/play-first/worker.test.mjs', 'automation/play-first/interactive/gateway.mjs', 'store-config/encrypted/data.age')
  for (const file of [...include, ...exclude, ...worker]) {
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
  for (const file of worker) assert.ok(!existsSync(join(cwd, 'source', file)), file)
  const second = directory(t)
  await checkout({ ...env, PLATFORM: 'android', MOBILE_PHASE: 'submit', RUNNER_TEMP: second, GITHUB_WORKSPACE: second }, run, async () => Response.json({ sha: head }))
  assert.equal(readFileSync(join(second, 'source-commit'), 'utf8'), head)
  for (const file of include)
    assert.equal(existsSync(join(second, 'source', file)), /^(scripts|fastlane)\/|native-runtime/.test(file), file)
  for (const file of worker) assert.ok(existsSync(join(second, 'source', file)), file)
  for (const file of exclude) assert.ok(!existsSync(join(second, 'source', file)), file)
  const third = directory(t)
  await assert.rejects(checkout({ ...env, RUNNER_TEMP: third, GITHUB_WORKSPACE: third }, run,
    async () => Response.json({ sha: 'f'.repeat(40) })))
  assert.ok(!existsSync(join(third, 'source-commit')))
})

function fixture(t) {
  const dir = directory(t)
  const env = {
    RUNNER_TEMP: dir, GITHUB_OUTPUT: join(dir, 'github-output'), MOBILE_PUBLIC_RUNNER: 'true',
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
      for (const key of ['MOBILE_CI_TOKEN', 'MOBILE_ARCHIVE_TOKEN', 'PLAY_FIRST_UPLOAD_TOKEN', 'PLAY_FIRST_SESSION_TOKEN', 'PLAY_UPDATE_TOKEN', 'MOBILE_SOURCE_TOKEN'])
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
      if (step === 'package_app') {
        mkdirSync(join(dir, 'output'), { recursive: true })
        for (const file of cfg.platform === 'ios' ? ['phone.ipa'] : ['phone.aab', 'wear.aab'])
          writeFileSync(join(dir, 'output', file), 'synthetic')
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

test('only an automatic first Play delivery selects the session step and no private identifiers reach Actions', t => {
  const dir = directory(t)
  const input = join(dir, 'studio-release.json')
  const script = fileURLToPath(new URL('./build.mjs', import.meta.url))
  const env = { RELEASE_ID: 'private-id', RUNNER_TEMP: dir, GITHUB_OUTPUT: join(dir, 'outputs'),
    MOBILE_FIRST_PLAY_ENABLED: 'true', MOBILE_DELIVERY: 'review' }
  const explicit = { MOBILE_DELIVERY: 'play_explicit_review', PLAY_FIRST_DRAFT_ONLY: 'true' }
  const review = { delivery: 'review', autoPublish: false }
  const published = { firstRelease: false, firstUploaded: true }
  const run = (patch, settings = {}) => {
    writeFileSync(input, JSON.stringify({ platform: 'android', id: env.RELEASE_ID, name: 'private-name',
      bundle: 'org.private.app', firstRelease: true, firstUploaded: false, ...patch }))
    writeFileSync(env.GITHUB_OUTPUT, '')
    const child = spawnSync(process.execPath, [script, 'play-delivery'], { env: { ...env, ...settings }, encoding: 'utf8' })
    assert.doesNotMatch(child.stdout + child.stderr, /private|org\.|studio-release|runner-test-/)
    return { ...child, output: readFileSync(env.GITHUB_OUTPUT, 'utf8') }
  }
  for (const [patch, settings, session, log] of [
    [{}, {}, true, /Primo caricamento automatico/],
    [{}, explicit, false, /Solo pacchetti firmati/],
    [published, explicit, false, /Solo pacchetti firmati/],
    [review, explicit, true, /Primo caricamento automatico/],
    [review, { ...explicit, PLAY_FIRST_DRAFT_ONLY: 'false' }, true, /Primo caricamento automatico/],
    [{ ...review, ...published }, explicit, false, /Aggiornamento tramite API Google Play/],
    [{ ...review, firstUploaded: true, replacePlayBuild: 2, build: 4 },
      { ...explicit, PLAY_FIRST_DRAFT_ONLY: 'false' }, false, /Aggiornamento tramite API Google Play/],
    [{ delivery: 'internal' }, {}, true, /Primo caricamento automatico/],
    [{ firstUploaded: true }, {}, false, /Aggiornamento tramite API Google Play/],
    [{ firstRelease: false }, {}, false, /Aggiornamento tramite API Google Play/],
    [{ delivery: 'artifact' }, {}, false, /Solo pacchetti firmati/],
    [{ firstUploaded: true }, { MOBILE_DELIVERY: 'artifact' }, false, /Solo pacchetti firmati/],
    [{}, { MOBILE_FIRST_PLAY_ENABLED: 'false' }, false, /Primo caricamento manuale/],
  ]) {
    const child = run(patch, settings)
    assert.equal(child.status, 0)
    assert.equal(child.output, 'session=' + session + '\n')
    assert.match(child.stdout, log)
    assert.equal(child.stderr, '')
  }
  for (const patch of [{ platform: 'ios' }, { id: 'foreign' }, { bundle: 'it.other.mobile' }]) {
    const child = run(patch, { PLAY_PACKAGE_PREFIX: 'org.private' })
    assert.equal(child.status, 1)
    assert.equal(child.output, '')
  }
  for (const [patch, settings] of [[{ firstUploaded: true }], [{ firstRelease: false }],
    [{ firstUploaded: true, replacePlayBuild: 2, build: 4 }],
    [{ firstUploaded: true, replacePlayBuild: 4, build: 4 }, { PLAY_FIRST_DRAFT_ONLY: 'false' }],
    [{ delivery: 'internal' }], [{ autoPublish: true }], [{ autoPublish: undefined }],
    [{ ...published, autoPublish: true }], [{}, { PLAY_FIRST_DRAFT_ONLY: '' }]]) {
    const child = run({ ...review, ...patch }, { ...explicit, ...settings })
    assert.equal(child.status, 1)
    assert.equal(child.output, '')
  }
})

test('a configured Play namespace stops foreign packages before signing or resuming an existing upload', async t => {
  const { cfg, env, run, tools, phases } = fixture(t)
  const logs = []
  t.mock.method(console, 'log', line => logs.push(line))
  const prefix = 'org.example'
  Object.assign(env, { PLAY_PACKAGE_PREFIX: prefix, PLAY_MANAGED_PUBLISHING: 'true' })
  for (const bundle of ['org.examples.phone', 'org.other.phone', prefix, 'org.example.', 'org.example..test']) {
    cfg.bundle = bundle
    await assert.rejects(run(), /Unauthorized Play package/)
  }
  cfg.bundle = 'org.example.trainer.app'
  for (const invalid of [' ', 'org', prefix + '.', prefix + '.*', 'ORG.EXAMPLE']) {
    env.PLAY_PACKAGE_PREFIX = invalid
    await assert.rejects(run(), /Unauthorized Play package/)
  }
  assert.deepEqual(phases, [])
  assert.ok(!existsSync(env.GITHUB_OUTPUT))
  env.PLAY_PACKAGE_PREFIX = prefix
  tools.plan = () => ({ delivery: 'review', autoPublish: false, initial: false })
  assert.equal((await build(env, tools)).status, 'packaged')
  phases.length = 0
  env.PLAY_PACKAGE_PREFIX = 'org.other'
  await assert.rejects(submit(env, tools), /Unauthorized Play package/)
  assert.deepEqual(phases, [])
  assert.doesNotMatch(logs.join(' '), /org\.|trainer|\.phone/)
})

test('old source revisions cannot bypass the first automated Play session check', t => {
  const { cfg, env } = fixture(t)
  Object.assign(env, { RELEASE_ID: 'job', MOBILE_FIRST_PLAY_ENABLED: 'true', MOBILE_DELIVERY: 'review' })
  const check = changes => {
    writeFileSync(join(env.RUNNER_TEMP, 'studio-release.json'), JSON.stringify({
      ...cfg, id: env.RELEASE_ID, firstRelease: true, firstUploaded: false, ...changes,
    }))
    legacyPlay(env)
  }
  for (const delivery of ['internal', 'review', undefined]) assert.throws(() => check({ delivery }), /preflight/)
  for (const changes of [{ delivery: 'artifact' }, { firstRelease: false }, { firstUploaded: true }]) check(changes)
  env.MOBILE_FIRST_PLAY_ENABLED = 'false'
  check({})
  assert.throws(() => check({ id: 'foreign' }), /Invalid release/)
})

test('an unchecked automatic first upload stops before Firebase, staging, signing and handoff', async t => {
  const { env, run, phases } = fixture(t)
  Object.assign(env, { MOBILE_PHASE: 'package', PLAY_FIRST_UPLOAD_URL: 'https://example.org/', PLAY_FIRST_UPLOAD_TOKEN: 'dummy',
    PLAY_MANAGED_PUBLISHING: 'true' })
  await assert.rejects(run(), /preflight/)
  env.MOBILE_PLAY_CHECKED = 'false'
  await assert.rejects(run(), /preflight/)
  assert.deepEqual(phases, [])
  assert.ok(!existsSync(env.GITHUB_OUTPUT))
})

test('progress never discloses project data or confirms a missing wearable package or failed transfer', async t => {
  const { env, cfg, tools, run } = fixture(t)
  const logs = []
  t.mock.method(console, 'log', line => logs.push(line))
  cfg.name = 'private-trainer'
  env.PLAY_FIRST_SESSION_TOKEN = 'private-session'
  tools.plan = () => ({ delivery: 'artifact', initial: true, autoPublish: false })
  const exec = tools.exec
  tools.exec = (...args) => {
    exec(...args)
    if (args[1][3] === 'package_app') rmSync(join(env.RUNNER_TEMP, 'output', 'wear.aab'))
  }
  await assert.rejects(run(), /Missing native package/)
  assert.match(logs.join(' '), /Preparazione dei progetti nativi completata/)
  assert.doesNotMatch(logs.join(' '), /firma completate|Cifratura completata/)
  tools.exec = exec
  tools.seal = async () => { throw Error('private-error') }
  await assert.rejects(run(), /private-error/)
  assert.match(logs.join(' '), /Compilazione e firma completate/)
  assert.doesNotMatch(logs.join(' '), /Cifratura completata/)
  assert.ok(!existsSync(env.GITHUB_OUTPUT))
  for (const value of [cfg.name, cfg.bundle, env.RUNNER_TEMP, env.PLAY_FIRST_SESSION_TOKEN, 'private-error'])
    assert.ok(!logs.join(' ').includes(value))
})

test('only an exact first Play receipt confirms delivery, with no second upload on a mismatch', async t => {
  const { env, tools, run, phases } = fixture(t)
  const logs = []
  t.mock.method(console, 'log', line => logs.push(line))
  Object.assign(env, { MOBILE_PHASE: 'package', MOBILE_PLAY_CHECKED: 'true', PLAY_FIRST_UPLOAD_URL: 'https://example.org/',
    PLAY_FIRST_UPLOAD_TOKEN: 'dummy', PLAY_MANAGED_PUBLISHING: 'true' })
  for (const receipt of [{}, { status: 'submitted' }, { status: 'testing', firstUploaded: true }]) {
    tools.firstPlay = async () => { phases.push('first'); return receipt }
    assert.equal((await run()).issue, 'first_upload')
  }
  assert.equal(phases.filter(key => key === 'first').length, 3)
  assert.doesNotMatch(logs.join(' '), /Ricevuta verificata/)
  tools.firstPlay = async () => ({ status: 'submitted', firstUploaded: true })
  assert.equal((await run()).status, 'submitted')
  assert.match(logs.join(' '), /Ricevuta verificata/)
})

test('manual packages are sealed even when no separate archive is configured', async t => {
  const { env, tools, phases, run } = fixture(t)
  const logs = []
  t.mock.method(console, 'log', line => logs.push(line))
  delete env.MOBILE_ARCHIVE_TOKEN
  delete env.MOBILE_ARCHIVE_REPOSITORY
  assert.equal((await run()).issue, 'first_upload')
  assert.match(logs.at(-1), /primo caricamento manuale/)
  assert.deepEqual(phases, ['firebase', 'stage', 'package_app', 'verify', 'seal'])
  assert.equal(readFileSync(env.GITHUB_OUTPUT, 'utf8'), 'sealed=true\n')
  tools.plan = () => ({ delivery: 'artifact', autoPublish: false, initial: true })
  assert.equal((await run()).status, 'built')
  assert.match(logs.at(-1), /Nessun invio agli store richiesto/)
  assert.doesNotMatch(logs.join(' '), /Salvataggio completato|Primo caricamento completato|Ricevuta verificata/)
  assert.ok(!phases.includes('submit_app'))
  env.MOBILE_ARCHIVE_REPOSITORY = 'owner/archive'
  env.MOBILE_ARCHIVE_TOKEN = 'hidden'
  tools.privateArchive = async () => { throw Error('archive unavailable') }
  assert.equal((await run()).issue, 'private_archive')
})

test('inconclusive first upload retains both binaries and does not retry', async t => {
  const { env, tools, phases, run } = fixture(t)
  const logs = []
  t.mock.method(console, 'log', line => logs.push(line))
  Object.assign(env, { PLAY_FIRST_UPLOAD_URL: 'https://example.org/', PLAY_FIRST_UPLOAD_TOKEN: 'test', PLAY_MANAGED_PUBLISHING: 'true' })
  tools.firstPlay = async () => { phases.push('first'); throw Error('unknown outcome') }
  assert.equal((await run()).issue, 'first_upload')
  assert.deepEqual(phases.slice(-2), ['first', 'archive'])
  env.MOBILE_PUBLIC_RUNNER = 'false'
  tools.firstPlay = async () => ({ issue: 'first_upload' })
  assert.equal((await run()).issue, 'first_upload')
  assert.equal(readFileSync(env.GITHUB_OUTPUT, 'utf8'), 'sealed=true\nsealed=true\n')
  assert.doesNotMatch(logs.join(' '), /Primo caricamento completato/)
  tools.firstPlay = async () => ({ issue: 'prepare_listing', firstUploaded: true })
  assert.deepEqual(await run(), { delivery: 'review', issue: 'prepare_listing', firstUploaded: true })
  assert.match(logs.at(-1), /Primo caricamento completato.*bozze/)
  assert.doesNotMatch(logs.join(' '), /Invio in revisione confermato/)
  assert.ok(!phases.includes('submit_app'))
})

test('a confirmed pre-upload session failure allows retrying just the submission with the original packages', async t => {
  const { env, tools, phases, run } = fixture(t)
  const logs = []
  t.mock.method(console, 'log', line => logs.push(line))
  Object.assign(env, { PLAY_FIRST_UPLOAD_URL: 'https://example.org/', PLAY_FIRST_UPLOAD_TOKEN: 'test',
    PLAY_MANAGED_PUBLISHING: 'true', MOBILE_PHASE: 'package', MOBILE_PLAY_CHECKED: 'true' })
  tools.firstPlay = async () => { phases.push('first'); return { retrySession: true } }
  await assert.rejects(run(), /Play session expired before upload/)
  assert.deepEqual(phases, ['firebase', 'stage', 'package_app', 'verify', 'seal', 'verify', 'approve-play-first', 'first'])
  assert.equal(logs.at(-1), 'Sessione Play scaduta. Rinnova l’accesso e riprova l’invio dei pacchetti già firmati.')
  assert.ok(!existsSync(join(env.RUNNER_TEMP, 'studio-result.json')))
  assert.equal(readFileSync(env.GITHUB_OUTPUT, 'utf8'), 'sealed=true\n')
  phases.length = 0
  for (const key of Object.keys(env)) if (key.startsWith('ANDROID_')) delete env[key]
  env.MOBILE_PHASE = 'submit'
  tools.firstPlay = async () => { phases.push('first'); return { firstUploaded: true, status: 'submitted' } }
  assert.deepEqual(await submit(env, tools), { delivery: 'review', status: 'submitted', firstUploaded: true })
  assert.deepEqual(phases, ['verify', 'approve-play-first', 'first'])
})

test('only an explicit IARC stop on a first Play draft allows retrying submission without rebuilding', async t => {
  const { cfg, env, tools, run, phases } = fixture(t)
  const logs = []
  t.mock.method(console, 'log', line => logs.push(line))
  Object.assign(env, { PLAY_FIRST_UPLOAD_URL:'https://example.org/', PLAY_FIRST_UPLOAD_TOKEN:'private-token',
    PLAY_FIRST_DRAFT_ONLY:'true', MOBILE_PHASE:'package', MOBILE_PLAY_CHECKED:'true' })
  let receipt = { retryApproval:true }
  tools.firstPlay = async () => { phases.push('first'); return receipt }
  await assert.rejects(run(), /Missing IARC approval before upload/)
  assert.deepEqual(phases, ['firebase','stage','package_app','verify','seal','verify','approve-play-first','first'])
  assert.equal(logs.at(-1), 'Controlla l’approvazione IARC nel superadmin. Poi riprova l’invio dei pacchetti già firmati senza ricompilare.')
  assert.ok(!existsSync(join(env.RUNNER_TEMP, 'studio-result.json')))
  assert.equal(readFileSync(env.GITHUB_OUTPUT, 'utf8'), 'sealed=true\n')
  phases.length = 0
  for (const key of Object.keys(env)) if (key.startsWith('ANDROID_')) delete env[key]
  env.MOBILE_PHASE = 'submit'
  receipt = { issue:'prepare_listing', firstUploaded:true }
  assert.deepEqual(await submit(env, tools), { delivery:'review', issue:'prepare_listing', firstUploaded:true })
  assert.deepEqual(phases, ['verify','approve-play-first','first'])
  for (const [drafts, response] of [
    ['false', { retryApproval:true }],
    ['true', { retryApproval:'true' }],
    ['true', { retryApproval:true, issue:'private-error' }],
  ]) {
    env.PLAY_FIRST_DRAFT_ONLY = drafts
    env.PLAY_MANAGED_PUBLISHING = 'true'
    receipt = response
    if (drafts === 'false') await assert.rejects(submit(env, tools), /Drafts only/)
    else assert.equal((await submit(env, tools)).issue, 'first_upload')
  }
  assert.equal(logs.filter(line => line.includes('IARC')).length, 1)
  for (const value of [cfg.bundle, env.RUNNER_TEMP, env.PLAY_FIRST_UPLOAD_TOKEN, 'private-error'])
    assert.ok(!logs.join(' ').includes(value))
})

test('a submitted first review is replaced by direct Fastlane only after renewed delivery checks', async t => {
  const { cfg, env, tools, run, phases } = fixture(t)
  Object.assign(cfg, { firstRelease: true, firstUploaded: true, replacePlayBuild: 2, build: 4,
    delivery: 'review', autoPublish: false, bundle: 'it.easytrainer.example' })
  Object.assign(env, { MOBILE_DELIVERY: 'play_explicit_review', MOBILE_AUTO_PUBLISH: 'false',
    PLAY_FIRST_DRAFT_ONLY: 'false', PLAY_MANAGED_PUBLISHING: 'false', MOBILE_PHASE: 'package' })
  tools.plan = () => ({ delivery: 'review', initial: false, autoPublish: false, firstPlayReplacement: true })
  if (existsSync(preflight)) tools.plan = (await import('../../scripts/mobile/release.mjs')).plan
  const file = join(env.RUNNER_TEMP, 'studio-play.json')
  writeFileSync(file, JSON.stringify({ status: 'submitted' }))
  tools.playReviewReady = async () => { phases.push('access'); return true }
  assert.deepEqual(await run(), { delivery: 'review', status: 'submitted', firstUploaded: true })
  assert.deepEqual(phases, ['firebase', 'stage', 'package_app', 'verify', 'seal', 'verify', 'access', 'submit_app'])
  phases.length = 0
  for (const patch of [{ PLAY_FIRST_DRAFT_ONLY: 'true' }, { MOBILE_AUTO_PUBLISH: 'true' }, { PLAY_UPDATE_TOKEN: 'other' }])
    await assert.rejects(submit({ ...env, ...patch }, tools), /authorization/)
  assert.deepEqual(phases, [])
  writeFileSync(file, JSON.stringify({ issue: 'review_issue' }))
  assert.equal((await submit(env, tools)).issue, 'review_issue')
  tools.playReviewReady = async () => false
  assert.equal((await submit(env, tools)).issue, 'prepare_listing')
  assert.equal(phases.at(-1), 'verify')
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

test('direct Play updates expose only ordered, known FD 3 events and require a matching receipt to confirm the final step', async t => {
  const { env, tools, run } = fixture(t)
  const logs = []
  t.mock.method(console, 'log', line => logs.push(line))
  let delivery = 'review', status = 'submitted', exitCode = 0
  const early = ['play_fastlane', 'play_verify', 'play_oauth', 'play_tracks']
  const upload = ['play_phone', 'play_wear', 'play_validate', 'play_commit']
  let events = [...early, 'play_listing', ...upload]
  Object.assign(env, { PLAY_PACKAGE_PREFIX: 'org.example', PLAY_MANAGED_PUBLISHING: 'true',
    PLAY_FIRST_UPLOAD_URL: 'https://example.org/', PLAY_FIRST_UPLOAD_TOKEN: 'dummy' })
  tools.plan = () => ({ delivery, autoPublish: false, initial: false })
  tools.playLabel = code => code
  tools.spawn = (cmd, args, options) => {
    assert.equal(cmd, 'bundle')
    assert.deepEqual(args, ['exec', 'fastlane', 'android', 'submit_app'])
    assert.deepEqual(options.stdio, ['ignore', 'ignore', 'ignore', 'pipe'])
    assert.equal(options.env.FASTLANE_PLAY_PROGRESS, '1')
    assert.equal(options.env.PLAY_SERVICE_ACCOUNT_JSON, 'private')
    for (const key of ['PLAY_FIRST_UPLOAD_TOKEN', 'MOBILE_CI_TOKEN', 'ANDROID_KEYSTORE_BASE64', 'PLAY_PACKAGE_PREFIX'])
      assert.ok(!(key in options.env))
    writeFileSync(join(env.RUNNER_TEMP, 'studio-play.json'), JSON.stringify({ status }))
    const lines = [...events, ...events].map(step => JSON.stringify({ step })).join('\n') + '\n'
    return spawn(process.execPath, ['-e', `
      const { writeSync } = require('node:fs')
      console.log('private output')
      console.error('private error')
      writeSync(3, '::warning::private\\n{"step":"play_commit"}\\n{"step":"play_fastlane","extra":"private"}\\n')
      const text = ${JSON.stringify(lines)}
      writeSync(3, text.slice(0, 7))
      setTimeout(() => { writeSync(3, text.slice(7)); process.exitCode = ${exitCode} }, 5)
    `], options)
  }
  const confirmed = () => logs.filter(line => line.startsWith('Completato · Play · ')).map(line => line.split(' · ').at(-1))
  assert.equal((await run()).status, 'submitted')
  assert.deepEqual(confirmed(), events)
  assert.doesNotMatch(logs.join(' '), /private|org\.example|::warning::|Chrome/)
  logs.length = 0
  status = 'testing'
  await assert.rejects(run(), /Missing upload receipt/)
  assert.deepEqual(confirmed(), events.slice(0, -1))
  assert.doesNotMatch(logs.join(' '), /Ricevuta Google Play verificata/)
  logs.length = 0
  delivery = 'internal'
  events = [...early, ...upload]
  assert.equal((await run()).status, 'testing')
  assert.deepEqual(confirmed(), events)
  logs.length = 0
  events = early
  assert.equal((await run()).status, 'testing')
  assert.deepEqual(confirmed(), early)
  assert.doesNotMatch(logs.join(' '), /play_commit|play_wear|play_phone/)
  logs.length = 0
  exitCode = 1
  await assert.rejects(run(), /Play delivery failed/)
  assert.deepEqual(confirmed(), early.slice(0, -1))
})

test('private Play updates require the approved receipt and never fall back to another identity', async t => {
  const { env, tools, run, phases } = fixture(t)
  const logs = []
  t.mock.method(console, 'log', line => logs.push(line))
  tools.plan = () => ({ delivery: 'review', autoPublish: false, initial: false })
  Object.assign(env, { PLAY_FIRST_UPLOAD_URL: 'https://example.org/', PLAY_UPDATE_TOKEN: 'update',
    PLAY_FIRST_UPLOAD_TOKEN: 'first', PLAY_MANAGED_PUBLISHING: 'true' })
  let response = { status: 'submitted' }
  tools.updatePlay = async (_, mode, secrets) => {
    assert.equal(mode.initial, false)
    assert.deepEqual(Object.keys(secrets).sort(), ['PLAY_FIRST_UPLOAD_URL', 'PLAY_UPDATE_APPROVAL', 'PLAY_UPDATE_TOKEN', 'RUNNER_TEMP'])
    phases.push('update')
    return response
  }
  assert.deepEqual(await run(), { delivery:'review', status:'submitted', firstUploaded:true })
  assert.deepEqual(phases, ['firebase','stage','package_app','verify','seal','verify','approve-play-update','update'])
  assert.match(logs.join(' '), /Richiesta al portale.*Autorizzazione ricevuta.*Ricevuta Google Play verificata/)
  assert.doesNotMatch(logs.join(' '), /Primo caricamento|Chrome|google-services|example.org/)
  logs.length = 0
  response = { status: 'testing' }
  await assert.rejects(run(), /Missing upload receipt/)
  response = { issue: 'prepare_listing' }
  assert.equal((await run()).issue, 'prepare_listing')
  delete env.PLAY_FIRST_UPLOAD_URL
  await assert.rejects(run(), /Missing store credentials/)
  assert.doesNotMatch(logs.join(' '), /Ricevuta Google Play verificata/)
  assert.ok(!phases.includes('submit_app'))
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
  const logs = []
  t.mock.method(console, 'log', line => logs.push(line))
  for (const receipt of [{ appleId: '12345' }, { appleId: '67890', firstUploaded: true }]) {
    writeFileSync(join(env.RUNNER_TEMP, 'studio-apple.json'), JSON.stringify(receipt))
    await assert.rejects(run(), /Missing upload receipt/)
    assert.doesNotMatch(logs.join(' '), /Ricevuta Apple verificata/)
    phases.length = 0
  }
  writeFileSync(join(env.RUNNER_TEMP, 'studio-apple.json'), JSON.stringify({ appleId: '12345', firstUploaded: true }))
  assert.equal((await run()).status, 'testing')
  assert.match(logs.join(' '), /Ricevuta Apple verificata/)
  assert.doesNotMatch(logs.join(' '), /12345|67890|profile-only|org\.example/)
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

test('a draft-only first upload cannot publish and never relaxes checks on subsequent reviews', async t => {
  const { env, tools, run } = fixture(t)
  Object.assign(env, { PLAY_FIRST_UPLOAD_URL:'https://example.org/', PLAY_FIRST_UPLOAD_TOKEN:'first', PLAY_FIRST_DRAFT_ONLY:'true' })
  tools.firstPlay = async () => ({ issue:'prepare_listing', firstUploaded:true })
  assert.deepEqual(await run(), { delivery:'review', issue:'prepare_listing', firstUploaded:true })
  tools.firstPlay = async () => ({ status:'submitted', firstUploaded:true })
  assert.equal((await run()).issue, 'first_upload')
  tools.plan = () => ({ delivery:'review', autoPublish:false, initial:false })
  assert.equal((await run()).issue, 'configure_delivery')
  tools.plan = () => ({ delivery:'review', autoPublish:true, initial:true })
  env.MOBILE_AUTO_PUBLISH = 'true'
  env.PLAY_MANAGED_PUBLISHING = 'false'
  assert.equal((await run()).issue, 'configure_delivery')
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
    const allowed = send && delivery === 'review' && (env.APPLE_DEMO_BUNDLE === cfg.bundle || cfg.bundle === 'it.easytrainer.brand')
    for (const name of ['APPLE_DEMO_BUNDLE', 'APPLE_DEMO_USER', 'APPLE_DEMO_PASSWORD', 'APPLE_REVIEW_NOTES'])
      assert.equal(options.env[name], allowed ? env[name] : undefined)
  }
  writeFileSync(join(env.RUNNER_TEMP, 'studio-apple.json'), JSON.stringify({ appleId: '12345', firstUploaded: true }))
  for (const target of [undefined, 'org.example.different', cfg.bundle]) {
    env.APPLE_DEMO_BUNDLE = target
    assert.equal((await run()).status, 'submitted')
  }
  cfg.bundle = 'it.easytrainer.brand'
  await assert.rejects(run(), /Missing shared/)
  env.APPLE_DEMO_BUNDLE = 'it.easytrainer.mobile'
  assert.equal((await run()).status, 'submitted')
  cfg.bundle = 'it.easytrainer.brand.widgets'
  assert.equal((await run()).status, 'submitted')
  delivery = 'internal'
  assert.equal((await run()).status, 'testing')
  assert.equal(reviews, 6)
})

// The exported runner has only five public files. Exercise the private
// preflight-to-portal contract too when both halves are checked out together.
const preflight = new URL('../../scripts/mobile/play-preflight.mjs', import.meta.url)
if (existsSync(preflight)) test('explicit Play review binds drafts and rechecks managed updates before Fastlane', async t => {
  const { plan } = await import('../../scripts/mobile/release.mjs')
  const { env, cfg, tools, phases } = fixture(t)
  tools.plan = plan
  Object.assign(env, { MOBILE_DELIVERY: 'play_explicit_review', MOBILE_AUTO_PUBLISH: 'false',
    PLAY_FIRST_DRAFT_ONLY: 'true', PLAY_MANAGED_PUBLISHING: 'true', PLAY_FIRST_UPLOAD_URL: 'https://example.org/',
    PLAY_FIRST_UPLOAD_TOKEN: 'dummy', MOBILE_FIRST_PLAY_ENABLED: 'true', MOBILE_PHASE: 'package' })
  Object.assign(cfg, { delivery: 'review', autoPublish: false, firstRelease: true, firstUploaded: false })
  const snapshot = join(env.RUNNER_TEMP, 'studio-release.json')
  const frozen = join(env.RUNNER_TEMP, 'studio-package.json')
  const packaged = { delivery: 'review', status: 'packaged', autoPublish: false }
  writeFileSync(snapshot, JSON.stringify(cfg))
  await assert.rejects(build(env, tools), /Missing Play preflight/)
  env.MOBILE_PLAY_CHECKED = 'true'
  assert.deepEqual(await build(env, tools), packaged)
  assert.deepEqual(JSON.parse(readFileSync(frozen)), { ...packaged, draftOnly: true })
  phases.length = 0
  const send = { ...env, MOBILE_PHASE: 'submit' }
  tools.firstPlay = async () => { phases.push('first'); return { firstUploaded: true, issue: 'prepare_listing' } }
  await assert.rejects(submit({ ...send, MOBILE_DELIVERY: 'review', PLAY_FIRST_DRAFT_ONLY: 'false' }, tools), /Drafts only/)
  await assert.rejects(submit({ ...send, PLAY_MANAGED_PUBLISHING: 'false', PLAY_FIRST_DRAFT_ONLY: 'false' }, tools), /Drafts only/)
  await assert.rejects(submit({ ...send, PLAY_FIRST_DRAFT_ONLY: 'false' }, tools), /Drafts only/)
  await assert.rejects(submit({ ...send, PLAY_FIRST_DRAFT_ONLY: undefined }, tools), /authorization/)
  assert.deepEqual(phases, [])
  assert.deepEqual(await submit(send, tools), { delivery: 'review', issue: 'prepare_listing', firstUploaded: true })
  assert.deepEqual(phases, ['verify', 'approve-play-first', 'first'])

  phases.length = 0
  delete env.MOBILE_PLAY_CHECKED
  cfg.firstUploaded = true
  writeFileSync(snapshot, JSON.stringify(cfg))
  assert.equal((await build(env, tools)).issue, 'configure_delivery')
  assert.deepEqual(phases, [])
  cfg.firstRelease = false
  writeFileSync(snapshot, JSON.stringify(cfg))
  assert.deepEqual(await build(env, tools), packaged)
  assert.deepEqual(JSON.parse(readFileSync(frozen)), packaged)
  assert.deepEqual(phases, ['firebase', 'stage', 'package_app', 'verify', 'seal'])
  phases.length = 0
  for (const patch of [{ MOBILE_AUTO_PUBLISH: 'true' }, { PLAY_MANAGED_PUBLISHING: 'false' },
    { MOBILE_DELIVERY: 'artifact' }])
    await assert.rejects(submit({ ...send, ...patch }, tools), /authorization/)
  for (const patch of [{ delivery: undefined }, { firstRelease: true }, { autoPublish: true }]) {
    writeFileSync(snapshot, JSON.stringify({ ...cfg, ...patch }))
    await assert.rejects(submit(send, tools), /authorization/)
  }
  writeFileSync(snapshot, JSON.stringify(cfg))
  assert.deepEqual(phases, [])
  const exec = tools.exec
  tools.exec = (cmd, args, options) => {
    exec(cmd, args, options)
    assert.deepEqual(args, ['exec', 'fastlane', 'android', 'submit_app'])
    assert.equal(options.env.MOBILE_DELIVERY, 'review')
    assert.equal(options.env.MOBILE_AUTO_PUBLISH, 'false')
    assert.equal(options.env.PLAY_MANAGED_PUBLISHING, 'true')
    writeFileSync(join(env.RUNNER_TEMP, 'studio-play.json'), JSON.stringify({ status: 'submitted' }))
  }
  const verify = tools.release
  tools.release = async () => { throw Error('cancelled') }
  await assert.rejects(submit(send, tools), /cancelled/)
  assert.deepEqual(phases, [])
  tools.release = verify
  assert.deepEqual(await submit(send, tools), { delivery: 'review', status: 'submitted', firstUploaded: true })
  assert.deepEqual(phases, ['verify', 'submit_app'])
})

if (existsSync(preflight)) test('one environment supports sealed first Play reviews and managed updates with isolated credentials', async t => {
  const { plan } = await import('../../scripts/mobile/release.mjs')
  const { firstPlay } = await import('../../scripts/mobile/delivery.mjs')
  const { env, cfg, tools, phases } = fixture(t)
  const logs = []
  t.mock.method(console, 'log', line => logs.push(line))
  tools.plan = plan
  Object.assign(env, { MOBILE_DELIVERY: 'play_explicit_review', MOBILE_AUTO_PUBLISH: 'false',
    PLAY_FIRST_DRAFT_ONLY: 'false', PLAY_MANAGED_PUBLISHING: 'true', PLAY_FIRST_UPLOAD_URL: 'https://example.org/',
    PLAY_FIRST_UPLOAD_TOKEN: 'dummy', MOBILE_FIRST_PLAY_ENABLED: 'true', MOBILE_PHASE: 'package',
    PLAY_FIRST_SESSION_TOKEN: 'private-session', ASC_KEY_BASE64: 'private-key' })
  Object.assign(cfg, { id: 'private-id', name: 'Private brand', version: '1.0.0', build: 14,
    delivery: 'review', autoPublish: false, firstRelease: true, firstUploaded: false })
  const snapshot = join(env.RUNNER_TEMP, 'studio-release.json')
  const frozen = join(env.RUNNER_TEMP, 'studio-package.json')
  const packaged = { delivery: 'review', status: 'packaged', autoPublish: false }
  writeFileSync(snapshot, JSON.stringify(cfg))
  await assert.rejects(build(env, tools), /Missing Play preflight/)
  env.MOBILE_PLAY_CHECKED = 'true'
  assert.deepEqual(await build(env, tools), packaged)
  const sealed = JSON.parse(readFileSync(frozen))
  assert.deepEqual(sealed, { ...packaged, draftOnly: false })
  const send = { ...env, MOBILE_PHASE: 'submit' }
  phases.length = 0
  for (const patch of [{ MOBILE_DELIVERY: 'review', PLAY_MANAGED_PUBLISHING: 'true' },
    { MOBILE_AUTO_PUBLISH: 'true' }, { PLAY_FIRST_DRAFT_ONLY: 'true' }, { PLAY_FIRST_DRAFT_ONLY: undefined }])
    await assert.rejects(submit({ ...send, ...patch }, tools), /authorization/)
  writeFileSync(frozen, JSON.stringify(packaged))
  await assert.rejects(submit(send, tools), /authorization/)
  writeFileSync(frozen, JSON.stringify(sealed))
  assert.deepEqual(phases, [])
  const received = []
  tools.firstPlay = (config, mode, settings) => {
    received.push(settings)
    return firstPlay(config, mode, settings, async (url, opts) => {
      phases.push(opts.method, opts.headers['X-Easytrainer-Submit-Review'])
      return Response.json({ id: cfg.id, bundle: cfg.bundle, build: cfg.build, wearBuild: cfg.build + 1000000000,
        status: 'submitted', step: 'verify', completed: ['phone', 'wear_bundle', 'phone_overview', 'wear_overview', 'verify'] },
      { headers: { 'x-easytrainer-play': '1' } })
    }, env.RUNNER_TEMP)
  }
  assert.deepEqual(await submit(send, tools), { delivery: 'review', status: 'submitted', firstUploaded: true })
  assert.deepEqual(phases, ['verify', 'approve-play-first', 'POST', '1'])
  assert.deepEqual(received, [{ RUNNER_TEMP: env.RUNNER_TEMP, PLAY_FIRST_UPLOAD_URL: env.PLAY_FIRST_UPLOAD_URL,
    PLAY_FIRST_UPLOAD_TOKEN: env.PLAY_FIRST_UPLOAD_TOKEN, PLAY_FIRST_APPROVAL: 'google-services.json', MOBILE_DELIVERY: env.MOBILE_DELIVERY,
    MOBILE_AUTO_PUBLISH: 'false', PLAY_FIRST_DRAFT_ONLY: 'false' }])
  phases.length = 0
  writeFileSync(snapshot, JSON.stringify({ ...cfg, firstUploaded: true, playRebuild: true }))
  assert.throws(() => legacyPlay({ ...env, RELEASE_ID: cfg.id }), /Missing Play preflight/)
  assert.deepEqual(await submit(send, tools), { delivery: 'review', status: 'submitted', firstUploaded: true })
  assert.deepEqual(phases, ['verify', 'approve-play-rebuild', 'approve-play-first', 'POST', '1'])
  assert.ok(received.pop().PLAY_REBUILD_APPROVAL)
  tools.firstPlay = async () => ({ retryResume: true })
  await assert.rejects(submit(send, tools), /verify the saved drafts/)
  // The same protected settings must route the next published app through
  // Fastlane, without a Chrome preflight or a second call to the connector.
  phases.length = 0
  delete env.MOBILE_PLAY_CHECKED
  writeFileSync(snapshot, JSON.stringify({ ...cfg, firstRelease: false, firstUploaded: true, build: 15 }))
  assert.deepEqual(await build(env, tools), packaged)
  await assert.rejects(submit({ ...send, PLAY_MANAGED_PUBLISHING: 'false' }, tools), /authorization/)
  writeFileSync(join(env.RUNNER_TEMP, 'studio-play.json'), JSON.stringify({ status: 'submitted' }))
  assert.deepEqual(await submit(send, tools), { delivery: 'review', status: 'submitted', firstUploaded: true })
  assert.deepEqual(phases, ['firebase', 'stage', 'package_app', 'verify', 'seal', 'verify', 'submit_app'])
  assert.equal(received.length, 1)
  for (const value of [cfg.id, cfg.name, cfg.bundle, env.RUNNER_TEMP, env.PLAY_FIRST_UPLOAD_TOKEN, 'private-'])
    assert.ok(!logs.join(' ').includes(value))
})

if (existsSync(preflight)) test('missing session credential reports play_session once without a package or upload', async t => {
  const { playPreflight } = await import(preflight)
  const { release } = await import('../../scripts/mobile/release.mjs')
  const dir = directory(t)
  const cfg = { id: '39a29746-6a61-4624-b603-443bbd61cc37', platform: 'android', name: 'Test',
    bundle: 'org.example.phone', version: '1.0.0', build: 14, origin: 'https://app.example.org/',
    firstRelease: true, firstUploaded: false, delivery: 'internal' }
  const common = { RUNNER_TEMP: dir, MOBILE_PUBLIC_RUNNER: 'true', PLATFORM: 'android', RELEASE_ID: cfg.id, MOBILE_PHASE: 'package' }
  const config = join(dir, 'studio-release.json')
  const result = join(dir, 'studio-result.json')
  const output = join(dir, 'github-output')
  writeFileSync(config, JSON.stringify(cfg))
  let requests = 0
  await playPreflight({ ...common, MOBILE_FIRST_PLAY_ENABLED: 'true', MOBILE_DELIVERY: 'internal',
    GITHUB_OUTPUT: output, PLAY_FIRST_UPLOAD_URL: 'https://example.org/' }, {
    log() {}, request() { requests++ },
  })
  assert.equal(requests, 0)
  assert.equal(readFileSync(output, 'utf8'), 'blocked=true\n')
  const blocked = { delivery: 'internal', issue: 'play_session' }
  assert.deepEqual(JSON.parse(readFileSync(result)), blocked)
  const env = { ...common, MOBILE_API_URL: cfg.origin, MOBILE_CI_TOKEN: 'a'.repeat(32), GITHUB_REPOSITORY: 'owner/public',
    GITHUB_RUN_ID: '99', JOB_STATUS: 'success', MOBILE_PLAY_BLOCKED: 'true' }
  const statuses = []
  const finish = patch => release('finish', { ...env, ...patch }, async (_, options) => {
    statuses.push(JSON.parse(options.body))
    return Response.json({ ok: true })
  })
  await finish()
  assert.deepEqual(statuses, [{ id: cfg.id, runUrl: 'https://github.com/owner/public/actions/runs/99',
    status: 'action', issue: 'play_session', delivery: 'internal' }])
  for (const patch of [{ MOBILE_PHASE: 'submit' }, { PLATFORM: 'ios' }, { MOBILE_PLAY_BLOCKED: '' }])
    await assert.rejects(finish(patch), /Invalid Play session/)
  for (const patch of [{ firstUploaded: true }, { firstRelease: false }, { id: 'other' }, { delivery: 'review' }]) {
    writeFileSync(config, JSON.stringify({ ...cfg, ...patch }))
    await assert.rejects(finish(), /Invalid Play session/)
  }
  writeFileSync(config, JSON.stringify(cfg))
  for (const patch of [{ issue: 'first_upload' }, { delivery: 'artifact' }, { firstUploaded: true }, { status: 'packaged' }]) {
    writeFileSync(result, JSON.stringify({ ...blocked, ...patch }))
    await assert.rejects(finish(), /Invalid Play session/)
  }
  assert.equal(statuses.length, 1)
  assert.ok(!existsSync(join(dir, 'sealed')))
})

test('Actions checks Play after claim, reports a block before failing, and isolates the credentials', () => {
  const text = readFileSync(new URL('../../.github/workflows/mobile-release.yml', import.meta.url), 'utf8')
  const [pack, send] = text.split('\n  submit:\n')
  const steps = pack.split(/^      - /m)
  const index = id => steps.findIndex(step => step.includes('id: ' + id + '\n'))
  const route = steps[index('play_delivery')]
  const check = steps[index('play_preflight')]
  const stop = steps[index('play_suspended')]
  assert.ok(index('claim') > 0 && index('claim') < index('play_delivery') &&
    index('play_delivery') < index('play_preflight') && index('play_preflight') < index('play_suspended'))
  assert.match(route, /if: inputs.platform == 'android'/)
  assert.match(route, /build.mjs play-delivery/)
  for (const step of [route, steps[index('build')], send])
    assert.match(step, /PLAY_PACKAGE_PREFIX: .*vars.PLAY_PACKAGE_PREFIX/)
  assert.doesNotMatch(route, /MOBILE_CI_TOKEN|PLAY_FIRST_SESSION_TOKEN|PLAY_UPDATE_TOKEN|MOBILE_ARTIFACT_KEY|MOBILE_SIGNING_BUNDLE/)
  for (const marker of ['ruby/setup-ruby@', 'actions/setup-java@', 'apt-get install', 'bundle install', 'id: build', 'id: handoff'])
    assert.ok(steps.findIndex(step => step.includes(marker)) > index('play_suspended'))
  assert.match(check, /if: inputs.platform == 'android' && steps.play_delivery.outputs.session == 'true'/)
  assert.match(check, /node scripts\/mobile\/play-preflight.mjs/)
  assert.match(check, /build.mjs" legacy-play/)
  assert.match(check, /PLAY_FIRST_SESSION_TOKEN: .*secrets.PLAY_FIRST_SESSION_TOKEN/)
  assert.match(check, /PLAY_FIRST_UPLOAD_URL: .*secrets.PLAY_FIRST_UPLOAD_URL/)
  for (const key of ['MOBILE_FIRST_PLAY_ENABLED', 'MOBILE_DELIVERY', 'PLAY_FIRST_DRAFT_ONLY', 'MOBILE_AUTO_PUBLISH', 'MOBILE_ISOLATE_BUNDLES',
    'MOBILE_SIGNING_BUNDLE', 'PLAY_MANAGED_PUBLISHING']) {
    const config = step => step.split('\n').find(line => line.trim().startsWith(key + ':'))
    assert.ok(config(check))
    assert.equal(config(check), config(steps[index('build')]))
    if (['MOBILE_FIRST_PLAY_ENABLED', 'MOBILE_DELIVERY', 'PLAY_FIRST_DRAFT_ONLY'].includes(key))
      assert.equal(config(route), config(check))
  }
  assert.doesNotMatch(check, /MOBILE_CI_TOKEN|MOBILE_ARTIFACT_KEY|ANDROID_|APPLE_|MATCH_|IOS_|GOOGLE_SERVICES|PLAY_SERVICE_ACCOUNT/)
  assert.doesNotMatch(pack, /PLAY_FIRST_UPLOAD_TOKEN:|\$\{\{ secrets\.PLAY_FIRST_UPLOAD_TOKEN \}\}/)
  assert.doesNotMatch(steps[index('build')], /PLAY_FIRST_SESSION_TOKEN/)
  assert.match(send, /PLAY_FIRST_UPLOAD_TOKEN: .*secrets.PLAY_FIRST_UPLOAD_TOKEN/)
  assert.doesNotMatch(send, /PLAY_FIRST_SESSION_TOKEN|play-preflight/)
  assert.match(stop, /if: steps.play_preflight.outputs.blocked == 'true'/)
  assert.match(stop, /JOB_STATUS: .*job.status/)
  assert.match(stop, /MOBILE_PLAY_BLOCKED: .*steps.play_preflight.outputs.blocked/)
  assert.match(stop, /release.mjs finish\s+echo '::error::[^']+'\s+exit 1/)
  assert.match(steps[index('build')], /if: steps.play_preflight.outputs.blocked != 'true'/)
  assert.ok(index('stored') > index('handoff'))
  assert.match(steps[index('stored')], /if: steps.build.outputs.sealed == 'true'/)
  assert.match(steps[index('stored')], /steps.handoff.outcome == 'success' && steps.handoff.outputs.artifact-id != ''/)
  assert.match(steps[index('stored')], /test "\$SAVED" = true\s+echo 'Salvataggio completato/)
  assert.match(steps.at(-1), /steps.play_preflight.outcome != 'success' \|\| steps.play_preflight.outputs.blocked != 'true'/)
  assert.match(send, /if: needs.build.outputs.submit == 'true' && needs.build.outputs.artifact != ''/)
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
  assert.match(send, /if: steps.first_play.outputs.enabled == 'true'/)
  assert.match(send, /npm ci --omit=dev --ignore-scripts/)
  assert.match(send, /sha256sum --check --status/)
  assert.match(send, /xvfb-run -a node/)
  assert.doesNotMatch(pack, /xvfb-run|bundletool-all/)
  assert.match(send, /actions\/download-artifact@\w+/)
  assert.match(send, /artifact-ids: .*needs.build.outputs.artifact/)
  assert.doesNotMatch(send, /IOS_DISTRIBUTION|IOS_PROFILE_KEY|ANDROID_KEYSTORE|MATCH_PASSWORD|setup-java|build.mjs" package/)
  assert.doesNotMatch(text, /node --test|_test\.rb|npm (test|run test)|vitest/)
})
