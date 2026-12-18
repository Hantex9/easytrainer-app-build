// Shared release driver. A public run may expose step names but never receives
// build output, package names, source paths, metadata or signing files as logs.
import { execFileSync, spawn } from 'node:child_process'
import { readFileSync, writeFileSync, appendFileSync, lstatSync } from 'node:fs'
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

// Restrict a shared Play account to whole package segments. Check the
// original claim and the restored snapshot against the current environment.
function checkPlayPackage(cfg, env) {
  const prefix = env.PLAY_PACKAGE_PREFIX
  if (cfg.platform !== 'android' || prefix === undefined || prefix === '') return
  if (typeof prefix !== 'string' || !/^[a-z][a-z0-9]*(\.[a-z][a-z0-9]*)+$/.test(prefix) ||
      typeof cfg.bundle !== 'string' || !/^[a-z][a-z0-9]*(\.[a-z][a-z0-9]*){2,}$/.test(cfg.bundle) ||
      !cfg.bundle.startsWith(prefix + '.')) {
    console.log('::error::Il pacchetto Android non rientra nel prefisso autorizzato per Google Play.')
    throw Error('Unauthorized Play package.')
  }
}

function replacement(cfg) {
  return cfg.platform === 'android' && cfg.delivery === 'review' && cfg.firstUploaded === true &&
    cfg.playRebuild === undefined && typeof cfg.firstRelease === 'boolean' &&
    Number.isInteger(cfg.replacePlayBuild) && cfg.replacePlayBuild > 0 &&
    Number.isInteger(cfg.build) && cfg.build > cfg.replacePlayBuild && cfg.build < 1000000000
}

// Read the claimed snapshot without store credentials. Only the boolean
// deciding whether to start the session step may leave this process.
function playDelivery(env) {
  const cfg = JSON.parse(readFileSync(join(env.RUNNER_TEMP, 'studio-release.json')))
  if (cfg.platform !== 'android' || !env.RELEASE_ID || cfg.id !== env.RELEASE_ID) throw Error('Invalid release.')
  checkPlayPackage(cfg, env)
  const explicitPlay = env.MOBILE_DELIVERY === 'play_explicit_review'
  const delivery = cfg.delivery || (explicitPlay ? 'artifact' : env.MOBILE_DELIVERY || 'artifact')
  if (cfg.replacePlayBuild !== undefined) {
    if (!replacement(cfg) || (cfg.firstRelease && (!explicitPlay || env.PLAY_FIRST_DRAFT_ONLY !== 'false' || cfg.autoPublish !== false)))
      throw Error('Invalid Play replacement.')
    return 'update'
  }
  if (delivery === 'artifact') return 'artifact'
  if (explicitPlay) {
    // The protected plan checks the publishing settings again in both jobs.
    if (cfg.delivery !== 'review' || cfg.autoPublish !== false) throw Error('Invalid Play request.')
    if (cfg.firstRelease === false && cfg.firstUploaded === true) return 'update'
    if (cfg.firstRelease !== true || (cfg.firstUploaded !== false && !(cfg.playRebuild === true && cfg.firstUploaded === true && cfg.build > 1)) || !['true', 'false'].includes(env.PLAY_FIRST_DRAFT_ONLY))
      throw Error('Invalid Play release state.')
  } else if (cfg.firstRelease === false || cfg.firstUploaded === true) return 'update'
  if (env.PLAY_FIRST_DRAFT_ONLY === 'true' && cfg.autoPublish) throw Error('Drafts only.')
  return env.MOBILE_FIRST_PLAY_ENABLED === 'true' ? 'first' : 'manual'
}

// An older protected revision cannot report a session block. Refuse an
// automatic first upload before signing, leaving other deliveries available.
export function legacyPlay(env) {
  if (playDelivery(env) === 'first') throw Error('Missing Play preflight.')
}

