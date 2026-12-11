import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { locations, project, validateRegistry } from './registry.mjs'
import { checkGoPackageGraph, parseGoPackageGraph, validateDependencyPolicy } from './go-dependencies.mjs'

const registry = validateRegistry(JSON.parse(fs.readFileSync(new URL('./sources.json', import.meta.url))))
const consumers = JSON.parse(fs.readFileSync(new URL('./consumers.json', import.meta.url)))
const policy = JSON.parse(fs.readFileSync(new URL('./dependency-policy.json', import.meta.url)))
const sync = fileURLToPath(new URL('./sync.mjs', import.meta.url))
const fields = consumers.contracts.fields
const get = (registry, id) => locations(registry, registry.sources.find(source => source.id === id))

test('one owner change moves only managed URLs and module fetch paths', () => {
  const future = validateRegistry({ ...registry, owner: 'ExampleNewOwner' })
  const product = get(registry, 'product')
  const changed = get(future, 'product')
  assert.equal(changed.module, 'github.com/ExampleNewOwner/solovey-ui')
  assert.equal(changed.git, 'https://github.com/ExampleNewOwner/solovey-ui.git')
  assert.equal(changed.issues, 'https://github.com/ExampleNewOwner/solovey-ui/issues')
  assert.equal(changed.raw, 'https://raw.githubusercontent.com/ExampleNewOwner/solovey-ui')
  assert.equal(changed.apiReleases, 'https://api.github.com/repos/ExampleNewOwner/solovey-ui/releases')
  assert.equal(changed.image, 'ghcr.io/examplenewowner/solovey-ui')
  assert.notEqual(product.repository, changed.repository)
  for (const s of registry.sources.filter(s => s.go && s.go !== 'native')) {
    const before = get(registry, s.id)
    const after = get(future, s.id)
    assert.notEqual(before.fetchModule, after.fetchModule)
    assert.equal(before.module, after.module)
    assert.equal(before.upstream, after.upstream)
  }
  assert.notEqual(get(future, 'official-core').repository, get(future, 'extended-core').repository)
  assert.deepEqual(project(future, ['extended-core.module', 'official-core.upstream']),
    project(registry, ['official-core.upstream', 'extended-core.module']))
  assert.deepEqual(project(future, consumers.host.fields).references, {
    __proto__: null,
    'host.module': 'github.com/ExampleNewOwner/solovey-host',
    'product.module': 'github.com/ExampleNewOwner/solovey-ui',
  })
  const productBefore = project(registry, consumers.product.fields)
  const productAfter = project(future, consumers.product.fields)
  assert.notEqual(productBefore.registryProjectionSHA256, productAfter.registryProjectionSHA256)
  const changes = Object.keys(productBefore.references).filter(key => productBefore.references[key] !== productAfter.references[key])
  const coreIDs = ['extended-core', 'official-core', 'sing', 'sing-quic', 'sing-anytls']
  const nativeIDs = registry.sources.filter(s => s.go === 'native').map(s => s.id)
  assert.deepEqual(changes.sort(), ['frontend.repository', 'product.image', 'product.web',
    ...nativeIDs.map(id => `${id}.module`),
    ...coreIDs.flatMap(id => [`${id}.fetchModule`, `${id}.web`]),
  ].sort())
  assert.deepEqual(productAfter, project(future, [...consumers.product.fields].reverse()))
})

test('onboarding and a reviewed endpoint exception leave unrelated consumer pins exact', () => {
  const future = structuredClone(registry)
  future.sources.find(source => source.id === 'fallback-pages').location = { owner: 'AnotherOwner', reason: 'Isolated example' }
  future.sources.push({ id: 'new-public-source', repo: 'solovey-new-public-source' })
  validateRegistry(future)
  assert.deepEqual(project(future, fields), project(registry, fields))
  assert.deepEqual(project(future, consumers.product.fields), project(registry, consumers.product.fields))
  assert.equal(get(future, 'fallback-pages').repository, 'AnotherOwner/solovey-fallback-pages')
  assert.equal(get(future, 'new-public-source').repository, `${registry.owner}/solovey-new-public-source`)
})

