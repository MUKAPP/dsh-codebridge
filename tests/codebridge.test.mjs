import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate as checkpoint } from 'node:timers/promises'
import { defineContentToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { setup, invoke, execute, register, functions, text, ok, failed } from './fixture.mjs'

test('native tools remain directly callable; bindings return canonical JSON instead of rendered text', { timeout: 5000 }, async t => {
  const f = await setup(t)
  register(f, 'record', {
    output: { schema: { type: 'object', additionalProperties: false, properties: { count: { type: 'integer', required: true } } }, render: () => [{ type: 'text', text: 'human-readable record' }] },
    execute: async () => ({ count: 7 }),
  })
  const assembly = await f.ctx.systemPrompt.assemble({ scope: f.agent })
  assert.deepEqual(assembly.tools.map(item => item.name).sort(), ['codebridge_exec', 'codebridge_tools', 'record'])
  assert.equal(assembly.sections.some(section => section.name === 'tools:sdk'), false)
  const direct = await invoke(f, 'record', { value: 'direct' })
  assert.deepEqual(ok(direct), { count: 7 })
  assert.equal(text(direct), 'human-readable record')
  f.runtime.behavior = async request => {
    assert.deepEqual(request.bindings[0].errorClass, { name: 'ToolCallError', memberNameProperty: 'toolName' })
    assert.deepEqual(Object.keys(functions(request)), ['record'])
    return { output: [{ type: 'text', text: 'captured' }], value: await functions(request).record({ value: 'nested' }) }
  }
  const code = 'return await tools.record({ value: "nested" })'
  assert.deepEqual(ok(await execute(f, { code, timeoutMs: 75 })), { stateRetained: true, logs: ['captured'], result: { count: 7 } })
  const request = f.runtime.requests[0]
  assert.equal(request.program, code)
  assert.equal(request.cwd, f.agent.session.header.cwd)
  assert.deepEqual(request.sandboxPolicy, { mode: 'workspace-write', workspaceRoot: f.agent.session.header.cwd })
  assert.equal(request.timeoutMs, 75)
  assert.equal(f.ensured[0].agent, f.agent)
})

test('nested business failure is catchable without poisoning later calls; failure is logged', { timeout: 5000 }, async t => {
  const f = await setup(t)
  register(f, 'broken', { execute: async () => { throw new Error('business refused') } })
  register(f)
  f.runtime.behavior = async request => {
    await assert.rejects(functions(request).broken({ value: 'x' }), /business refused/)
    await assert.rejects(functions(request).echo({ value: 'lossy', dropped: undefined }), /无损 JSON/)
    return { output: [], value: await functions(request).echo({ value: 'recovered' }) }
  }
  assert.equal(ok(await execute(f)).result, 'recovered')
  const events = f.events.filter(event => event.type === 'tool/ptc-dispatch')
  assert.deepEqual(events.map(event => [event.data.name, event.data.isError]), [['broken', true], ['echo', false]])
  assert.match(events[0].data.content[0].text, /business refused/)
})

test('query deduplicates visible names and excludes hidden/missing/recursive tools', { timeout: 5000 }, async t => {
  const f = await setup(t)
  register(f)
  register(f, 'hidden')
  f.scope.ctx.tools.restrict({ deny: ['hidden'] })
  const value = ok(await invoke(f, 'codebridge_tools', { names: ['echo', 'hidden', 'missing', 'codebridge_exec', 'codebridge_tools', 'run_code', 'echo'] }))
  assert.equal(value.tools.length, 1)
  assert.equal(value.tools[0].name, 'echo')
  assert.equal(value.tools[0].parameters.properties.value.type, 'string')
  assert.deepEqual(value.tools[0].output, { type: 'string' })
  assert.deepEqual(value.unavailable, ['hidden', 'missing', 'codebridge_exec', 'codebridge_tools', 'run_code'])
  f.runtime.behavior = async request => { assert.deepEqual(Object.keys(functions(request)), ['echo']); return { output: [] } }
  ok(await execute(f))
})

test('subcalls and durable logs are serial; root/parent/call IDs and argument snapshots stay associated', { timeout: 5000 }, async t => {
  const f = await setup(t)
  const firstBody = f.gate(), releaseFirst = f.gate(), firstLog = f.gate(), releaseLog = f.gate()
  const seen = [], identities = []
  register(f, 'echo', {
    isConcurrencySafe: () => true,
    execute: async (args, exec) => {
      seen.push(args.value); identities.push(exec)
      if (args.value === 'first') { firstBody.resolve(); await releaseFirst.promise }
      return args.value
    },
  })
  let outer
  f.ctx.on('tools/pre-execute', async (exec, next) => { if (exec.name === 'codebridge_exec') outer = exec; return next() })
  f.ctx.on('tools/ptc-dispatch-log', async (dispatch, next) => {
    if (dispatch.subCallId.endsWith(':1')) { firstLog.resolve(); await releaseLog.promise }
    return next()
  })
  f.runtime.behavior = async request => {
    const second = { value: 'second' }
    const calls = [functions(request).echo({ value: 'first' }), functions(request).echo(second)]
    second.value = 'mutated after enqueue'
    return { output: [], value: await Promise.all(calls) }
  }
  const pending = execute(f, {}, { callId: 'outer-call', rootCallId: 'root-call' })
  await firstBody.promise
  assert.deepEqual(seen, ['first'])
  releaseFirst.resolve()
  await firstLog.promise
  await checkpoint()
  assert.deepEqual(seen, ['first'], 'next body must wait for previous durable log')
  releaseLog.resolve()
  assert.deepEqual(ok(await pending).result, ['first', 'second'])
  assert.deepEqual(identities.map(exec => exec.callId), ['outer-call:ptc:1', 'outer-call:ptc:2'])
  for (const exec of identities) { assert.equal(exec.parent.token, outer.token); assert.equal(exec.parent.host, outer.host); assert.equal(exec.rootCallId, 'root-call'); assert.equal(exec.agent, f.agent) }
  const events = f.events.filter(event => event.type.startsWith('tool/ptc-dispatch'))
  assert.deepEqual(events.map(event => event.type), ['tool/ptc-dispatch-start', 'tool/ptc-dispatch', 'tool/ptc-dispatch-start', 'tool/ptc-dispatch'])
  assert.deepEqual(events.map(event => event.data.subCallId), ['outer-call:ptc:1', 'outer-call:ptc:1', 'outer-call:ptc:2', 'outer-call:ptc:2'])
  for (const event of events) { assert.equal(event.data.parentCallId, 'outer-call'); assert.equal(event.data.rootCallId, 'root-call') }
  assert.deepEqual(events[2].data.arguments, { value: 'second' })
})

test('omitting retainState consumes the prior environment and then releases it', { timeout: 5000 }, async t => {
  const f = await setup(t)
  const values = new WeakMap()
  f.runtime.behavior = async request => {
    if (request.program === 'seed') values.set(request.stateOwner, 41)
    return { output: [], value: values.get(request.stateOwner) ?? null }
  }
  f.runtime.releaseBehavior = async owner => { values.delete(owner) }
  const seeded = ok(await execute(f, { code: 'seed', retainState: true }))
  assert.equal(seeded.stateRetained, true)
  const previous = f.runtime.requests[0].stateOwner
  const last = ok(await invoke(f, 'codebridge_exec', { code: 'read', description: 'Finish retained work' }))
  assert.equal(last.result, 41)
  assert.equal(last.stateRetained, false)
  assert.equal(f.runtime.requests[1].stateOwner, previous)
  assert.deepEqual(f.runtime.released, [previous])
  const fresh = ok(await invoke(f, 'codebridge_exec', { code: 'read', description: 'Independent work' }))
  assert.equal(fresh.result, null)
  assert.equal(fresh.stateRetained, false)
  assert.notEqual(f.runtime.requests[2].stateOwner, previous)
  const diagnostics = ok(await invoke(f, 'codebridge_tools', { diagnostics: true })).diagnostics
  assert.equal(diagnostics.runtime.stateRetention, 'model-controlled')
  assert.equal(Object.hasOwn(diagnostics.runtime, 'retainSessionState'), false)
})

test('non-retained execution drains child logs and owner release before admitting its successor', { timeout: 5000 }, async t => {
  const f = await setup(t)
  const logEntered = f.gate(), releaseLog = f.gate(), releasing = f.gate(), releaseOwner = f.gate()
  register(f, 'child', { execute: async () => 42, output: { schema: { type: 'number' }, render: () => [] } })
  f.ctx.on('tools/ptc-dispatch-log', async (_dispatch, next) => { logEntered.resolve(); await releaseLog.promise; return next() })
  f.runtime.behavior = async request => ({ output: [], value: f.runtime.requests.length === 1 ? await functions(request).child({ value: 'x' }) : 43 })
  f.runtime.releaseBehavior = async () => { releasing.resolve(); await releaseOwner.promise }
  const first = execute(f, { retainState: false })
  await logEntered.promise
  const next = execute(f, { retainState: true })
  await checkpoint()
  assert.equal(f.runtime.released.length, 0)
  assert.equal(f.runtime.requests.length, 1)
  releaseLog.resolve()
  await releasing.promise
  await checkpoint()
  assert.equal(f.runtime.requests.length, 1, 'the next cell cannot pass unfinished owner cleanup')
  releaseOwner.resolve()
  assert.equal(ok(await first).stateRetained, false)
  assert.equal(ok(await next).result, 43)
  assert.notEqual(f.runtime.requests[0].stateOwner, f.runtime.requests[1].stateOwner)
})

test('release failure preserves completed logs and result without rerunning the user cell', { timeout: 5000 }, async t => {
  const f = await setup(t)
  f.runtime.behavior = async () => ({ output: [{ type: 'text', text: 'finished log' }], value: 99 })
  f.runtime.releaseBehavior = async () => { throw new Error('cleanup failed') }
  const result = failed(await execute(f, { retainState: false }), /释放执行状态失败/)
  assert.match(result.error.message, /cleanup failed/)
  assert.match(result.error.message, /finished log.*99/s)
  assert.equal(f.runtime.requests.length, 1)
  f.runtime.releaseBehavior = async () => {}
  ok(await execute(f, { retainState: true }))
  assert.notEqual(f.runtime.requests[0].stateOwner, f.runtime.requests[1].stateOwner)
})

test('non-retained failed cells still release their environment after reporting the runtime error', async t => {
  const f = await setup(t)
  f.runtime.behavior = async () => ({ output: [{ type: 'text', text: 'before timeout' }], error: { kind: 'timeout', message: 'controlled timeout' } })
  const result = failed(await execute(f, { retainState: false }), /controlled timeout/)
  assert.match(result.error.message, /before timeout/)
  assert.deepEqual(f.runtime.released, [f.runtime.requests[0].stateOwner])
})

for (const [kind, retired] of [['output-limit', true], ['timeout', true], ['exception', false], ['invalid-output', false]]) {
  test('retained execution reports environment disposition after ' + kind, async t => {
    const f = await setup(t)
    f.runtime.behavior = async () => ({ output: [], error: { kind, message: 'controlled ' + kind } })
    failed(await execute(f, { retainState: true }))
    assert.equal(f.runtime.released.length, retired ? 1 : 0)
    const assembly = await f.ctx.systemPrompt.assemble({ scope: f.agent, agent: f.agent })
    const state = assembly.contexts.find(item => item.name === 'codebridge:execution-state').text
    assert.match(state, retired ? /当前没有可续用的执行环境/ : /已保留执行环境/)
  })
}

for (const unload of [false, true]) {
  test('cleanup failure preview drains before ' + (unload ? 'plugin unload' : 'the successor starts'), { timeout: 5000 }, async t => {
    const f = await setup(t)
    const saving = f.gate(), finishSaving = f.gate()
    f.ctx.provide('spillStore', {
      saveText: async request => {
        saving.resolve()
        await finishSaving.promise
        return { locator: 'fixture:cleanup-report', bytes: Buffer.byteLength(request.content), retrievalHint: 'Read the fixture report' }
      },
    })
    let releases = 0
    f.runtime.releaseBehavior = async () => { if (++releases === 1) throw new Error('cleanup failed ' + 'x'.repeat(5000)) }
    f.runtime.behavior = async () => ({ output: [{ type: 'text', text: 'completed' }], value: 17 })
    const pending = execute(f, { retainState: false, maxInlineBytes: 1024 })
    await saving.promise
    let disposed = false
    const later = unload ? f.plugin.dispose().then(() => { disposed = true }) : execute(f, { retainState: true })
    await checkpoint()
    assert.equal(f.runtime.requests.length, 1)
    assert.equal(disposed, false)
    finishSaving.resolve()
    const result = failed(await pending, /fixture:cleanup-report/)
    assert.equal(result.error.info.code, 'CODEBRIDGE_EXEC_FAILED')
    if (unload) { await later; assert.equal(disposed, true) }
    else assert.equal(ok(await later).result, 17)
  })
}

test('session state owners are reused per session and executions are serialized', { timeout: 5000 }, async t => {
  const f = await setup(t)
  const started = f.gate()
  const release = f.gate()
  const owners = []
  let calls = 0
  f.runtime.behavior = async request => {
    owners.push(request.stateOwner)
    calls++
    if (calls === 1) {
      started.resolve()
      await release.promise
    }
    return { output: [], value: calls }
  }
  const first = execute(f, { code: 'return 1' })
  await started.promise
  const second = execute(f, { code: 'return 2' })
  await checkpoint()
  assert.equal(calls, 1)
  release.resolve()
  assert.equal(ok(await first).result, 1)
  assert.equal(ok(await second).result, 2)
  assert.equal(owners.length, 2)
  assert.equal(owners[0], owners[1])
})

test('session state owners are isolated and released with their sessions', { timeout: 5000 }, async t => {
  const f = await setup(t)
  const other = await f.mintAgent('agent-b')
  const owners = []
  f.runtime.behavior = async request => {
    owners.push(request.stateOwner)
    return { output: [], value: 'ok' }
  }
  assert.equal(ok(await execute(f)).result, 'ok')
  assert.equal(ok(await execute(f, {}, { agent: other.agent })).result, 'ok')
  assert.equal(owners.length, 2)
  assert.notEqual(owners[0], owners[1])
  f.ctx.emit('session/disposed', f.agent.session)
  await checkpoint()
  assert.equal(f.runtime.released.includes(owners[0]), true)
  assert.equal(f.runtime.released.includes(owners[1]), false)
})

test('disposed session identities cannot recreate owners; a restored session with the same id is independent', { timeout: 5000 }, async t => {
  const f = await setup(t)
  const untouched = await f.mintAgent('untouched')
  f.ctx.emit('session/disposed', untouched.agent.session)
  failed(await execute(f, {}, { agent: untouched.agent }), /会话状态已释放/)
  assert.equal(f.runtime.requests.length, 0)
  ok(await execute(f))
  const owner = f.runtime.requests[0].stateOwner
  f.detachSession()
  await checkpoint()
  assert.deepEqual(f.runtime.released, [owner])
  failed(await execute(f), /会话状态已释放/)
  const restored = await f.mintAgent(f.agent.session.id)
  ok(await execute(f, {}, { agent: restored.agent }))
  assert.notEqual(f.runtime.requests[1].stateOwner, owner)
  f.ctx.emit('session/disposed', f.agent.session)
  await checkpoint()
  assert.deepEqual(f.runtime.released, [owner], 'a repeated old disposal cannot release the restored owner')
})

test('queued cancellation settles promptly without allowing its successor to bypass body and log drainage', { timeout: 5000 }, async t => {
  const f = await setup(t)
  const other = await f.mintAgent('agent-b')
  const started = f.gate(), releaseBody = f.gate(), logEntered = f.gate(), releaseLog = f.gate()
  register(f, 'slow', { execute: async () => { started.resolve(); await releaseBody.promise; return 'first' } })
  f.ctx.on('tools/ptc-dispatch-log', async (_dispatch, next) => { logEntered.resolve(); await releaseLog.promise; return next() })
  f.runtime.behavior = async request => ({ output: [], value: f.runtime.requests.length === 1 ? await functions(request).slow({ value: 'first' }) : 'next' })
  const first = execute(f)
  await started.promise
  const controller = new AbortController()
  let cancelled = false
  const queued = execute(f, {}, { signal: controller.signal }).then(result => { cancelled = true; return result })
  await checkpoint()
  controller.abort(new Error('cancel queued execution'))
  await checkpoint()
  assert.equal(cancelled, true, 'queued exec must not wait for the non-cooperative predecessor')
  failed(await queued)
  const successor = execute(f)
  assert.equal(ok(await execute(f, {}, { agent: other.agent })).result, 'next')
  await checkpoint()
  assert.equal(f.runtime.requests.length, 2, 'another session may run, but the successor must stay queued')
  releaseBody.resolve()
  await logEntered.promise
  await checkpoint()
  assert.equal(f.runtime.requests.length, 2, 'cancelled queue nodes cannot bypass durable logging')
  releaseLog.resolve()
  assert.equal(ok(await first).result, 'first')
  assert.equal(ok(await successor).result, 'next')
  assert.equal(f.runtime.requests.length, 3)
  assert.equal(f.runtime.requests[0].stateOwner, f.runtime.requests[2].stateOwner)
})

for (const replacement of [false, true]) {
  test(`queued execution uses the admitted provider generation when runtime is ${replacement ? 'replaced' : 'missing'}`, { timeout: 5000 }, async t => {
    const f = await setup(t)
    const old = f.runtime
    const started = f.gate(), release = f.gate()
    old.behavior = async () => { started.resolve(); await release.promise; return { output: [], value: 'old' } }
    const first = execute(f)
    await started.promise
    const queued = execute(f)
    await checkpoint()
    await f.removeRuntime()
    const current = replacement ? await f.installRuntime() : undefined
    if (current) current.behavior = async () => ({ output: [], value: 'current' })
    const assembly = await f.ctx.systemPrompt.assemble({ scope: f.agent, agent: f.agent })
    assert.match(assembly.contexts.find(item => item.name === 'codebridge:execution-state').text, /当前没有可续用的执行环境/)
    release.resolve()
    assert.equal(ok(await first).result, 'old')
    if (current) {
      assert.equal(ok(await queued).result, 'current')
      assert.equal(current.requests[0].stateOwner, old.requests[0].stateOwner)
    } else failed(await queued, /PTC.*运行时/)
    assert.equal(old.requests.length, 1)
    f.ctx.emit('session/disposed', f.agent.session)
    await checkpoint()
    assert.deepEqual(old.released, [old.requests[0].stateOwner], 'missing/replaced provider must not silently lose the original owner')
    if (current) assert.deepEqual(current.released, [old.requests[0].stateOwner])
  })
}

test('session disposal and unload share one release after active subcalls and durable logs finish', { timeout: 5000 }, async t => {
  const f = await setup(t)
  const started = f.gate(), aborted = f.gate(), releaseBody = f.gate(), logEntered = f.gate(), releaseLog = f.gate(), releasing = f.gate(), releaseOwner = f.gate()
  register(f, 'slow', { execute: async (_args, exec) => { exec.signal.addEventListener('abort', () => aborted.resolve(), { once: true }); started.resolve(); await releaseBody.promise; return 'finished' } })
  f.ctx.on('tools/ptc-dispatch-log', async (_dispatch, next) => { logEntered.resolve(); await releaseLog.promise; return next() })
  f.runtime.behavior = async request => {
    request.signal.addEventListener('abort', () => f.ctx.emit('session/disposed', f.agent.session), { once: true })
    await functions(request).slow({ value: 'x' }).catch(() => undefined)
    return { output: [] }
  }
  f.runtime.releaseBehavior = async () => {
    assert.equal(f.events.filter(event => event.type === 'tool/ptc-dispatch').length, 1)
    releasing.resolve()
    await releaseOwner.promise
  }
  const pending = execute(f)
  await started.promise
  f.ctx.emit('session/disposed', f.agent.session)
  f.ctx.emit('session/disposed', f.agent.session)
  let disposed = false
  const disposal = f.plugin.dispose().then(() => { disposed = true })
  await aborted.promise
  await checkpoint()
  assert.deepEqual(f.runtime.released, [])
  assert.equal(disposed, false)
  releaseBody.resolve()
  await logEntered.promise
  await checkpoint()
  assert.deepEqual(f.runtime.released, [], 'owner cannot release while a child durable log is pending')
  releaseLog.resolve()
  await releasing.promise
  failed(await pending)
  assert.equal(disposed, false, 'unload must await the release already started by session disposal')
  assert.equal(f.runtime.released.length, 1)
  releaseOwner.resolve()
  await disposal
  assert.equal(f.runtime.released.length, 1)
})

test('release failures remain observable for every provider and unload still awaits other owners', { timeout: 5000 }, async t => {
  const f = await setup(t)
  const warnings = []
  f.ctx.logger.exporter({ levels: { default: 3 }, export: message => { if (message.type === 'warn') warnings.push(message.args.join(' ')) } })
  ok(await execute(f))
  const old = f.runtime, owner = old.requests[0].stateOwner
  old.releaseBehavior = async () => { throw new Error('old generation cleanup failed') }
  await f.removeRuntime()
  const current = await f.installRuntime()
  ok(await execute(f))
  const other = await f.mintAgent('agent-b')
  ok(await execute(f, {}, { agent: other.agent }))
  const releasingOther = f.gate(), releaseOther = f.gate()
  current.releaseBehavior = async released => {
    if (released !== owner) { releasingOther.resolve(); await releaseOther.promise; throw new Error('other owner cleanup failed') }
    throw new Error('current generation cleanup failed')
  }
  f.ctx.emit('session/disposed', f.agent.session)
  await checkpoint()
  assert.equal(warnings.some(message => message.includes('old generation cleanup failed')), true)
  assert.equal(warnings.some(message => message.includes('current generation cleanup failed')), true)
  let disposed = false
  const disposal = f.plugin.dispose().then(() => { disposed = true })
  await releasingOther.promise
  await checkpoint()
  assert.equal(disposed, false, 'one failed owner must not short-circuit the remaining cleanup')
  releaseOther.resolve()
  await disposal
  assert.equal(warnings.some(message => message.includes('other owner cleanup failed')), true)
  assert.deepEqual(old.released, [owner])
  assert.deepEqual(current.released, [owner, current.requests[1].stateOwner], 'failed releases must not be retried by concurrent unload')
})

test('nested image, additional context and concludesTurn are deferred to outer result', { timeout: 5000 }, async t => {
  const f = await setup(t)
  const image = { type: 'image', attachment: { attachmentId: `sha256:${'a'.repeat(64)}`, mediaType: 'image/png', bytes: 1, width: 1, height: 1 } }
  f.ctx.tools.register(defineContentToolFixture({ name: 'picture', description: 'Fixture picture', parameters: {}, execute: async (_args, exec) => { exec.concludeTurn(); return [image] } }))
  const extra = createUserMessage({ content: [{ type: 'text', text: 'deferred note' }], source: { kind: 'ptc-mode' } })
  f.ctx.on('tools/post-execute', async (exec, _result, next) => exec.name === 'picture' ? { kind: 'accept', additionalContexts: [extra] } : next())
  f.runtime.behavior = async request => { await functions(request).picture({}); return { output: [], value: 'done' } }
  const result = await execute(f)
  ok(result)
  assert.equal(result.concludesTurn, true)
  assert.equal(result.additionalContexts.length, 2)
  assert.deepEqual(result.additionalContexts[0].content, [image])
  assert.equal(result.additionalContexts[0].source.kind, 'ptc-mode')
  assert.deepEqual(result.additionalContexts[1], extra)
})

test('post-execute rejection removes nested images and terminal conclusion', { timeout: 5000 }, async t => {
  const f = await setup(t)
  f.ctx.tools.register(defineContentToolFixture({
    name: 'picture', description: 'Fixture picture', parameters: {},
    execute: async (_args, exec) => { exec.concludeTurn(); return [{ type: 'image', attachment: { attachmentId: `sha256:${'b'.repeat(64)}`, mediaType: 'image/png', bytes: 1, width: 1, height: 1 } }] },
  }))
  f.ctx.on('tools/post-execute', async (exec, _result, next) => exec.name === 'picture' ? { kind: 'block', feedback: [{ type: 'text', text: 'image denied' }] } : next())
  f.runtime.behavior = async request => { await assert.rejects(functions(request).picture({}), /image denied/); return { output: [], value: 'recovered' } }
  const result = await execute(f)
  ok(result)
  assert.equal(result.concludesTurn, undefined)
  assert.equal(result.additionalContexts?.length ?? 0, 0)
})

// Timeout is a provider outcome injected through the seam, not a wall-clock sleep.
for (const outcome of ['cancel', 'early return', 'timeout']) {
  test(`${outcome} aborts active subcall, abandons queue and drains body plus log before settlement`, { timeout: 5000 }, async t => {
    const f = await setup(t)
    const started = f.gate(), aborted = f.gate(), releaseBody = f.gate(), runtimeFinish = f.gate(), logEntered = f.gate(), releaseLog = f.gate()
    const seen = []
    let bindingCalls
    register(f, 'slow', {
      isConcurrencySafe: () => true,
      execute: async (args, exec) => { seen.push(args.value); exec.signal.addEventListener('abort', () => aborted.resolve(), { once: true }); started.resolve(); await releaseBody.promise; return args.value },
    })
    f.ctx.on('tools/ptc-dispatch-log', async (_dispatch, next) => { logEntered.resolve(); await releaseLog.promise; return next() })
    f.runtime.behavior = async request => {
      bindingCalls = Promise.allSettled([functions(request).slow({ value: 'first' }), functions(request).slow({ value: 'queued' })])
      await runtimeFinish.promise
      return outcome === 'early return' ? { output: [], value: 'returned' } : { output: [{ type: 'text', text: 'before stop' }], error: { kind: outcome === 'timeout' ? 'timeout' : 'abort', message: 'controlled stop' } }
    }
    const controller = new AbortController()
    let settled = false
    const pending = execute(f, { timeoutMs: 75 }, { signal: controller.signal }).then(result => { settled = true; return result })
    await started.promise
    if (outcome === 'cancel') controller.abort(new Error('user cancel'))
    runtimeFinish.resolve()
    await aborted.promise
    await checkpoint()
    assert.equal(settled, false, 'must await a non-cooperative in-flight body')
    assert.deepEqual(seen, ['first'])
    releaseBody.resolve()
    await logEntered.promise
    await checkpoint()
    assert.equal(settled, false, 'must await durable logging too')
    releaseLog.resolve()
    const result = await pending
    if (outcome === 'early return') assert.equal(ok(result).result, 'returned')
    else failed(result, outcome === 'timeout' ? /timeout/ : undefined)
    await bindingCalls
    assert.deepEqual(seen, ['first'])
    assert.equal(f.events.filter(event => event.type === 'tool/ptc-dispatch').length, 1)
    assert.equal(f.runtime.requests[0].signal.aborted, true)
  })
}

test('permission changes cancel matching sessions; replacement waits for drainage, other agents proceed', { timeout: 5000 }, async t => {
  const f = await setup(t)
  const other = await f.mintAgent('agent-b')
  const started = f.gate(), aborted = f.gate(), release = f.gate()
  register(f, 'slow', { execute: async (_args, exec) => { exec.signal.addEventListener('abort', () => aborted.resolve(), { once: true }); started.resolve(); await release.promise; return 'old finished' } })
  let calls = 0
  f.runtime.behavior = async request => {
    if (++calls === 1) {
      const child = functions(request).slow({ value: 'old' }).catch(() => undefined)
      await new Promise(resolve => request.signal.addEventListener('abort', resolve, { once: true }))
      await child
      return { output: [], error: { kind: 'abort', message: 'policy changed' } }
    }
    return { output: [], value: request.cwd }
  }
  const old = execute(f)
  await started.promise
  f.changeMode(other.agent, 'read-only')
  assert.equal(f.runtime.requests[0].signal.aborted, false)
  f.changeMode(f.agent, 'read-only')
  await aborted.promise
  const replacement = execute(f)
  assert.equal(ok(await execute(f, {}, { agent: other.agent })).result, other.agent.session.header.cwd)
  await checkpoint()
  assert.equal(calls, 2, 'same-session replacement cannot enter runtime before old resources drain')
  release.resolve()
  failed(await old)
  assert.equal(ok(await replacement).result, f.agent.session.header.cwd)
  assert.equal(calls, 3)
  assert.equal(f.runtime.requests[2].sandboxPolicy.mode, 'read-only')
})

test('unload aborts and awaits active calls, unregisters plugin tools and preserves native tools', { timeout: 5000 }, async t => {
  const f = await setup(t)
  const started = f.gate(), aborted = f.gate(), release = f.gate()
  register(f)
  register(f, 'slow', { execute: async (_args, exec) => { exec.signal.addEventListener('abort', () => aborted.resolve(), { once: true }); started.resolve(); await release.promise; return 'drained' } })
  f.runtime.behavior = async request => { await functions(request).slow({ value: 'x' }).catch(() => undefined); return { output: [] } }
  const pending = execute(f)
  await started.promise
  let disposed = false
  const disposal = f.plugin.dispose().then(() => { disposed = true })
  await aborted.promise
  await checkpoint()
  assert.equal(disposed, false)
  release.resolve()
  failed(await pending)
  await disposal
  assert.equal(f.ctx.tools.get('codebridge_exec', f.agent), undefined)
  assert.equal(f.ctx.tools.get('codebridge_tools', f.agent), undefined)
  assert.equal(ok(await invoke(f, 'echo', { value: 'still native' })), 'still native')
})

test('agent-scoped tools, restrictions, directories and dispatch events remain isolated', { timeout: 5000 }, async t => {
  const f = await setup(t)
  const other = await f.mintAgent('agent-b')
  register(f, 'only_a', {}, f.scope.ctx)
  register(f, 'only_b', {}, other.scope.ctx)
  register(f, 'shared')
  f.scope.ctx.tools.restrict({ deny: ['shared'] })
  const a = ok(await invoke(f, 'codebridge_tools', { names: ['only_a', 'only_b', 'shared'] }))
  const b = ok(await invoke(f, 'codebridge_tools', { names: ['only_a', 'only_b', 'shared'] }, { agent: other.agent }))
  assert.deepEqual(a.tools.map(tool => tool.name), ['only_a'])
  assert.deepEqual(b.tools.map(tool => tool.name), ['only_b', 'shared'])
  f.runtime.behavior = async request => {
    const expected = request.cwd === f.agent.session.header.cwd ? 'only_a' : 'only_b'
    assert.equal(functions(request)[expected === 'only_a' ? 'only_b' : 'only_a'], undefined)
    return { output: [], value: await functions(request)[expected]({ value: expected }) }
  }
  assert.equal(ok(await execute(f)).result, 'only_a')
  assert.equal(ok(await execute(f, {}, { agent: other.agent })).result, 'only_b')
  assert.deepEqual(f.events.filter(event => event.type === 'tool/ptc-dispatch').map(event => event.data.name), ['only_a'])
  assert.deepEqual(other.events.filter(event => event.type === 'tool/ptc-dispatch').map(event => event.data.name), ['only_b'])
})

test('missing runtime leaves query available and execution fails actionably', { timeout: 5000 }, async t => {
  const f = await setup(t, { runtime: false })
  register(f)
  assert.equal(ok(await invoke(f, 'codebridge_tools', { names: ['echo'] })).tools[0].name, 'echo')
  failed(await execute(f), /PTC.*运行时.*@deepseek-ai\/dsh-ptc-runtime-node/)
})

test('invalid arguments fail before runtime execution', { timeout: 5000 }, async t => {
  const f = await setup(t)
  for (const args of [{ code: '' }, { code: '  ' }, { description: '' }, { description: '  ' }, { timeoutMs: 0 }, { timeoutMs: -1 }, { timeoutMs: Infinity }, { code: 1 }]) failed(await execute(f, args))
  for (const names of [[], [''], ['  '], [1], 'echo']) failed(await invoke(f, 'codebridge_tools', { names }))
  failed(await execute(f, {}, { agent: undefined }), /代理会话/)
  assert.equal(f.runtime.requests.length, 0)
})

test('unsupported language, timeout override and unenforceable sandbox fail clearly', { timeout: 5000 }, async t => {
  for (const [options, args, pattern] of [
    [{ runtime: { language: 'python' } }, {}, /Node TypeScript/],
    [{ runtime: { programFormat: 'function-body' } }, {}, /会话级状态.*persistent-in-memory/],
    [{ runtime: { timeout: false } }, { timeoutMs: 10 }, /不支持 timeoutMs/],
    [{ runtime: { sandbox: false } }, {}, /无法实施.*workspace-write/],
  ]) await t.test(pattern.source, async subtest => { const f = await setup(subtest, options); failed(await execute(f, args), pattern); assert.equal(f.runtime.requests.length, 0) })
  await t.test('unconfined provider permitted in danger-full-access', async subtest => {
    const f = await setup(subtest, { runtime: { sandbox: false }, mode: 'danger-full-access' })
    ok(await execute(f))
    assert.equal(f.runtime.lastRequest.sandboxPolicy, undefined)
  })
})

test('runtime errors retain failure kind, message, logs and sandbox diagnostics', { timeout: 5000 }, async t => {
  const f = await setup(t)
  f.runtime.behavior = async () => ({ output: [{ type: 'text', text: 'before failure' }, { type: 'text', text: 'second log' }], error: { kind: 'worker-exit', message: 'worker unavailable' }, sandbox: { mode: 'workspace-write', denied: true, enforcement: 'partial' } })
  const result = failed(await execute(f), /worker-exit.*worker unavailable/s)
  assert.equal(result.error.info.code, 'CODEBRIDGE_EXEC_FAILED')
  assert.match(result.error.message, /before failure.*second log/s)
  assert.match(result.error.message, /workspace-write.*拒绝.*部分实施/s)
})

test('failed durable append cannot be hidden by catching binding rejection', { timeout: 5000 }, async t => {
  const f = await setup(t)
  register(f)
  const append = f.agent.session.append
  f.agent.session.append = (type, data) => { if (type === 'tool/ptc-dispatch') throw new Error('durable append failed'); return append(type, data) }
  f.runtime.behavior = async request => { await functions(request).echo({ value: 'x' }).catch(() => undefined); return { output: [], value: 'not success' } }
  failed(await execute(f), /durable append failed/)
})

test('log transformation failure keeps original content and canonical binding value', { timeout: 5000 }, async t => {
  const f = await setup(t)
  register(f)
  f.ctx.on('tools/ptc-dispatch-log', () => { throw new Error('log transform failed') })
  f.runtime.behavior = async request => ({ output: [], value: await functions(request).echo({ value: 'original' }) })
  assert.equal(ok(await execute(f)).result, 'original')
  assert.deepEqual(f.events.find(event => event.type === 'tool/ptc-dispatch').data.content, [{ type: 'text', text: 'display:original' }])
})

test('permission revocation while resolving cwd prevents runtime startup and waits for directory work', { timeout: 5000 }, async t => {
  let entered, release
  const f = await setup(t, { ensure: async agent => { entered.resolve(); await release.promise; return agent.session.header.cwd } })
  entered = f.gate()
  release = f.gate()
  let settled = false
  const pending = execute(f).then(result => { settled = true; return result })
  await entered.promise
  f.changeMode(f.agent, 'read-only')
  await checkpoint()
  assert.equal(settled, false)
  assert.equal(f.ensured[0].signal.aborted, true)
  assert.equal(f.runtime.requests.length, 0)
  release.resolve()
  failed(await pending)
  assert.equal(f.runtime.requests.length, 0)
})

test('captured bindings cannot bypass a later agent tool restriction', { timeout: 5000 }, async t => {
  const f = await setup(t)
  const seen = []
  register(f, 'echo', { execute: async args => { seen.push(args.value); return args.value } })
  f.runtime.behavior = async request => {
    assert.equal(typeof functions(request).echo, 'function')
    const lift = f.scope.ctx.tools.restrict({ deny: ['echo'] })
    try { await assert.rejects(functions(request).echo({ value: 'denied' })) } finally { lift() }
    return { output: [], value: await functions(request).echo({ value: 'restored' }) }
  }
  assert.equal(ok(await execute(f)).result, 'restored')
  assert.deepEqual(seen, ['restored'])
})

test('provider contract rejection is a tool failure rather than an escaped rejection', { timeout: 5000 }, async t => {
  const f = await setup(t)
  f.runtime.resolve = () => { throw new Error('resolve rejected request') }
  failed(await execute(f), /resolve rejected request/)
  assert.equal(f.runtime.requests.length, 0)
  f.runtime.resolve = request => ({ ...request, timeoutMs: 120_000 })
  f.runtime.behavior = async () => { throw new Error('provider contract violation') }
  failed(await execute(f), /provider contract violation/)
})

test('renderer accepts deeply nested JSON and preserves mixed JSON escaping and empty containers', { timeout: 5000 }, async t => {
  const f = await setup(t)
  let value = 0
  for (let i = 0; i < 10_000; i++) value = [value]
  f.runtime.behavior = async () => ({ output: [], value })
  const deep = await execute(f)
  ok(deep)
  assert.equal(text(deep), `${'['.repeat(10_000)}0${']'.repeat(10_000)}` + '\n执行状态已保留。')
  const mixed = { quote: '"\\\n\t', empty: [], object: {}, values: [null, true, false, -1.5, { nested: '中文' }] }
  f.runtime.behavior = async () => ({ output: [], value: mixed })
  const result = await execute(f)
  assert.deepEqual(ok(result).result, mixed)
  assert.equal(text(result), JSON.stringify(mixed) + '\n执行状态已保留。')
})