// Never parse Fastlane's stdout/stderr. FD 3 carries only the start of each
// known operation. A missing or malformed event cannot authorize delivery.
function playLane(args, env, { playLabel, spawn: launch = spawn }) {
  const steps = ['play_fastlane', 'play_verify', 'play_oauth', 'play_tracks',
    ...(env.MOBILE_DELIVERY === 'review' ? ['play_listing'] : []),
    'play_phone', 'play_wear', 'play_validate', 'play_commit']
  return new Promise((resolve, reject) => {
    const child = launch('bundle', args, {
      stdio: ['ignore', 'ignore', 'ignore', 'pipe'], env: { ...env, FASTLANE_PLAY_PROGRESS: '1' },
    })
    let tail = '', count = 0, index = 0
    const complete = () => {
      if (index) console.log('Completato · Play · ' + playLabel(steps[index - 1]))
    }
    child.stdio[3].on('data', chunk => {
      count += chunk.length
      if (count > 4096) return
      const lines = (tail + chunk.toString('utf8')).split('\n')
      tail = lines.pop()
      for (const line of lines) {
        const step = steps[index]
        if (!step || line !== JSON.stringify({ step })) continue
        complete()
        console.log('In corso · Play · ' + playLabel(step))
        index++
      }
    })
    const fail = () => reject(Error('Play delivery failed.'))
    child.stdio[3].on('error', () => { count = Infinity })
    child.once('error', fail)
    child.once('close', code => {
      if (code !== 0) return fail()
      // Reusing an already committed release can stop after checking tracks.
      // Only a matching store receipt confirms the last step.
      resolve(() => {
        if (index === steps.length || steps[index - 1] === 'play_tracks') complete()
      })
    })
  })
}

function driver(env, tools, frozen) {
  const { plan, exec = execFileSync } = tools
  const dir = env.RUNNER_TEMP
  const cfg = JSON.parse(readFileSync(join(dir, 'studio-release.json')))
  checkPlayPackage(cfg, env)
  if (frozen && env.MOBILE_DELIVERY === 'play_explicit_review' && cfg.delivery !== 'review')
    return { error: { issue: 'configure_delivery' } }
  const mode = plan(frozen ? { ...cfg, delivery: frozen.delivery } : cfg, env)
  if (mode.issue) return { error: mode }
  const { delivery, autoPublish } = mode
  const { bundle, platform } = cfg
  const result = { delivery }
  const android = platform === 'android'
  const action = issue => ({ ...result, issue })
  // An already submitted first release uses the API, with the original
  // standard publishing policy. Drafts still go through the first-upload job.
  if (mode.firstPlayReplacement && (!replacement(cfg) || !cfg.firstRelease || env.MOBILE_DELIVERY !== 'play_explicit_review' ||
      env.PLAY_FIRST_DRAFT_ONLY !== 'false' || env.MOBILE_AUTO_PUBLISH !== 'false' || autoPublish !== false || cfg.autoPublish !== false))
    return { error: action('configure_delivery') }
  if (cfg.replacePlayBuild !== undefined && (!replacement(cfg) || mode.initial !== false || delivery !== 'review' ||
      env.PLAY_UPDATE_TOKEN || (cfg.firstRelease && mode.firstPlayReplacement !== true)))
    return { error: action('configure_delivery') }
  const firstReview = android && mode.initial === true && delivery === 'review' &&
    env.MOBILE_DELIVERY === 'play_explicit_review' && env.PLAY_FIRST_DRAFT_ONLY === 'false'
  const need = (...keys) => keys.some(k => !env[k])
  if (autoPublish && (delivery !== 'review' || env.MOBILE_AUTO_PUBLISH !== 'true') ||
      firstReview && (autoPublish !== false || env.MOBILE_AUTO_PUBLISH !== 'false'))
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
    const config = { ...secrets, BUNDLE: bundle, MOBILE_DELIVERY: delivery, MOBILE_AUTO_PUBLISH: String(autoPublish) }
    const args = ['fastlane', platform, name]
    // Older pinned delivery tools do not export the public progress labels.
    if (android && name === 'submit_app' && tools.playLabel)
      return playLane(['exec', ...args], { ...scoped(env), ...config }, tools)
    run(args, config)
  }
  return { dir, cfg, mode, result, android, firstReview, need, action, run, lane }
}

