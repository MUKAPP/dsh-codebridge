import { createElement, Fragment, useEffect, useMemo, useRef, useState } from 'react'
import { CodeBlock, ImageLightbox, useClipboardCopy, DisclosureRow, IconCodeOutlineRegular, IconSearchOutlineRegular, InspectButton, TextShimmer } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ToolCallViewProps } from '@deepseek-ai/dsh-client-ui-tool/client'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from './tool-locales.js'
import type { FormattedCode } from './format-code.js'

declare const require: { async(specifier: string): Promise<typeof import('./format-code.js')> }

async function formatCode(source: string): Promise<FormattedCode> {
  try {
    const formatter = await require.async('./client.formatter.js')
    return await formatter.formatCode(source)
  } catch {
    return { code: source, failed: true }
  }
}

type CodeBridgeToolViewProps = ToolCallViewProps & PropsLocale<'codebridge.tool'>

function lookupSummary(args: ToolCallViewProps['block']['args'], t: CodeBridgeToolViewProps['t']) {
  const names = args.value('names')
  const query = args.text('query')?.trim()
  const diagnostics = args.value('diagnostics') === true
  const target = Array.isArray(names) && names.length > 0 && names.every(name => typeof name === 'string')
    ? [...new Set(names)].join(', ')
    : query || (query === '' && args.complete('query') && !diagnostics ? t('browse') : '')
  return [target, diagnostics && t('diagnostics')].filter(Boolean).join(' · ')
}

function parseInput(raw: string | null): { source: string; options: string[] } | null {
  if (raw === null) return null
  try {
    const args: unknown = JSON.parse(raw)
    if (typeof args === 'object' && args !== null && !Array.isArray(args) && 'code' in args && typeof args.code === 'string') {
      const options: string[] = []
      if ('retainState' in args && args.retainState === true) options.push('retainState: true')
      if ('isolated' in args && args.isolated === true) options.push('isolated: true')
      if ('resetState' in args && args.resetState === true) options.push('resetState: true')
      if ('timeoutMs' in args && typeof args.timeoutMs === 'number') options.push('timeoutMs: ' + args.timeoutMs)
      if ('maxInlineBytes' in args && typeof args.maxInlineBytes === 'number' && args.maxInlineBytes !== 32_768) options.push('maxInlineBytes: ' + args.maxInlineBytes)
      return { source: args.code, options }
    }
  } catch {
    // Rejected calls may retain malformed argument JSON. Show the original input.
  }
  return null
}

type OutputProps = Pick<CodeBridgeToolViewProps, 't' | 'loadImage'>
type Attachment = Parameters<OutputProps['loadImage']>[0]
const FORMAT_LIMIT = 32_768
const COLLAPSED_HEIGHT = 126

function OutputImage({ attachment, loadImage, t }: OutputProps & { attachment: Attachment }) {
  const [src, setSrc] = useState<string | null>()
  const [open, setOpen] = useState(false)
  useEffect(() => {
    let current = true
    setSrc(undefined)
    setOpen(false)
    void loadImage(attachment).then(url => { if (current) setSrc(url) }, () => { if (current) setSrc(null) })
    return () => { current = false }
  }, [attachment, loadImage])
  if (!src) return createElement('span', { role: 'status' }, t(src === null ? 'imageFailed' : 'loading'))
  const alt = t('image')
  return createElement(Fragment, null,
    createElement('button', { type: 'button', className: 'codebridge-tool__thumbnail', onClick: () => setOpen(true) },
      createElement('img', { src, alt, onError: () => setSrc(null) })),
    open ? createElement(ImageLightbox, {
      src, alt, labels: { dialog: alt, close: t('close') }, onClose: () => setOpen(false),
    }) : null)
}

function OutputSection({ parts, loadImage, t, failed }: OutputProps & { parts: (string | Attachment)[]; failed: boolean }) {
  const [full, setFull] = useState(false)
  const [overflow, setOverflow] = useState(false)
  const content = useRef<HTMLDivElement>(null)
  const text = useMemo(() => parts.filter(part => typeof part === 'string').join('\n'), [parts])
  const { copied, onCopy } = useClipboardCopy(text)
  useEffect(() => {
    const node = content.current!
    const observer = new ResizeObserver(() => setOverflow(node.scrollHeight > COLLAPSED_HEIGHT))
    observer.observe(node)
    return () => observer.disconnect()
  }, [])
  return createElement('div', { className: 'codebridge-tool__output' },
    createElement('div', { className: 'codebridge-tool__actions' },
      createElement('span', null, t('output')),
      overflow ? createElement('button', { type: 'button', 'aria-expanded': full, onClick: () => setFull(!full) },
        t(full ? 'collapse' : 'expand')) : null,
      text ? createElement('button', { type: 'button', onClick: onCopy }, t(copied ? 'copied' : 'copyText')) : null),
    createElement('div', { className: 'codebridge-tool__viewport', tabIndex: overflow && !full ? 0 : undefined,
      style: { maxHeight: full ? undefined : COLLAPSED_HEIGHT } },
      createElement('div', { ref: content, className: 'codebridge-tool__text', 'data-error': failed || undefined },
        parts.map((part, i) => typeof part === 'string' ? createElement('div', { key: i }, part)
          : createElement(OutputImage, { key: i, attachment: part, loadImage, t })))))
}

