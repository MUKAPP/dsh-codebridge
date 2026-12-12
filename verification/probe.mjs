import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { createScope } from '@deepseek-ai/dsh-scope'
import { setSandboxMode } from '@deepseek-ai/dsh-sandbox-policy'
import { defineTool } from '@deepseek-ai/dsh-tools'

export const name = 'codebridge-verification'
export const inject = ['tools', 'sessions', 'sessionData', 'ptcRuntime', 'workingDirectory', 'sandboxPolicy']

export function apply(ctx) {
  const ready = ctx.get('appReady')
  const exit = ctx.get('appExit')
  if (!ready || !exit) throw new Error('Verification must run through the dsh profile launcher')
  const events = []
  ctx.on('session/event', (_session, event) => { events.push(event) }, { global: true })
  ctx.tools.register(defineTool({
    name: 'verify_double', description: 'Double a number in the verification host.',
    parameters: { value: { type: 'number', required: true } },
    output: { schema: { type: 'number' }, render: (_args, value) => [{ type: 'text', text: `Rendered: ${value}` }] },
    async execute({ value }) { return value * 2 },
  }))
  ctx.tools.register(defineTool({
    name: 'verify_denied', description: 'Must be denied by the verification guard.', parameters: {},
    output: { schema: { type: 'null' }, render: () => [] },
    async execute() { throw new Error('guard did not run') },
  }))
  ctx.tools.guard(exec => exec.name === 'verify_denied' ? 'verification policy denial' : undefined)

  const run = async () => {
    assert(ctx.tools.get('codebridge_exec'), 'CodeBridge bundle did not activate')
    const data = await ctx.sessionData.create(SessionId('codebridge-verification'), { cwd: process.cwd() })
    const session = ctx.sessions.prepare(data, { mode: 'create' })
    await data.flush()
    const disposeSession = ctx.effect(function* () {
      yield () => data.close()
      yield ctx.sessions.enter(session)
      ctx.sessions.announce(session)
    }, 'verification session')
    const agent = { id: session.id, session, ctx }
    const scope = createScope(ctx, agent)
    agent.ctx = scope.ctx
    let call = 0
    const invoke = async (name, args) => {
      const batch = await ctx.tools.execute({
        calls: [{ type: 'tool-call', id: ToolCallId(`verify-${++call}`), name, arguments: JSON.stringify(args) }],
        agent, signal: new AbortController().signal,
      })
      return batch.results[0].result
    }
    const exec = (code, timeoutMs, retainState = true) => invoke('codebridge_exec', {
      description: 'CodeBridge independent profile verification', code, retainState,
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
    })
    try {
      const catalog = await invoke('codebridge_tools', { names: ['verify_double', 'codebridge_exec', 'not_registered'] })
      assert.equal(catalog.isError, false, JSON.stringify(catalog))
      assert.equal(catalog.value.tools[0].output.type, 'number')
      assert.deepEqual(catalog.value.unavailable, ['codebridge_exec', 'not_registered'])
      const direct = await invoke('verify_double', { value: 2 })
      assert.equal(direct.value, 4)

      const first = await exec(`
        const doubled: number = await tools.verify_double({ value: 21 });
        let failure;
        try { await tools.verify_denied({}); }
        catch (error) { failure = { typed: error instanceof ToolCallError, name: error.name, toolName: error.toolName, message: error.message }; }
        console.log('codebridge-smoke', doubled);
        ({ doubled, failure, pid: process.pid, cwd: process.cwd(), recursive: Object.keys(tools).some(name => ['codebridge_exec', 'codebridge_tools', 'run_code'].includes(name)) });
      `)
      assert.equal(first.isError, false, JSON.stringify(first))
      assert.equal(first.value.result.doubled, 42)
      assert.notEqual(first.value.result.pid, process.pid)
      assert.equal(first.value.result.cwd, process.cwd())
      assert.equal(first.value.result.recursive, false)
      assert.deepEqual(first.value.result.failure, {
        typed: true, name: 'ToolCallError', toolName: 'verify_denied', message: 'verification policy denial',
      })
      assert(first.value.logs.some(line => line.includes('codebridge-smoke 42')))
      const starts = events.filter(event => event.type === 'tool/ptc-dispatch-start')
      const ends = events.filter(event => event.type === 'tool/ptc-dispatch')
      assert.equal(starts.length, 2)
      assert.equal(ends.length, 2)
      assert.deepEqual(starts.map(event => event.data.subCallId), ends.map(event => event.data.subCallId))
      assert(ends[1].data.isError)

      const deep = await exec('let value = 0; for (let i = 0; i < 10000; i++) value = [value]; value;')
      assert.equal(deep.isError, false, deep.error?.message)
      assert.equal(deep.content[0].text, '['.repeat(10000) + '0' + ']'.repeat(10000) + '\n执行状态已保留。')
      const timeout = await exec('while (true) {}', 1500)
      assert.equal(timeout.isError, true)
      assert.match(timeout.error.message, /timeout/)
      assert.equal((await exec('7')).value.result, 7)
      const firstState = await exec('globalThis.codebridgeMemory = 1; true')
      assert.equal(firstState.value.result, true)
      const secondState = await exec('globalThis.codebridgeMemory')
      assert.equal(secondState.value.result, 1)
      const persistentCell = await exec(`
        const persistedValues = [3, 4]
        function persistedTotal() { return persistedValues.reduce((sum, value) => sum + value, 0) }
        ({ values: persistedValues, total: persistedTotal() })
      `)
      assert.deepEqual(persistentCell.value.result, { values: [3, 4], total: 7 })
      const persistentNext = await exec('persistedTotal() + persistedValues.length')
      assert.equal(persistentNext.value.result, 9)
      const dynamicImport = await exec("const pathModule = await import('node:path'); pathModule.basename('/tmp/kept.txt')")
      assert.equal(dynamicImport.value.result, 'kept.txt')
      const consumed = await exec('persistedTotal() + persistedValues.length', undefined, false)
      assert.equal(consumed.value.result, 9)
      assert.equal(consumed.value.stateRetained, false)
      const discarded = await exec("({ data: typeof persistedValues, fn: typeof persistedTotal, module: typeof pathModule })")
      assert.deepEqual(discarded.value.result, { data: 'undefined', fn: 'undefined', module: 'undefined' })
      const transient = await invoke('codebridge_exec', { code: 'const temporaryValue = 71; temporaryValue', description: 'Verify default release' })
      assert.equal(transient.isError, false, JSON.stringify(transient))
      assert.equal(transient.value.stateRetained, false)
      assert.equal((await exec('typeof temporaryValue')).value.result, 'undefined')
      setSandboxMode(session, 'read-only')
      const confined = await exec(`
        const fs = await import('node:fs/promises');
        let confinedResult;
        try { await fs.writeFile('codebridge-denied.txt', 'must not be written'); confinedResult = { denied: false }; }
        catch (error) { confinedResult = { denied: true, code: error.code }; }
        confinedResult;
      `)
      assert.equal(confined.isError, false, JSON.stringify(confined))
      assert.equal(confined.value.sandbox.mode, 'read-only')
      assert.equal(confined.value.result.denied, true)
      assert(['EACCES', 'EPERM'].includes(confined.value.result.code), JSON.stringify(confined.value.result))
      setSandboxMode(session, 'danger-full-access')
      const evidence = {
        runtime: '0.3.0-rc.1', nativeDirect: true, catalog: true,
        hostPid: process.pid, childPid: first.value.result.pid,
        typescript: true, guardedBinding: true, typedToolError: true,
        nestedEventPairs: ends.length, timeoutAndRecovery: true, persistentSessionMemory: true, perCallRetention: true, defaultRelease: true,
        readOnlyWriteDenied: true, enforcement: confined.value.sandbox.enforcement,
      }
      await writeFile(join(process.env.DSH_HOME, 'evidence.json'), JSON.stringify(evidence, null, 2) + '\n')
      process.stdout.write(`CODEBRIDGE_VERIFIED ${JSON.stringify(evidence)}\n`)
    } finally {
      await scope.dispose()
      await disposeSession()
    }
  }
  ctx.effect(() => ready.onReady(() => {
    void run().then(() => exit(0), error => {
      console.error(error)
      exit(1)
    })
  }), 'CodeBridge verification driver')
}