async function archive(cfg, env, tools, outcome) {
  // A separate private draft is an optional convenience for operators. The
  // encrypted, short-lived Actions handoff remains available independently.
  if (env.MOBILE_ARCHIVE_REPOSITORY || env.MOBILE_ARCHIVE_TOKEN) {
    try {
      if (!env.MOBILE_ARCHIVE_REPOSITORY || !env.MOBILE_ARCHIVE_TOKEN) throw Error()
      console.log('Salvataggio della copia privata dei pacchetti in corso.')
      await tools.privateArchive(cfg, env)
      console.log('Copia privata dei pacchetti salvata.')
    } catch { return { ...outcome, status: undefined, issue: 'private_archive' } }
  }
  return outcome
}

export async function build(env, tools) {
  console.log('Verifica del canale autorizzato e della configurazione di firma in corso.')
  const { release } = tools
  const { error, dir, cfg, mode, result, android, firstReview, need, action, run, lane } = driver(env, tools)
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
  if (env.MOBILE_PHASE === 'package' && android && initial && delivery !== 'artifact' && !firstPlayPending &&
      env.MOBILE_PLAY_CHECKED !== 'true') throw Error('Missing Play preflight.')
  const drafts = android && initial && env.PLAY_FIRST_DRAFT_ONLY === 'true'
  if (drafts && autoPublish) return action('configure_delivery')
  if (android && delivery === 'review' && !firstPlayPending && !drafts && !firstReview && !mode.firstPlayReplacement &&
      env.PLAY_MANAGED_PUBLISHING !== (autoPublish ? 'false' : 'true'))
    return action('configure_delivery')

  console.log('Canale autorizzato e impostazioni di firma controllati.')
  const client = {}
  if (android) {
    console.log('Recupero della configurazione Firebase per Android.')
    try { client.STUDIO_GOOGLE_SERVICES = await release('firebase', env) }
    catch { return action('configure_push') }
    console.log('Configurazione Firebase verificata.')
  }
  console.log(android ? 'Preparazione dei progetti Android e Wear OS.' :
    'Preparazione dei progetti iPhone, Apple Watch e widget.')
  run(['node', 'scripts/prepare-studio-app.mjs', join(dir, 'studio-release.json'), join(dir, 'studio')], client)
  console.log('Preparazione dei progetti nativi completata.')
  if (!android && initial && !cfg.applePrepared && delivery !== 'artifact' && env.MOBILE_APPLE_BOOTSTRAP === 'true') {
    await release('verify', env)
    const session = ['PRODUCE_USERNAME', 'FASTLANE_SESSION', 'FASTLANE_PASSWORD', 'FASTLANE_ITC_TEAM_ID']
    if (need(...session)) return action('apple_session')
    if (need('MATCH_BOOTSTRAP_AUTHORIZATION')) return action('configure_signing')
    console.log('Preparazione degli identificatori Apple e dei profili di distribuzione.')
    try {
      lane('provision', [...signing.ios, ...session, 'MATCH_BOOTSTRAP_AUTHORIZATION', 'MOBILE_APPLE_BOOTSTRAP', 'APPLE_SHARED_METADATA'])
      const apple = JSON.parse(readFileSync(join(dir, 'studio-provision.json')))
      result.appleId = apple.appleId
      if (apple.issue) return action(apple.issue)
      console.log('Preparazione Apple completata.')
    } catch { return action('apple_session') }
  }
  console.log(android ? 'Compilazione e firma dei due pacchetti Android e Wear OS.' :
    'Compilazione e firma del pacchetto iOS con Apple Watch e widget.')
  lane('package_app', credentials)
  for (const name of android ? ['phone.aab', 'wear.aab'] : ['phone.ipa']) {
    const file = lstatSync(join(dir, 'output', name), { throwIfNoEntry: false })
    if (!file?.isFile() || !file.size) throw Error('Missing native package.')
  }
  console.log('Compilazione e firma completate. Verifica della richiesta originale in corso.')
  await release('verify', env)
  console.log('Richiesta verificata. Cifratura dei pacchetti in corso.')

  const submit = delivery !== 'artifact' && !firstPlayPending
  const outcome = submit ? { ...result, status: 'packaged', autoPublish } :
    delivery === 'artifact' ? { ...result, status: 'built' } : action('first_upload')
  // Bind the first operation to this authenticated handoff. A change to
  // either setting cannot turn a draft or an old package into a submission.
  const handoff = submit && (drafts || firstReview) ? { ...outcome, draftOnly: drafts } : outcome
  await tools.seal(env, handoff)
  appendFileSync(env.GITHUB_OUTPUT, 'sealed=true\n')
  console.log('Cifratura completata. I pacchetti sono pronti per il salvataggio in GitHub Actions.')
  if (delivery === 'artifact') console.log('Preparazione dei pacchetti completata. Nessun invio agli store richiesto.')
  else if (firstPlayPending) console.log('Pacchetti Android e Wear OS preparati per il primo caricamento manuale su Play Console.')
  return submit ? outcome : archive(cfg, env, tools, outcome)
}

