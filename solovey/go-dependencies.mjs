import assert from 'node:assert/strict'
import { locations } from './registry.mjs'

export function validateDependencyPolicy(registry, policy) {
  assert.deepEqual(Object.keys(policy).sort(), ['goImports', 'version'])
  assert.equal(policy.version, 1, 'unsupported dependency policy')
  const native = registry.sources.filter(source => source.go === 'native').map(source => source.id)
  const modules = new Set(registry.sources.filter(source => source.go).map(source => source.id))
  assert.deepEqual(Object.keys(policy.goImports).sort(), native.sort(), 'every native Go owner needs a rule')
  for (const [id, targets] of Object.entries(policy.goImports)) {
    assert.ok(Array.isArray(targets) && new Set(targets).size === targets.length, `${id}: invalid or duplicate Go dependency rule`)
    for (const target of targets) assert.ok(modules.has(target) && id !== target, `${id}: invalid Go supplier ${target}`)
  }
  const completed = new Set()
  function visit(id, parents) {
    assert.ok(!parents.has(id), `cyclic Go dependency policy: ${[...parents, id].join(' -> ')}`)
    if (completed.has(id)) return
    for (const target of policy.goImports[id] ?? []) visit(target, new Set([...parents, id]))
    completed.add(id)
  }
  for (const id of native) visit(id, new Set())
  return policy.goImports
}

export function parseGoPackageGraph(text) {
  // go list emits a stream of pretty-printed JSON objects. Closing braces of
  // nested objects are indented; the next top-level object starts at column 1.
  const body = text.trim()
  assert.ok(body.startsWith('{') && body.endsWith('}'), 'missing go list JSON graph')
  return body.split(/(?<=\n\})\r?\n(?=\{)/).map(value => JSON.parse(value))
}

export function checkGoPackageGraph(registry, policy, id, packages) {
  const rules = validateDependencyPolicy(registry, policy)
  assert.ok(Object.hasOwn(rules, id), `unknown native Go consumer ${id}`)
  const sources = registry.sources.map(source => ({ ...locations(registry, source), id: source.id, native: source.go === 'native' }))
  const canonical = new Map(sources.filter(source => source.native).map(source => [source.module, source.id]))
  const coreCopies = new Map(sources.filter(source => source.module && !source.native).map(source => [source.fetchModule, source]))
  const retired = new Set(registry.sources.filter(source => source.go).flatMap(source =>
    registry.legacyOwners.map(owner => `${registry.forge}/${owner}/${source.repo}`.toLowerCase())))
  function owner(module) {
    if (!module) return undefined
    const { Path, Replace } = module
    assert.equal(typeof Path, 'string', 'module path required')
    assert.ok(!retired.has(Path.toLowerCase()) && !retired.has(Replace?.Path?.toLowerCase()),
      `retired Go module source rejected: ${Replace?.Path ?? Path}`)
    if (Replace) assert.ok(Replace.Version, `local replacement rejected for ${Path}`)
    if (canonical.has(Path)) {
      assert.ok(!Replace, `first-party source replacement rejected for ${Path}`)
      return canonical.get(Path)
    }
    if (coreCopies.has(Replace?.Path)) {
      const copy = coreCopies.get(Replace.Path)
      assert.equal(Path, copy.module, `unexpected module identity for ${Replace.Path}`)
      return copy.id
    }
    const candidates = [...coreCopies.values()].filter(source => source.module === Path)
    if (candidates.length > 1) throw new Error(`${Path}: provider selection must name a registered Core copy`)
    if (candidates.length === 1) return candidates[0].id
    return undefined
  }
  const rows = new Map()
  let roots = 0
  for (const pkg of packages) {
    assert.ok(typeof pkg.ImportPath === 'string' && !rows.has(pkg.ImportPath), `missing or duplicate package: ${pkg.ImportPath}`)
    assert.ok(!pkg.Error && !pkg.DepsErrors?.length && !pkg.Incomplete, `${pkg.ImportPath}: incomplete Go package graph`)
    const from = owner(pkg.Module)
    if (pkg.Module?.Main) {
      assert.equal(from, id, 'graph has a different main module or workspace source')
      roots++
    }
    rows.set(pkg.ImportPath, { pkg, from })
  }
  assert.ok(roots, `${id}: graph has no main-module packages`)
  const edges = new Set()
  for (const { pkg, from } of rows.values()) {
    if (!Object.hasOwn(rules, from)) continue
    for (const imported of pkg.Imports ?? []) {
      if (imported === 'C' || imported === 'unsafe') continue
      const name = pkg.ImportMap?.[imported] ?? imported
      assert.ok(rows.has(name), `${pkg.ImportPath}: import missing from graph: ${name}`)
      const target = rows.get(name).from
      if (target === undefined || from === target) continue
      assert.ok(rules[from].includes(target), `forbidden Go dependency ${from} -> ${target}: ${pkg.ImportPath} imports ${name}`)
      edges.add(`${from} -> ${target}`)
    }
  }
  return [...edges].sort()
}
