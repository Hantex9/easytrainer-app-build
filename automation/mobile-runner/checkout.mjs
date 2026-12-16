// Only the protected repository configuration can choose the source and branch.
// Git's credential never appears in a URL, a config file or a command argument.
import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

async function sourceRevision(env, sha, request) {
  const origin = new URL(env.MOBILE_API_URL)
  const id = env.RELEASE_ID
  if (origin.protocol !== 'https:' || origin.username || origin.password || origin.search || origin.hash ||
    !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id) || !(env.MOBILE_CI_TOKEN?.length >= 32))
    throw Error('Invalid release service.')
  const runUrl = 'https://github.com/' + env.GITHUB_REPOSITORY + '/actions/runs/' + env.GITHUB_RUN_ID
  const response = await request(origin.href.replace(/\/*$/, '/') + 'api/studio/mobile/source', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(20000),
    headers: { Authorization: 'Bearer ' + env.MOBILE_CI_TOKEN, 'Content-Type': 'application/json' },
    body: JSON.stringify({ id, runUrl, sha }),
  })
  if (!response.ok) throw Error('Unable to verify source revision.')
  const pinned = (await response.json()).sha
  if (typeof pinned !== 'string' || !/^[0-9a-f]{40}$/.test(pinned)) throw Error('Invalid source revision.')
  return pinned
}

export async function checkout(env = process.env, git = execFileSync, request = fetch) {
  const { MOBILE_SOURCE_REPOSITORY: repo, MOBILE_SOURCE_TOKEN: token, MOBILE_SOURCE_BRANCH: branch = 'main' } = env
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || !token || !/^[\w][\w./-]*$/.test(branch) || branch.includes('..')
      || repo.toLowerCase() === env.GITHUB_REPOSITORY.toLowerCase()) throw Error('Invalid source configuration.')
  const cwd = env.GITHUB_WORKSPACE
  const options = { cwd, stdio: 'ignore', env: {
    PATH: env.PATH, HOME: env.HOME, GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader',
    GIT_CONFIG_VALUE_0: 'AUTHORIZATION: basic ' + Buffer.from('x-access-token:' + token).toString('base64'),
  } }
  git('git', ['clone', '--no-checkout', '--single-branch', '--depth=1', '--filter=blob:none', '--no-tags',
    '--branch', branch, 'https://github.com/' + repo + '.git', 'source'], options)
  const source = { ...options, cwd: join(cwd, 'source') }
  const ref = 'refs/remotes/origin/' + branch
  const rev = key => git('git', ['rev-parse', key], { ...source, stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8' }).trim()
  const head = rev(ref)
  const sha = await sourceRevision(env, head, request)
  if (sha !== head) {
    // The branch can move between dispatches. Only ever run a commit that
    // belongs to the branch chosen by this repository's maintainers.
    git('git', ['fetch', '--unshallow', '--filter=tree:0', '--no-tags', 'origin', ref.replace('refs/remotes/origin/', 'refs/heads/')], source)
    git('git', ['merge-base', '--is-ancestor', sha, head], source)
  }
  // A submission retry fetches only the pinned delivery tools and store assets.
  const native = env.MOBILE_PHASE === 'submit' ? [] : [
    ...(env.PLATFORM === 'ios' ? ['/frontend/ios/'] : env.PLATFORM === 'android' ? ['/frontend/android/'] :
      ['/frontend/android/', '/frontend/ios/']),
    '/frontend/public/easytrainer-512.png', '/frontend/package*.json', '/frontend/capacitor.config.json',
    '/scripts/prepare-studio-app.mjs',
  ]
  git('git', ['sparse-checkout', 'set', '--no-cone', ...native, '/frontend/native-runtime.json',
    ...(env.MOBILE_PHASE === 'submit' && env.PLATFORM === 'android' ? [
      '/automation/play-first/*.mjs', '!/automation/play-first/*.test.mjs',
      '/automation/play-first/package*.json', '/automation/play-first/legacy-generic.json',
    ] : []),
    '/scripts/mobile/', '/fastlane/Fastfile', '/fastlane/Gemfile*', '/fastlane/*.rb', '/fastlane/store/'], source)
  git('git', ['checkout', '--detach', sha], source)
  if (rev('HEAD') !== sha) throw Error('Missing source revision.')
  writeFileSync(join(env.RUNNER_TEMP, 'source-commit'), sha, { flag: 'wx', mode: 0o600 })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await checkout()
    console.log('Revisione protetta verificata. I file richiesti per questa fase sono disponibili.')
  } catch {
    console.error('::error::Recupero o verifica della revisione protetta non riusciti.')
    process.exitCode = 1
  }
}