test('resolved imports reject an actual reverse edge and local replacement', () => {
  const row = (id, name, fields = {}) => {
    const Path = get(registry, id).module
    return { ImportPath: `${Path}/${name}`, Module: { Path }, ...fields }
  }
  const host = row('host', 'hostref')
  const platform = row('platform', 'capability', { Imports: [host.ImportPath] })
  const runtime = row('runtime', 'network/planner', { Imports: [platform.ImportPath] })
  runtime.Module.Main = true
  const graph = parseGoPackageGraph([host, platform, runtime].map(pkg => JSON.stringify(pkg, null, '\t')).join('\r\n'))
  assert.deepEqual(checkGoPackageGraph(registry, policy, 'runtime', graph), ['platform -> host', 'runtime -> platform'])
  const panel = row('product', 'internal/authority')
  graph.push(panel)
  graph[1].Imports.push(panel.ImportPath)
  assert.throws(() => checkGoPackageGraph(registry, policy, 'runtime', graph), /forbidden Go dependency platform -> product/)
  graph[1].Imports.pop()
  graph[1].Module.Replace = { Path: '../platform' }
  assert.throws(() => checkGoPackageGraph(registry, policy, 'runtime', graph), /local replacement/)
  graph[1].Module.Replace = { Path: `github.com/${registry.legacyOwners[0]}/solovey-platform`, Version: 'v0.1.0' }
  assert.throws(() => checkGoPackageGraph(registry, policy, 'runtime', graph), /retired Go module source/)
  const binding = row('component-zapret', 'binding/nftables', { Imports: [host.ImportPath, platform.ImportPath, runtime.ImportPath] })
  graph[1].Module.Replace = undefined
  delete graph[2].Module.Main
  binding.Module.Main = true
  graph.push(binding)
  assert.deepEqual(checkGoPackageGraph(registry, policy, 'component-zapret', graph), [
    'component-zapret -> host', 'component-zapret -> platform', 'component-zapret -> runtime', 'platform -> host', 'runtime -> platform'
  ])
  binding.Imports.push(panel.ImportPath)
  assert.throws(() => checkGoPackageGraph(registry, policy, 'component-zapret', graph), /forbidden Go dependency component-zapret -> product/)
  graph.pop()
  const protection = row('component-server-protection', 'service/artifacts', {
    Imports: [host.ImportPath, platform.ImportPath, runtime.ImportPath],
  })
  protection.Module.Main = true
  graph.push(protection)
  assert.deepEqual(checkGoPackageGraph(registry, policy, 'component-server-protection', graph), [
    'component-server-protection -> host', 'component-server-protection -> platform',
    'component-server-protection -> runtime', 'platform -> host', 'runtime -> platform',
  ])
  const backend = row('backend', 'storage/sqlite')
  graph.push(backend)
  protection.Imports.push(backend.ImportPath)
  assert.throws(() => checkGoPackageGraph(registry, policy, 'component-server-protection', graph), /forbidden Go dependency component-server-protection -> backend/)
  const cyclic = structuredClone(policy)
  cyclic.goImports.host.push('platform')
  assert.throws(() => validateDependencyPolicy(registry, cyclic), /cyclic Go dependency policy/)
})

