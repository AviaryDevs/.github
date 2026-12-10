import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { locations, project, validateRegistry } from './registry.mjs'
import { checkGoPackageGraph, parseGoPackageGraph } from './go-dependencies.mjs'

const projectionFile = '.github/solovey-sources.json'
const json = file => JSON.parse(readFileSync(file, 'utf8'))
const config = file => fileURLToPath(new URL(file, import.meta.url))
const escape = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const realpath = realpathSync.native

function git(root, args, statuses = [0]) {
  const result = spawnSync('git', ['-C', root, ...args], {
    encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, windowsHide: true,
  })
  if (result.error) throw result.error
  assert.ok(statuses.includes(result.status), `${root}: git ${args[0]} failed: ${result.stderr.trim()}`)
  return result.stdout
}

function verifiedCheckout(registry, sourceRegistry, args) {
  const input = /^([a-z0-9-]+)=([0-9a-f]{40}):(.+)$/.exec(args)
  assert.ok(input, 'expected --worktree ID=FULL_COMMIT:PATH')
  const [, id, sha, directory] = input
  const source = registry.sources.find(s => s.id === id)
  assert.ok(source, `${id}: repository is outside the public source allowlist`)
  const root = realpath(directory)
  assert.equal(realpath(git(root, ['rev-parse', '--show-toplevel']).trim()), root, `${id}: use the repository root`)
  assert.equal(git(root, ['rev-parse', 'HEAD']).trim(), sha, `${id}: wrong HEAD; use a verified checkout at ${sha}`)
  const origin = git(root, ['config', '--get-all', 'remote.origin.url']).trim()
  const remote = /^(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([a-z0-9-]+)\/([a-z0-9._-]+?)(?:\.git)?\/?$/i.exec(origin)
  const original = sourceRegistry.sources.find(s => s.id === id)
  const accepted = new Set([
    locations(registry, source).repository,
    ...(original ? [locations(sourceRegistry, original).repository] : []),
    ...registry.legacyOwners.map(owner => `${owner}/${source.repo}`),
  ].map(s => s.toLowerCase()))
  assert.ok(remote && accepted.has(`${remote[1]}/${remote[2]}`.toLowerCase()),
    `${id}: origin is not the canonical GitHub repository or a declared pre-transfer owner`)
  return { id, root, source }
}

function projectionPath(root) {
  const parent = path.join(root, '.github')
  assert.ok(lstatSync(parent).isDirectory() && realpath(parent) === parent, `${root}: projection directory is not a plain directory`)
  const filename = path.join(root, projectionFile)
  // lstat also detects broken symlinks, which existsSync follows.
  const item = lstatSync(filename, { throwIfNoEntry: false })
  assert.ok(!item || (item.isFile() && item.nlink === 1), `${root}: projection is not a regular local file`)
  return filename
}

function projectionPlan(registry, consumers, checkout) {
  const consumer = Object.hasOwn(consumers, checkout.id) && consumers[checkout.id]
  assert.ok(consumer, `${checkout.id}: no projection declared; add the consumed source fields first`)
  const filename = projectionPath(checkout.root)
  const actual = existsSync(filename) ? readFileSync(filename, 'utf8') : ''
  const expected = JSON.stringify(project(registry, consumer.fields), null, 2) + '\n'
  return { ...checkout, consumer, filename, actual, expected, changed: actual.replaceAll('\r\n', '\n') !== expected }
}

function guard(registry, checkedIn, item) {
  const { root, id, source, consumer } = item
  const issues = []
  const exceptions = new Map()
  for (const { file, reference, count, reason, symbol } of consumer.exceptions ?? []) {
    const key = `${file}\0${reference}`
    const goSource = typeof file === 'string' && /\.go$/.test(file)
    assert.ok(typeof file === 'string' && typeof reference === 'string' && reference.length && Number.isSafeInteger(count) && count > 0 &&
      typeof reason === 'string' && reason.trim() && !exceptions.has(key) && !(/\.(mod|sum|work)$/.test(file)) &&
      (goSource ? typeof symbol === 'string' && /^legacy[A-Z][A-Za-z0-9]*$/.test(symbol) && count === 1 : symbol === undefined),
    `${id}: exceptions require a unique file, literal, count and rationale; Go allows only named legacy declarations, never imports or module graphs`)
    const declaration = goSource ? new RegExp(`^\\s*(?:const )?${symbol}\\s*=\\s*"(?:https://)?${escape(reference)}"\\s*$`) : undefined
    exceptions.set(key, { left: count, declaration })
  }
  const upstreamSlugs = new Set()
  const upstreamModules = new Set()
  const ownerNames = config => [config.owner, ...config.legacyOwners,
    ...config.sources.flatMap(source => source.location ? [source.location.owner] : [])]
  const managedOwners = new Set([...ownerNames(registry), ...ownerNames(checkedIn)].map(o => o.toLowerCase()))
  for (const s of registry.sources) {
    if (s.go && s.go !== 'native') {
      const moduleSlug = s.go.module.slice('github.com/'.length)
      upstreamSlugs.add(moduleSlug.toLowerCase()).add(s.go.upstream.toLowerCase())
      upstreamModules.add(s.go.module)
      if (s.go.upstream.toLowerCase() !== moduleSlug.toLowerCase()) upstreamModules.add(`github.com/${s.go.upstream}`)
    }
  }
  const bySlug = new Map(registry.sources.map(s => [s.repo, s]))
  const candidate = `/(${[...bySlug.keys()].map(escape).join('|')}|solovey-[a-z0-9._-]+)`
  const pattern = /(?<![\w./@-])(?:(https?:\/\/|ssh:\/\/git@|git@)?(github\.com[/:]|api\.github\.com\/repos\/|(?:raw\.githubusercontent\.com|codeload\.github\.com|ghcr\.io)\/))?([a-z0-9-]+)\/([a-z0-9._-]+)/gi
  const output = git(root, ['-c', 'core.quotePath=false', 'grep', '-Iin', '--no-color', '-E', '-e', candidate,
    '--', '.', ':(exclude,glob)**/vendor/**', ':(exclude,glob)**/node_modules/**'], [0, 1])
  for (const line of output.trimEnd().split('\n')) {
    const row = /^([^:]+):(\d+):(.*)$/.exec(line.trimEnd())
    if (!row) continue
    const [, file, number, code] = row
    for (const match of code.matchAll(pattern)) {
      const [full, protocol = '', host, owner, repo] = match
      const reference = full.slice(protocol.length)
      const slug = `${owner}/${repo.replace(/\.git$/i, '')}`
      const entry = bySlug.get(repo.replace(/\.git$/i, '').toLowerCase())
      const knownOwner = managedOwners.has(owner.toLowerCase())
      if ((!entry && !(knownOwner && /^solovey-/i.test(repo))) || (!host && !knownOwner &&
          !file.startsWith('.github/workflows/') && !code.slice(match.index + full.length).startsWith('/.github/'))) continue
      const paths = entry && locations(registry, entry)
      const isGoPath = host?.toLowerCase() === 'github.com/' && !protocol
      const isImage = host?.toLowerCase() === 'ghcr.io/'
      const validUpstream = !isImage && (isGoPath ? upstreamModules.has(reference) : upstreamSlugs.has(slug.toLowerCase()))
      const projectedFixture = paths && file === projectionFile && ((!host && reference === paths.fixtureRepository &&
        consumer.fields.includes(`${entry.id}.fixtureRepository`)) || (host?.toLowerCase() === 'raw.githubusercontent.com/' &&
        `https://${reference}` === paths.fixtureRaw && consumer.fields.includes(`${entry.id}.fixtureRaw`)))
      const valid = protocol.toLowerCase() !== 'http://' && (validUpstream || projectedFixture || (paths && (isImage ? paths.image === reference : isGoPath ?
        paths.fetchModule === reference : paths.repository.toLowerCase() === slug.toLowerCase())))
      if (valid) continue
      const exception = exceptions.get(`${file}\0${reference}`)
      if (exception?.left > 0 && (!exception.declaration || exception.declaration.test(code))) { exception.left--; continue }
      issues.push(`${id}:${file}:${number}: unexpected ${full}${paths ? ` (canonical repository: ${paths.repository})` : ' (not registered)'}`)
    }
  }
  for (const [key, { left }] of exceptions) {
    if (left) issues.push(`${id}: obsolete or changed exception ${key.replace('\0', ' : ')} (${left} remaining)`)
  }
  if (source.go) {
    const declared = /^module[\t ]+(\S+)\s*$/m.exec(readFileSync(path.join(root, 'go.mod'), 'utf8'))?.[1]
    const expected = locations(registry, source).module
    if (declared !== expected) issues.push(`${id}:go.mod: module must be ${expected}`)
  }
  return issues
}

function main() {
  const { values } = parseArgs({ options: {
    worktree: { type: 'string', multiple: true, short: 'r' },
    registry: { type: 'string' },
    'go-graph': { type: 'string', multiple: true },
    check: { type: 'boolean' }, diff: { type: 'boolean' }, write: { type: 'boolean' },
  } })
  assert.equal([values.check, values.diff, values.write].filter(Boolean).length, 1, 'choose exactly one of --check, --diff or --write')
  const checkedIn = validateRegistry(json(config('./sources.json')))
  const registry = values.registry ? validateRegistry(json(values.registry)) : checkedIn
  if (values['go-graph']) {
    assert.ok(values.check && !values.worktree && !values.registry, 'use --go-graph with --check and the reviewed registry only')
    const policy = json(config('./dependency-policy.json'))
    for (const input of values['go-graph']) {
      const match = /^([a-z0-9-]+)=(.+)$/.exec(input)
      assert.ok(match, 'expected --go-graph ID=PATH')
      const [, id, file] = match
      const edges = checkGoPackageGraph(registry, policy, id, parseGoPackageGraph(readFileSync(file, 'utf8')))
      console.log(`${id}: Go package directions verified${edges.length ? `\n${edges.join('\n')}` : ''}`)
    }
    return
  }
  assert.ok(values.worktree?.length, 'specify at least one --worktree ID=FULL_COMMIT:PATH')
  const consumers = json(config('./consumers.json'))
  const plans = values.worktree.map(value => projectionPlan(registry, consumers, verifiedCheckout(registry, checkedIn, value)))
  assert.equal(new Set(plans.map(p => p.id)).size, plans.length, 'duplicate worktree ID')
  if (values.write) {
    for (const p of plans) {
      if (!p.changed) continue
      const dirty = git(p.root, ['status', '--porcelain=v1', '-z', '--untracked-files=all'])
      // A change to another file is fine. Never overwrite a user's projection edits.
      assert.ok(!dirty.split('\0').some(record => record.slice(3) === projectionFile || record === projectionFile),
        `${p.id}: ${projectionFile} has local edits; review them before regenerating`)
      const attributes = git(p.root, ['check-attr', 'filter', '--', projectionFile])
      assert.match(attributes.trimEnd(), /: filter: (?:unspecified|unset)$/, `${p.id}: projection must not have a Git content filter`)
    }
    for (const p of plans) {
      if (p.changed) writeFileSync(p.filename, p.expected)
      console.log(`${p.id}: ${p.changed ? 'wrote ' + projectionFile : 'current'}`)
    }
  } else if (values.diff) {
    for (const p of plans) {
      if (!p.changed) { console.log(`${p.id}: current`); continue }
      console.log(`--- ${p.id}/${projectionFile} (current)\n+++ ${p.id}/${projectionFile} (expected)`)
      for (const line of p.actual.trimEnd().split(/\r?\n/).filter(Boolean)) console.log(`-${line}`)
      for (const line of p.expected.trimEnd().split('\n')) console.log(`+${line}`)
    }
  } else {
    const issues = plans.flatMap(p => [
      ...(p.changed ? [`${p.id}: ${projectionFile} missing or stale; run --diff`] : []), ...guard(registry, checkedIn, p),
    ])
    if (issues.length) throw new Error(issues.join('\n'))
    console.log(`${plans.map(p => p.id).join(', ')}: projections and active references verified`)
  }
}

try { main() } catch (error) { console.error(error.message); process.exitCode = 1 }