export async function submit(env, tools) {
  console.log('Controllo delle autorizzazioni per i pacchetti già firmati.')
  const frozen = JSON.parse(readFileSync(join(env.RUNNER_TEMP, 'studio-package.json')))
  const { error, dir, cfg, mode, result, android, firstReview, need, action, lane } = driver(env, tools, frozen)
  // Recheck the environment's current permission ceiling. Never promote a
  // restored artifact when someone changes the default channel between jobs.
  if (error || frozen.status !== 'packaged' || !['review', 'internal'].includes(mode.delivery) || mode.delivery !== frozen.delivery
      || mode.autoPublish !== frozen.autoPublish || cfg.delivery && cfg.delivery !== mode.delivery)
    throw Error('Delivery authorization changed.')
  const { delivery, autoPublish, initial } = mode
  const remoteUpdate = android && !initial && !!env.PLAY_UPDATE_TOKEN
  if (!android && need(...apiKey) || android && (initial ? need('PLAY_FIRST_UPLOAD_URL', 'PLAY_FIRST_UPLOAD_TOKEN') :
      remoteUpdate ? need('PLAY_FIRST_UPLOAD_URL') : need('PLAY_SERVICE_ACCOUNT_JSON'))) throw Error('Missing store credentials.')
  const drafts = android && initial && env.PLAY_FIRST_DRAFT_ONLY === 'true'
  if ((frozen.draftOnly === true && !drafts) || (drafts && autoPublish)) throw Error('Drafts only.')
  if ((frozen.draftOnly === false) !== firstReview) throw Error('Delivery authorization changed.')
  if (android && delivery === 'review' && !drafts && !firstReview && !mode.firstPlayReplacement &&
      env.PLAY_MANAGED_PUBLISHING !== (autoPublish ? 'false' : 'true'))
    throw Error('Check Play publishing settings.')
  if (frozen.appleId) result.appleId = frozen.appleId
  await tools.release('verify', env)
  console.log('Richiesta originale e autorizzazioni di invio verificate.')
  const expected = delivery === 'internal' ? 'testing' : 'submitted'
  if (android && initial) {
    console.log('Primo caricamento Android e Wear OS. Attesa della ricevuta per entrambi i pacchetti.')
    let response
    const settings = Object.fromEntries(['RUNNER_TEMP', 'PLAY_FIRST_UPLOAD_URL', 'PLAY_FIRST_UPLOAD_TOKEN',
      'MOBILE_DELIVERY', 'PLAY_FIRST_DRAFT_ONLY', 'MOBILE_AUTO_PUBLISH']
      .map(key => [key, env[key]]))
    if (cfg.playRebuild === true) settings.PLAY_REBUILD_APPROVAL = await tools.release('approve-play-rebuild', env)
    settings.PLAY_FIRST_APPROVAL = await tools.release('approve-play-first', env)
    try { response = await tools.firstPlay(cfg, mode, settings) } catch {
      if (firstReview || drafts) throw Error('Play delivery interrupted. Check the original receipt before retrying.')
      return archive(cfg, env, tools, action('first_upload'))
    }
    if ((firstReview || drafts) && response?.retryResume === true && Object.keys(response).length === 1)
      throw Error('Play delivery interrupted. Retry to verify the saved drafts.')
    // Only the protected connector can confirm a stop before either upload.
    // Fail just this job so a retry can reuse both signed packages.
    if (response?.retrySession === true) {
      console.log('Sessione Play scaduta. Rinnova l’accesso e riprova l’invio dei pacchetti già firmati.')
      throw Error('Play session expired before upload.')
    }
    if ((drafts || firstReview) && response?.retryApproval === true && Object.keys(response).length === 1) {
      console.log('Controlla l’approvazione IARC nel superadmin. Poi riprova l’invio dei pacchetti già firmati senza ricompilare.')
      throw Error('Missing IARC approval before upload.')
    }
    if (response?.firstUploaded === true && response.issue === 'prepare_listing') {
      console.log('Primo caricamento completato per Android e Wear OS. Verifica le bozze in Play Console prima della revisione.')
      return { ...action('prepare_listing'), firstUploaded: true }
    }
    if (drafts || response?.firstUploaded !== true || response.issue || response.status !== expected)
      return archive(cfg, env, tools, action('first_upload'))
    console.log('Ricevuta verificata per Android e Wear OS.')
    return { ...result, status: expected, firstUploaded: true }
  }
  if (remoteUpdate) {
    console.log('Richiesta al portale dell’autorizzazione per l’aggiornamento Android e Wear OS.')
    const approval = await tools.release('approve-play-update', env)
    console.log('Autorizzazione ricevuta. Invio dei due pacchetti al servizio privato per la pubblicazione tramite API Google Play.')
    const response = await tools.updatePlay(cfg, mode, { ...scoped(env, ['PLAY_FIRST_UPLOAD_URL', 'PLAY_UPDATE_TOKEN']),
      PLAY_UPDATE_APPROVAL: approval })
    if (response?.issue === 'prepare_listing') return action('prepare_listing')
    if (response?.issue || response?.status !== expected) throw Error('Missing upload receipt.')
    console.log('Ricevuta Google Play verificata per entrambi i pacchetti.')
    return { ...result, status: expected, firstUploaded: true }
  }
  // The protected iOS environment owns one isolated reviewer studio.
  const shared = /^it\.easytrainer(?:\.[a-z][a-z0-9]*)+$/.test(cfg.bundle) && !/\.(widgets|watchkitapp)$/.test(cfg.bundle)
  if (shared && android && delivery === 'review' &&
      !await tools.playReviewReady(cfg, scoped(env, ['PLAY_FIRST_UPLOAD_URL', 'PLAY_FIRST_UPLOAD_TOKEN'])))
    return action('prepare_listing')
  const demo = !android && delivery === 'review' && (shared || env.APPLE_DEMO_BUNDLE === cfg.bundle)
    ? ['APPLE_DEMO_BUNDLE', 'APPLE_DEMO_USER', 'APPLE_DEMO_PASSWORD', 'APPLE_REVIEW_NOTES'] : []
  if (shared && demo.length && (env.APPLE_DEMO_BUNDLE !== 'it.easytrainer.mobile' || demo.some(key => !env[key]?.trim())))
    throw Error('Missing shared App Review information.')
  console.log(android ? 'Invio dell’aggiornamento Android e Wear OS tramite Fastlane e API Google Play.' :
    delivery === 'internal' ? 'Caricamento della build iOS su TestFlight.' : 'Consegna della build iOS per la revisione Apple.')
  const completed = await lane('submit_app', android ? ['PLAY_SERVICE_ACCOUNT_JSON', 'PLAY_MANAGED_PUBLISHING'] :
    [...apiKey, 'APPLE_SHARED_METADATA', ...demo])
  if (android) {
    const play = JSON.parse(readFileSync(join(dir, 'studio-play.json')))
    if (play.issue === 'review_issue' && cfg.replacePlayBuild) return action(play.issue)
    if (play.issue === 'prepare_listing') return action(play.issue)
    if (play.issue || play.status !== expected) throw Error('Missing upload receipt.')
    completed?.()
  } else {
    const apple = JSON.parse(readFileSync(join(dir, 'studio-apple.json')))
    result.appleId = apple.appleId
    if (apple.issue) return { ...action(apple.issue), firstUploaded: apple.firstUploaded }
    if (apple.firstUploaded !== true || typeof apple.appleId !== 'string' || !/^[1-9]\d{4,15}$/.test(apple.appleId) ||
        frozen.appleId && frozen.appleId !== apple.appleId) throw Error('Missing upload receipt.')
  }
  console.log(android ? 'Ricevuta Google Play verificata.' : 'Ricevuta Apple verificata.')
  return { ...result, status: expected, firstUploaded: true }
}