test('historical fixture checkout is independent of canonical module and release endpoints', () => {
  const stage = structuredClone(registry)
  const product = stage.sources.find(source => source.id === 'product')
  const old = 'FixtureLegacyOwner'
  stage.legacyOwners.push(old)
  product.fixtureLocation = { owner: old, reason: 'An exact historical checkout is still hosted there.' }
  validateRegistry(stage)
  const selects = ['product.fixtureRepository', 'product.fixtureRaw']
  assert.equal(get(stage, 'product').fixtureRaw, `https://raw.githubusercontent.com/${old}/solovey-ui`)
  assert.equal(get(stage, 'product').repository, `${stage.owner}/solovey-ui`)
  assert.deepEqual(project({ ...stage, owner: 'NextExampleOwner' }, selects), project(stage, selects))
  product.fixtureLocation.owner = 'UnregisteredOwner'
  assert.throws(() => validateRegistry(stage), /registered legacy owner/)
  delete product.fixtureLocation
  validateRegistry(stage)
  assert.equal(get(stage, 'product').fixtureRepository, get(stage, 'product').repository)
  assert.deepEqual(project(stage, consumers.product.fields), project(registry, consumers.product.fields))
})

test('invalid authorities, duplicate source identities, and out-of-contract values fail closed', () => {
  for (const change of [
    s => { s.forge = 'elsewhere.invalid' },
    s => { s.owner = 'another.invalid/redirect' },
    s => { s.owner = 'bad\n' },
    s => { s.sources.push({ ...s.sources[0] }) },
    s => { s.sources[0].version = 'latest' },
    s => { s.sources.find(e => e.id === 'official-core').go.upstream = `${s.owner}/sing-box` },
    s => { s.sources.find(e => e.id === 'extended-core').go.module = `github.com/${s.owner}/sing-box` },
  ]) {
    const broken = structuredClone(registry)
    change(broken)
    assert.throws(() => validateRegistry(broken))
  }
  assert.throws(() => project(registry, ['product.web', 'product.web']), /repeated/)
  assert.throws(() => project(registry, ['fallback-pages.module']), /unknown/)
})

