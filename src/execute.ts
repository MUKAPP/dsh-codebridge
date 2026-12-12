import { isDeepStrictEqual } from 'node:util'
import type { Context } from '@deepseek-ai/cordis'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import type { PtcOutput, PtcRunResult } from '@deepseek-ai/dsh-ptc-runtime'
import { defineTool, TOOL_ABORTED, type ToolExecution } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-working-directory'
import { EXEC_NAME } from './catalog.js'
import { CallLifecycle } from './lifecycle.js'
import type { Config } from './config.js'
import { SnapshotExecutionError, type SessionSnapshotStore, type SnapshotStatus } from './state.js'
import { SerialDispatch } from './dispatch.js'
import { RUNTIME_MISSING_MESSAGE, REPL_REQUIRED_MESSAGE } from './diagnostics.js'
import { runtimeFailureInvalidatesState, runtimeFailureText, stageFailure } from './errors.js'
import { DEFAULT_INLINE_BYTES, MAX_INLINE_BYTES, preparePreview, previewSchema, renderCapturedOutput, renderExecutionContent, renderExecutionOutput, renderPreview, type ExecutionOutput } from './output.js'

/** 创建普通 native 工具，不改变宿主工具展示模式。 */
export function createExecuteTool(ctx: Context, lifecycle: CallLifecycle, snapshots: SessionSnapshotStore, config: Config) {
  const directories = ctx.workingDirectory
  const inspections = new WeakMap<ToolExecution, { output: PtcOutput[]; value?: ExecutionOutput; failure?: string; prependOutput?: boolean }>()
  return defineTool({
    name: EXEC_NAME,
    description: '在 Node.js TypeScript/JavaScript REPL 中直接运行代码或编排工具。适用场景：① 直接运行 JS/TS 代码（精确计算、数据/文本/正则处理、脚本原型验证或调用 Node API 处理本地数据，无需调用 tools 或先查 codebridge_tools）；② 编排两个及以上工具、循环、条件分支、批量筛选、分页处理或汇总。单步读写或查询可直接调用原生工具。支持顶层 await 与末表达式（仅可擦除 TS 语法，无 enum/namespace），不支持顶层 return 和静态 import/export，导入模块用 await import(...)。console.log 写入 logs，非 undefined 的末表达式须为无损 JSON（对象字面量用 ({...})，不返回值用 void 0）。tools.<工具名>(参数) 仅绑定当前代理可见工具，须 await 且串行执行，返回规范 JSON，失败抛 ToolCallError（name、toolName、message）；需查参数或规范输出结构时用 codebridge_tools 的 names 精确查询，未知工具名再用 query，查环境用 diagnostics:true。只返回任务需要的数据；输出过大时自动返回预览与全文取回位置。相对路径基于当前会话目录，process.env 启动时为空；文件、网络和子进程沿用宿主沙箱策略。当前环境与恢复情况见 CodeBridge 代码执行状态提示；取消、超时、权限变化或运行时重启可能清空状态。',
    parameters: {
      code: { type: 'string', required: true, description: 'JavaScript/TypeScript REPL 源码（不支持顶层 return 和静态 import；非 undefined 的末表达式须为无损 JSON）。已有绑定是否可复用，以当前 CodeBridge 代码执行状态提示和最近一次工具结果为准。' },
      description: { type: 'string', required: true, description: '简短说明本次执行的任务。' },
      retainState: { type: 'boolean', description: '默认 false。true 时在执行后保留变量、函数和导入供后续调用复用；false 时仍可使用此前保留或恢复的数据，收尾后释放环境并清除恢复基线。后续需要复用时用 true，最后一步用 false。' },
      isolated: { type: 'boolean', description: '默认 false。true 时在独立的临时 REPL 执行，收尾后丢弃本次状态，不读取或修改共享环境与重启快照。适合插入一次性任务后继续使用原环境。不能与 retainState: true 或 resetState: true 同用；文件、网络与工具仍沿用当前会话权限。' },
      resetState: { type: 'boolean', description: '默认 false。true 时先释放本会话的共享 REPL 并清除重启恢复基线，再执行 code。仅清除可运行 void 0；不能与 isolated: true 同用。' },
      timeoutMs: { type: 'number', description: '正数毫秒超时（含子工具与审批等待），默认值和上限由 CodeBridge 专用 Node 运行时配置决定。' },
      maxInlineBytes: { type: 'integer', description: '展示正文的 UTF-8 字节预算，默认 32768，范围 1024–262144，不含预览提示。不改变运行时输出硬上限；全文无法保存时保留原文。' },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          stateRetained: { type: 'boolean', required: true },
          isolated: { type: 'boolean', enum: [true], description: '本次使用临时 REPL；stateRetained 只描述本次，不表示共享环境已释放。' },
          logs: { type: 'array', required: true, items: { type: 'string' } },
          outputTruncated: { type: 'boolean' },
          result: { type: 'json' },
          preview: previewSchema,
          snapshot: {
            type: 'object', additionalProperties: false,
            properties: {
              saved: { type: 'boolean', required: true },
              restored: { type: 'array', items: { type: 'string' } },
              omitted: { type: 'array', required: true, items: { type: 'string' } },
              warning: { type: 'string' },
            },
          },
          sandbox: {
            type: 'object', additionalProperties: false,
            properties: {
              mode: { type: 'string', required: true, enum: ['read-only', 'workspace-write', 'danger-full-access'] },
              denied: { type: 'boolean', required: true },
              enforcement: { type: 'string', enum: ['full', 'partial'] },
            },
          },
        },
      },
      render: (_args, value) => [{ type: 'text', text: renderExecutionOutput(value) }],
    },
    async execute(args, exec) {
      if (args.code.trim().length === 0 || args.description.trim().length === 0) {
        throw new Error('code 和 description 必须是非空字符串。')
      }
      if (args.timeoutMs !== undefined && (!Number.isFinite(args.timeoutMs) || args.timeoutMs <= 0)) {
        throw new Error('timeoutMs 必须是正的有限数值。')
      }
      const maxInlineBytes = args.maxInlineBytes ?? DEFAULT_INLINE_BYTES
      if (!Number.isSafeInteger(maxInlineBytes) || maxInlineBytes < 1024 || maxInlineBytes > MAX_INLINE_BYTES) {
        throw new Error(`maxInlineBytes 必须是 1024–${MAX_INLINE_BYTES} 范围内的整数。`)
      }
      const retainState = args.retainState ?? false
      const isolated = args.isolated === true
      if (isolated && retainState) throw new Error('isolated: true 不能与 retainState: true 同用。')
      const reset = args.resetState === true
      if (isolated && reset) throw new Error('isolated: true 不能与 resetState: true 同用。')
      const onCleanupFailure = async (error: unknown, completedOutput: ExecutionOutput | undefined): Promise<never> => {
        if (completedOutput === undefined) throw error
        const { stateRetained: _state, preview: _preview, ...output } = completedOutput
        const text = 'CodeBridge 释放执行状态失败；用户代码已执行，不会重跑。\n'
          + String(error) + '\n已完成的代码输出：\n' + renderExecutionOutput(output)
        const failure = {
          logs: output.logs, error: String(error),
          ...(output.outputTruncated ? { outputTruncated: true } : {}),
          ...(output.result === undefined ? {} : { result: output.result }),
          ...(output.snapshot === undefined ? {} : { snapshot: { ...output.snapshot } }),
          ...(output.sandbox === undefined ? {} : { sandbox: { ...output.sandbox } }),
        }
        const preview = exec.signal.aborted ? undefined
          : await preparePreview(ctx, exec, exec.signal, text, failure, maxInlineBytes)
        const message = preview === undefined ? text : 'CodeBridge 释放执行状态失败；用户代码已执行，不会重跑。\n' + renderPreview(preview)
        const selected = inspections.get(exec)
        if (selected !== undefined) inspections.set(exec, { output: selected.output.filter(block => block.type === 'image'), failure: message })
        throw new HarnessError(message, 'CODEBRIDGE_EXEC_FAILED')
      }
      return lifecycle.run(exec, isolated ? 'isolated' : retainState, async (signal, policy, stateOwner, runtime, invalidateState, policyWarning) => {
        let stateRetained = retainState
        const invalidate = () => { stateRetained = false; invalidateState() }
        if (runtime === undefined) throw new HarnessError(RUNTIME_MISSING_MESSAGE, 'CODEBRIDGE_RUNTIME_UNAVAILABLE')
        if (runtime.language !== 'typescript') throw new Error('CodeBridge 只支持 Node TypeScript 运行时。')
        if (runtime.programFormat !== 'repl') throw new HarnessError(REPL_REQUIRED_MESSAGE, 'CODEBRIDGE_REPL_UNAVAILABLE')
        if (args.timeoutMs !== undefined && runtime.timeout === undefined) throw new Error('当前运行时不支持 timeoutMs。')
        if (runtime.sandboxMode === undefined && policy.mode !== 'danger-full-access') {
          throw new Error(`当前运行时无法实施会话的 ${policy.mode} 文件权限。`)
        }
        const callId = String(exec.callId)
        let cwd: string
        try {
          cwd = await directories.ensure(exec.agent!, signal)
        } catch (error) {
          if (signal.aborted) throw new HarnessError('代码执行已取消。', TOOL_ABORTED)
          throw stageFailure('解析工作目录', callId, error)
        }
        signal.throwIfAborted()
        const recoveryEnabled = stateOwner !== undefined && config.restoreOnRestart.get()
        let recovered: Awaited<ReturnType<SessionSnapshotStore['prepare']>> | undefined
        try {
          if (recoveryEnabled) recovered = await snapshots.prepare(exec, runtime, stateOwner, cwd, policy, signal)
        } catch (error) {
          if (error instanceof SnapshotExecutionError && error.stateInvalidated) invalidate()
          throw error
        }
        if (stateOwner !== undefined && !recoveryEnabled) {
          const cleared = await snapshots.clear(exec)
          if (cleared.warning) throw new Error(cleared.warning)
        }
        signal.throwIfAborted()
        const controller = new AbortController()
        const onAbort = () => controller.abort(signal.reason)
        signal.addEventListener('abort', onAbort, { once: true })
        const recoveryWarning = [policyWarning, recovered?.warning].filter(Boolean).join(' ')
        const warningSuffix = (warning?: string): string => [recoveryWarning, warning].filter(Boolean).map(message => '\n' + message).join('')
        let result: PtcRunResult
        let dispatch: SerialDispatch
        let userExecutionStarted = false
        const clearRecovery = async (): Promise<string | undefined> => {
          if (!recoveryEnabled || !stateRetained) return undefined
          const status = await snapshots.clear(exec)
          return status.warning
        }
        try {
          dispatch = new SerialDispatch(ctx, exec, controller)
          let stage = '解析运行参数'
          try {
            const spec = runtime.resolve({
              program: args.code,
              ...(stateOwner === undefined ? {} : { stateOwner }),
              bindings: [{
                global: 'tools', functions: dispatch.functions,
                errorClass: { name: 'ToolCallError', memberNameProperty: 'toolName' },
              }],
              cwd,
              signal: controller.signal,
              ...(runtime.sandboxMode === undefined ? {} : { sandboxPolicy: policy }),
              ...(args.timeoutMs === undefined ? {} : { timeoutMs: args.timeoutMs }),
            })
            stage = '启动或执行运行时'
            userExecutionStarted = true
            result = await runtime.run(spec)
            if (result.error !== undefined && runtimeFailureInvalidatesState(result.error)) invalidate()
          } catch (error) {
            invalidate()
            if (signal.aborted) throw new HarnessError('代码执行已取消。', TOOL_ABORTED)
            throw stageFailure(stage, callId, error)
          } finally {
            await dispatch.close()
          }
        } catch (error) {
          // The user program may already have changed state; invalidate only after dispatch/log drainage.
          const warning = userExecutionStarted ? await clearRecovery() : undefined
          const suffix = warningSuffix(warning)
          if (suffix) {
            const code = signal.aborted ? TOOL_ABORTED : error instanceof HarnessError ? error.code : 'CODEBRIDGE_EXEC_FAILED'
            throw new HarnessError((error instanceof Error ? error.message : String(error)) + suffix, code)
          }
          throw error
        } finally {
          signal.removeEventListener('abort', onAbort)
        }
        if (signal.aborted) {
          const warning = await clearRecovery()
          throw new HarnessError('代码执行已取消。' + warningSuffix(warning), TOOL_ABORTED)
        }
        const capturedLogs = result.output.flatMap(block => block.type === 'text' ? [block.text] : [])
        const hasImages = result.output.some(block => block.type === 'image')
        if (result.error !== undefined) {
          const snapshotWarning = await clearRecovery()
          const recent = dispatch.lastFailure === undefined ? ''
            : `\n最近失败的子调用（可能已被代码捕获）：${dispatch.lastFailure.toolName}；调用：${dispatch.lastFailure.callId}${dispatch.lastFailure.code === undefined ? '' : `；错误码：${dispatch.lastFailure.code}`}`
          const logs = capturedLogs.length === 0 ? '' : `\n已捕获日志：\n${capturedLogs.join('')}`
          const sandbox = result.sandbox === undefined ? '' : `\n文件沙箱：${result.sandbox.mode}${result.sandbox.denied ? '，操作被拒绝' : ''}${result.sandbox.enforcement === 'partial' ? '，部分实施' : ''}。`
          const warnings = warningSuffix(snapshotWarning)
          const truncation = result.outputTruncated ? '\n运行时输出已截断。' : ''
          const text = `${runtimeFailureText(result.error, callId)}${recent}${logs}${sandbox}${warnings}${truncation}`
          const failure = {
            logs: capturedLogs, error: { ...result.error }, callId,
            ...(result.outputTruncated ? { outputTruncated: true } : {}),
            ...(warnings === '' ? {} : { snapshotWarning: warnings.trimStart() }),
            ...(dispatch.lastFailure === undefined ? {} : { lastFailedCall: { ...dispatch.lastFailure } }),
            ...(result.sandbox === undefined ? {} : { sandbox: { ...result.sandbox } }),
          }
          const preview = await preparePreview(ctx, exec, signal, text, failure, maxInlineBytes)
          const message = preview === undefined ? `${runtimeFailureText(result.error, callId)}${recent}${hasImages ? '' : logs}${sandbox}${warnings}${truncation}`
            : `代码执行失败（${result.error.kind}）；调用：${callId}${recent}${warnings}${truncation}\n${renderPreview(preview)}`
          if (hasImages) inspections.set(exec, {
            output: preview === undefined ? result.output : result.output.filter(block => block.type === 'image'),
            failure: message, prependOutput: preview === undefined,
          })
          throw new HarnessError(message, 'CODEBRIDGE_EXEC_FAILED')
        }
        let snapshot: SnapshotStatus | undefined = recovered === undefined && recoveryWarning === ''
          ? undefined : { saved: false, restored: recovered?.restored ?? [], omitted: recovered?.omitted ?? [] }
        if (recoveryEnabled && retainState) {
          const { stateInvalidated, ...captured } = await snapshots.capture(exec, runtime, stateOwner, cwd, policy, signal, args.code)
          snapshot = { ...captured, restored: recovered?.restored ?? [] }
          if (stateInvalidated) invalidate()
        }
        if (signal.aborted) {
          const warning = await clearRecovery()
          throw new HarnessError('代码执行已取消。' + warningSuffix(warning), TOOL_ABORTED)
        }
        if (snapshot !== undefined && recoveryWarning !== '') {
          snapshot.warning = snapshot.warning === undefined ? recoveryWarning : recoveryWarning + ' ' + snapshot.warning
        }
        const value = { stateRetained, ...(isolated ? { isolated: true as const } : {}), ...(snapshot === undefined ? {} : { snapshot: { ...snapshot } }), logs: capturedLogs, ...(result.outputTruncated ? { outputTruncated: true } : {}), ...(result.value === undefined ? {} : { result: result.value }), ...(result.sandbox === undefined ? {} : { sandbox: { ...result.sandbox } }) }
        const preview = await preparePreview(ctx, exec, signal, renderExecutionOutput(value), value, maxInlineBytes)
        const output = { ...value, ...(preview === undefined ? {} : { preview }) }
        if (hasImages) inspections.set(exec, { value: output, output: result.output })
        return output
      }, onCleanupFailure, reset)
    },
    projectContent(exec, result) {
      const selected = inspections.get(exec)
      inspections.delete(exec)
      if (selected === undefined) return undefined
      if (result.isError) {
        if (selected.failure !== result.error.message) return undefined
        const captured = renderCapturedOutput(selected.output)
        return selected.prependOutput ? [...captured, ...result.content] : [...result.content, ...captured]
      }
      return selected.value !== undefined && isDeepStrictEqual(selected.value, result.value)
        ? renderExecutionContent(selected.value, selected.output) : undefined
    },
    presentCall: args => ({ card: 'generic', title: args.description, kind: 'execute', rawInput: args.code }),
  })
}
