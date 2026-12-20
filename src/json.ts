import type { JsonValue } from '@deepseek-ai/dsh-util-values'

type Fragment = string | { value: JsonValue }

/** 将管线已验证的 JSON 渲染为紧凑文本；深层返回值不占用递归调用栈。 */
export function renderJson(value: JsonValue): string {
  const fragments: Fragment[] = [{ value }]
  const chunks: string[] = []
  while (fragments.length > 0) {
    const fragment = fragments.pop()!
    if (typeof fragment === 'string') {
      chunks.push(fragment)
      continue
    }
    const current = fragment.value
    if (current === null || typeof current !== 'object') {
      chunks.push(JSON.stringify(current))
    } else if (Array.isArray(current)) {
      chunks.push('[')
      fragments.push(']')
      for (let index = current.length - 1; index >= 0; index--) {
        fragments.push({ value: current[index]! })
        if (index > 0) fragments.push(',')
      }
    } else {
      chunks.push('{')
      fragments.push('}')
      const entries = Object.entries(current)
      for (let index = entries.length - 1; index >= 0; index--) {
        const [key, child] = entries[index]!
        fragments.push({ value: child }, `${index > 0 ? ',' : ''}${JSON.stringify(key)}:`)
      }
    }
  }
  return chunks.join('')
}

/** 管线会复制规范值；比较图片对应的结果时也要支持深层 JSON。 */
export function equalJson(left: unknown, right: unknown): boolean {
  const pending: [unknown, unknown][] = [[left, right]]
  while (pending.length) {
    const [a, b] = pending.pop()!
    if (Object.is(a, b)) continue
    if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false
    if (Array.isArray(a)) {
      if (!Array.isArray(b) || a.length !== b.length) return false
      for (let i = 0; i < a.length; i++) pending.push([a[i], b[i]])
    } else {
      if (Array.isArray(b)) return false
      const keys = Object.keys(a)
      if (keys.length !== Object.keys(b).length) return false
      for (const key of keys) {
        if (!Object.hasOwn(b, key)) return false
        pending.push([Reflect.get(a, key), Reflect.get(b, key)])
      }
    }
  }
  return true
}