test('CLI diff is read-only, writes are scoped and idempotent, drift check fails actionable', t => {
  const temp = fs.realpathSync.native(os.tmpdir())
  const fixture = fs.mkdtempSync(path.join(temp, 'solovey-registry-test-'))
  t.after(() => {
    assert.equal(path.dirname(fs.realpathSync.native(fixture)), temp)
    assert.ok(path.basename(fixture).startsWith('solovey-registry-test-'))
    fs.rmSync(fixture, { recursive: true, force: true })
  })
  const fixturePath = name => path.join(fixture, name)
  const root = fixturePath('contracts')
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: fixturePath('missing-config'), GIT_ALLOW_PROTOCOL: '' }
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { env, encoding: 'utf8' }).trim()
  // Exercise the actual CLI with a consumer that has one compatibility constant.
  for (const name of ['sync.mjs', 'registry.mjs', 'go-dependencies.mjs', 'sources.json']) {
    fs.copyFileSync(path.join(path.dirname(sync), name), fixturePath(name))
  }
  const originalModule = `github.com/${registry.legacyOwners[0]}/solovey-ui`
  const compatibility = 'compatibility.go'
  const legacyDeclaration = `package fixture\n\nconst legacyPanelModule = "${originalModule}"\n`
  const fixtureConsumers = structuredClone(consumers)
  fixtureConsumers.contracts.exceptions.push({
    file: compatibility, reference: originalModule, count: 1, symbol: 'legacyPanelModule', reason: 'Original signed panel identity.',
  })
  fs.writeFileSync(fixturePath('consumers.json'), JSON.stringify(fixtureConsumers))
  fs.mkdirSync(path.join(root, '.github', 'workflows'), { recursive: true })
  git('init', '--quiet')
  git('config', 'user.name', 'Fixture')
  git('config', 'user.email', 'fixture@example.invalid')
  git('remote', 'add', 'origin', get(registry, 'contracts').git)
  fs.writeFileSync(path.join(root, 'go.mod'), `module ${get(registry, 'contracts').module}\n\ngo 1.26.10\n`)
  for (const item of consumers.contracts.exceptions) {
    const file = path.join(root, item.file)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.appendFileSync(file, (`${item.reference}\n`).repeat(item.count))
  }
  const doc = path.join(root, 'README.md')
  fs.appendFileSync(doc, 'https://github.com/SagerNet/sing-box\n')
  fs.appendFileSync(doc, `https://github.com/${get(registry, 'contracts').repository.toLowerCase()}\n`)
  fs.appendFileSync(doc, `${get(registry, 'contracts').repository}\n`)
  fs.writeFileSync(path.join(root, compatibility), legacyDeclaration)
  fs.writeFileSync(path.join(root, '.github', 'workflows', 'conformance.yml'), 'name: fixture\n')
  git('add', '.')
  git('commit', '--quiet', '-m', 'Synthetic source checkout')
  const sha = git('rev-parse', 'HEAD')
  const arg = `contracts=${sha}:${root}`
  const run = (mode, ...args) => spawnSync(process.execPath, [fixturePath('sync.mjs'), mode, '--worktree', arg, ...args], { env, encoding: 'utf8' })
  const pin = path.join(root, '.github', 'solovey-sources.json')
  const before = git('status', '--porcelain')

  const diff = run('--diff')
  assert.equal(diff.status, 0, diff.stderr)
  assert.match(diff.stdout, /registryProjectionSHA256/)
  assert.equal(git('status', '--porcelain'), before)
  assert.equal(fs.existsSync(pin), false)
  assert.equal(run('--write').status, 0)
  assert.equal(git('status', '--porcelain', '--untracked-files=all'), '?? .github/solovey-sources.json')
  const projected = fs.readFileSync(pin)
  assert.match(run('--write').stdout, /contracts: current/)
  assert.deepEqual(fs.readFileSync(pin), projected)
  const verified = run('--check')
  assert.equal(verified.status, 0, verified.stderr)

  const compatFile = path.join(root, compatibility)
  fs.writeFileSync(compatFile, `package fixture\n\nimport "${originalModule}"\n`)
  const importDrift = run('--check')
  assert.equal(importDrift.status, 1, importDrift.stderr)
  assert.ok(importDrift.stderr.includes(`${compatibility}:3: unexpected ${originalModule}`), importDrift.stderr)
  assert.match(importDrift.stderr, /obsolete or changed exception/)
  fs.writeFileSync(compatFile, legacyDeclaration)

  const future = fixturePath('hypothetical.json')
  fs.writeFileSync(future, JSON.stringify({ ...registry, owner: 'ExampleNewOwner' }))
  const planned = run('--diff', '--registry', future)
  assert.equal(planned.status, 0, planned.stderr)
  assert.match(planned.stdout, /github\.com\/ExampleNewOwner\/solovey-contracts/)
  assert.deepEqual(fs.readFileSync(pin), projected)
  const drift = run('--check', '--registry', future)
  assert.match(drift.stderr, /missing or stale/)
  assert.ok(drift.stderr.includes(`unexpected ${get(registry, 'contracts').repository} (`), drift.stderr)
  assert.match(run('--write', '--registry', future).stderr, /has local edits/)
  assert.deepEqual(fs.readFileSync(pin), projected)

  fs.appendFileSync(doc, `https://raw.githubusercontent.com/${registry.legacyOwners[0]}/solovey-ui/main/install.sh\n`)
  fs.appendFileSync(doc, `\nimport "github.com/${registry.owner.toLowerCase()}/solovey-contracts/management/v1"\n`)
  fs.appendFileSync(path.join(root, '.github', 'workflows', 'conformance.yml'), '    uses: WrongOwner/solovey-contracts@a1b2c3\n')
  const check = run('--check')
  assert.equal(check.status, 1)
  assert.match(check.stderr, /unexpected https:\/\/raw\.githubusercontent\.com/)
  assert.match(check.stderr, new RegExp(`unexpected github\\.com/${registry.owner.toLowerCase()}/solovey-contracts`))
  assert.match(check.stderr, /unexpected WrongOwner\/solovey-contracts/)
  const wrong = spawnSync(process.execPath, [sync, '--write', '--worktree', `contracts=${'0'.repeat(40)}:${root}`], { env, encoding: 'utf8' })
  assert.match(wrong.stderr, /wrong HEAD/)
})