const cli = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href
if (cli && process.argv[2] === 'play-delivery') {
  try {
    const route = playDelivery(process.env)
    appendFileSync(process.env.GITHUB_OUTPUT, route === 'first' ? 'session=true\n' : 'session=false\n')
    console.log({
      artifact: 'Solo pacchetti firmati. Nessun invio a Google Play e nessun accesso a Chrome.',
      update: 'Aggiornamento tramite API Google Play. Il controllo della sessione Chrome viene saltato.',
      manual: 'Primo caricamento manuale. Il controllo della sessione Chrome viene saltato.',
      first: 'Primo caricamento automatico. Il prossimo passaggio verifica la sessione Play prima della compilazione.',
    }[route])
  } catch {
    console.error('::error::Impossibile identificare la modalità di consegna Android. Compilazione sospesa.')
    process.exitCode = 1
  }
} else if (cli && process.argv[2] === 'legacy-play') {
  try {
    legacyPlay(process.env)
    console.log('Questa consegna non richiede la verifica della sessione Play.')
  } catch {
    console.error('::error::Verifica Play non disponibile in questa revisione. Compilazione sospesa.')
    process.exitCode = 1
  }
} else if (cli) {
  try {
    const load = name => import(pathToFileURL(resolve('scripts/mobile', name + '.mjs')))
    const phase = process.argv[2]
    if (phase !== 'package' && phase !== 'submit') throw Error('Missing phase.')
    const execute = phase === 'package' ? build : submit
    const result = await execute(process.env, { ...await load('release'), ...await load('delivery'), ...await load('transfer') })
    writeFileSync(join(process.env.RUNNER_TEMP, 'studio-result.json'), JSON.stringify(result), { mode: 0o600, flag: 'wx' })
    if (result.status === 'packaged') appendFileSync(process.env.GITHUB_OUTPUT, 'submit=true\n')
    if (result.issue) console.log('::warning::È richiesto un intervento. Controlla il rilascio nel portale.')
    else if (result.status === 'packaged') console.log('Invio previsto dopo il salvataggio e la conferma del portale.')
    else if (result.status === 'testing') console.log('Caricamento confermato per il test interno.')
    else if (result.status === 'submitted') console.log('Invio in revisione confermato. La pubblicazione resta da verificare.')
  } catch {
    console.error('::error::Rilascio interrotto. Verifica il portale e lo store prima di riprovare.')
    process.exitCode = 1
  }
}