/** One keyed Tool view; its parent still owns the original subcall tree. */
export function CodeBridgeToolView({ phase, block, toolName, loadImage, inspect, useDisclosure, t }: CodeBridgeToolViewProps) {
  const { expanded, toggle } = useDisclosure()
  const raw = 'kind' in block ? block.call?.argsRaw ?? null : block.phase === 'start' ? block.argsRaw : null
  const lookup = toolName === 'codebridge_tools'
  const input = useMemo(() => lookup || !expanded ? null : parseInput(raw), [lookup, expanded, raw])
  const source = input?.source ?? null
  const cache = useRef<{ source: string; result: Promise<FormattedCode> } | null>(null)
  const [formatted, setFormatted] = useState<(FormattedCode & { source: string }) | null>(null)

  useEffect(() => {
    if (!expanded || source === null || source.length > FORMAT_LIMIT) return
    if (cache.current?.source !== source) cache.current = { source, result: formatCode(source) }
    let current = true
    void cache.current.result.then(result => {
      if (current) setFormatted({ ...result, source })
    })
    return () => { current = false }
  }, [expanded, source])

  const output = useMemo(() => {
    if (!expanded || !('kind' in block)) return null
    const parts = block.content.map(part => part.type === 'text' ? part.text
      : part.type === 'image' ? part.attachment : JSON.stringify(part, null, 2))
    if (parts.length === 0 && block.error !== undefined) parts.push(`${block.error.name}: ${block.error.code}`)
    return parts.length ? parts : null
  }, [block, expanded])
  const stopped = 'kind' in block && block.error?.code === 'interrupted'
  const failed = 'kind' in block && (block.isError || (typeof block.meta === 'object' && block.meta !== null
    && !Array.isArray(block.meta) && 'stopped' in block.meta && block.meta.stopped === true))
  const state = stopped ? 'stopped' : failed ? 'error' : phase === 'result' ? 'ok' : phase === 'preparing' ? 'preparing' : 'running'
  const description = lookup ? lookupSummary(block.args, t) : block.args.text('description')?.trim().split('\n', 1)[0]
  const firstPart = 'kind' in block ? block.content[0] : undefined
  const errorSummary = failed && !stopped && 'kind' in block
    ? (firstPart?.type === 'text' ? firstPart.text.split('\n', 1)[0] : block.error?.name)
    : undefined
  const summary = errorSummary || description
  const ready = formatted?.source === source ? formatted : null
  const expandable = phase !== 'preparing' && (raw !== null || ('kind' in block && (block.content.length > 0 || block.error !== undefined)))

  const inputText = useMemo(() => {
    if (!expanded || !raw) return null
    if (input) return input.options.join('\n') || null
    try {
      return JSON.stringify(JSON.parse(raw), null, 2)
    } catch {
      return raw
    }
  }, [expanded, raw, input])

  return createElement('div', { className: 'codebridge-tool', 'data-codebridge-state': state, 'data-inspect-scope': true },
    createElement(DisclosureRow, {
      title: t(lookup ? 'lookup' : 'execute'),
      titleClassName: 'codebridge-tool__title',
      icon: createElement(lookup ? IconSearchOutlineRegular : IconCodeOutlineRegular, { size: 14 }),
      open: expanded && expandable,
      expandable,
      onToggle: toggle,
      running: phase !== 'result',
      expandOnRowClick: true,
      keepContentWhenOpen: true,
      collapsedContent: summary ? createElement(Fragment, null,
        createElement('span', { className: 'codebridge-tool__sep', 'data-shimmer-decoration': true, 'aria-hidden': true }),
        createElement('span', { className: 'codebridge-tool__summary', 'data-error': state === 'error' || undefined },
          createElement(TextShimmer, null, summary))) : undefined,
      headerAccessory: stopped || failed ? createElement('span', {
        className: 'codebridge-tool__state', 'data-error': state === 'error' || undefined,
      }, t(stopped ? 'stopped' : 'failed')) : undefined,
    }, expanded && expandable ? createElement('div', { className: 'codebridge-tool__body' },
      source !== null ? createElement(Fragment, null,
        createElement('div', { className: 'codebridge-tool__code-scroll' },
          createElement(CodeBlock, {
            code: ready?.code ?? source,
            lang: 'typescript',
            lineNumbers: true,
            className: 'codebridge-tool__code',
            copyLabel: t('copy'),
            copiedLabel: t('copied'),
            toolbarLabels: { codeLabel: t('code'), wrapLabel: t('wrap'), unwrapLabel: t('unwrap') },
          })),
        source.length > FORMAT_LIMIT || ready?.failed ? createElement('span', { className: 'codebridge-tool__format-note' },
          t(source.length > FORMAT_LIMIT ? 'longSource' : 'unformatted')) : null) : null,
      inputText !== null || output !== null ? createElement('div', { className: 'codebridge-tool__io' },
        inputText !== null ? createElement('div', { className: 'codebridge-tool__io-section', tabIndex: 0 },
          createElement('span', { className: 'codebridge-tool__io-label' }, t(input ? 'options' : 'input')),
          createElement('span', { className: 'codebridge-tool__text' }, inputText)) : null,
        inputText !== null && output !== null ? createElement('span', { className: 'codebridge-tool__io-divider', 'aria-hidden': true }) : null,
        output !== null ? createElement(OutputSection, { parts: output, loadImage, t, failed: state === 'error' }) : null) : null,
      inspect !== undefined ? createElement(InspectButton, { label: t('inspect'), onClick: inspect }) : null) : null))
}
