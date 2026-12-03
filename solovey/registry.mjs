import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'

const owner = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/
const repo = /^(?!.*\.git$)[a-z0-9][a-z0-9._-]{0,99}$/
const upstream = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/
const logicalID = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/
export const sha256 = data => createHash('sha256').update(data).digest('hex')

function fields(object, allowed, label) {
  assert.ok(object && Object.getPrototypeOf(object) === Object.prototype, `${label}: expected an object`)
  for (const key of Object.keys(object)) assert.ok(allowed.includes(key), `${label}: unknown field ${key}`)
}

export function validateRegistry(registry) {
  fields(registry, ['$schema', 'version', 'forge', 'owner', 'legacyOwners', 'sources'], 'registry')
  if (Object.hasOwn(registry, '$schema')) assert.equal(registry.$schema, './sources.schema.json')
  assert.equal(registry.version, 1, 'unsupported registry version')
  assert.equal(registry.forge, 'github.com', 'unapproved source forge')
  assert.match(registry.owner, owner, 'invalid GitHub owner')
  assert.ok(Array.isArray(registry.legacyOwners), 'legacyOwners must be an array')
  const owners = new Set([registry.owner.toLowerCase()])
  for (const value of registry.legacyOwners) {
    assert.match(value, owner, 'invalid legacy owner')
    assert.ok(!owners.has(value.toLowerCase()), `repeated owner: ${value}`)
    owners.add(value.toLowerCase())
  }
  assert.ok(Array.isArray(registry.sources) && registry.sources.length, 'sources must be a nonempty array')
  const managedOwners = new Set(owners)
  for (const source of registry.sources) {
    fields(source, ['id', 'repo', 'location', 'fixtureLocation', 'go', 'container'], 'source')
    if (Object.hasOwn(source, 'location')) {
      fields(source.location, ['owner', 'reason'], source.id)
      assert.match(source.location.owner, owner, `${source.id}: invalid owner override`)
      assert.ok(typeof source.location.reason === 'string' && source.location.reason.trim(), `${source.id}: missing override rationale`)
      managedOwners.add(source.location.owner.toLowerCase())
    }
    if (Object.hasOwn(source, 'fixtureLocation')) {
      const fixture = source.fixtureLocation
      fields(fixture, ['owner', 'reason'], `${source.id} fixture`)
      assert.ok(typeof fixture.owner === 'string' && registry.legacyOwners.includes(fixture.owner),
        `${source.id}: fixture owner must be a registered legacy owner`)
      assert.ok(typeof fixture.reason === 'string' && fixture.reason.trim(), `${source.id}: missing fixture override rationale`)
    }
  }
  const ids = new Set()
  const slugs = new Set()
  for (const source of registry.sources) {
    assert.match(source.id, logicalID, 'invalid source ID')
    assert.match(source.repo, repo, `${source.id}: invalid repository slug`)
    assert.ok(!ids.has(source.id) && !slugs.has(source.repo), `${source.id}: duplicate ID or slug (${source.repo})`)
    ids.add(source.id)
    slugs.add(source.repo)
    if (Object.hasOwn(source, 'go') && source.go !== 'native') {
      fields(source.go, ['module', 'upstream'], source.id)
      assert.match(source.go.module, /^github\.com\/[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/, `${source.id}: invalid upstream module`)
      assert.match(source.go.upstream, upstream, `${source.id}: invalid upstream repository`)
      assert.ok(!managedOwners.has(source.go.upstream.split('/')[0].toLowerCase()), `${source.id}: upstream may not point at a managed owner`)
      assert.ok(!managedOwners.has(source.go.module.split('/')[1].toLowerCase()), `${source.id}: a mirror must retain an upstream module identity`)
    }
    if (Object.hasOwn(source, 'container')) assert.equal(source.container, true, `${source.id}: invalid container role`)
  }
  return registry
}

export function locations(registry, source) {
  const repository = `${source.location?.owner ?? registry.owner}/${source.repo}`
  const fixtureRepository = source.fixtureLocation ? `${source.fixtureLocation.owner}/${source.repo}` : repository
  const fetchPath = `${registry.forge}/${repository}`
  const web = `https://${fetchPath}`
  const api = `https://api.github.com/repos/${repository}`
  return {
    repository,
    fixtureRepository,
    fixtureRaw: `https://raw.githubusercontent.com/${fixtureRepository}`,
    web,
    api,
    git: `${web}.git`,
    raw: `https://raw.githubusercontent.com/${repository}`,
    archive: `${web}/archive`,
    releases: `${web}/releases`,
    apiReleases: `${api}/releases`,
    issues: `${web}/issues`,
    ...(source.container && { image: `ghcr.io/${repository.toLowerCase()}` }),
    ...(source.go && {
      fetchModule: fetchPath,
      module: source.go === 'native' ? fetchPath : source.go.module,
      ...(source.go !== 'native' && { upstream: `https://${registry.forge}/${source.go.upstream}` }),
    }),
  }
}

export function project(registry, selectors) {
  assert.ok(Array.isArray(selectors) && selectors.length, 'projection needs at least one source field')
  const references = Object.create(null)
  for (const selector of [...selectors].sort()) {
    assert.equal(typeof selector, 'string', 'source selector must be a string')
    const [id, field, extra] = selector.split('.')
    const source = registry.sources.find(s => s.id === id)
    assert.ok(source && field && !extra && selector === `${id}.${field}`, `invalid source selector: ${selector}`)
    const paths = locations(registry, source)
    assert.ok(Object.hasOwn(paths, field) && !Object.hasOwn(references, selector), `unknown or repeated source field: ${selector}`)
    references[selector] = paths[field]
  }
  const payload = { version: registry.version, references }
  return { ...payload, registryProjectionSHA256: sha256(JSON.stringify(payload)) }
}
