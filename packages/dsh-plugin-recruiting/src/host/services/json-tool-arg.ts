export type JsonToolArgExpect = 'object' | 'array' | 'object_or_array'

export interface NormalizeJsonToolArgOptions {
  /** Field name included in clear diagnostic errors (e.g. `params`, `query`, `fields`). */
  fieldName: string
  /** Expected JSON container kind (default: `object_or_array`). */
  expect?: JsonToolArgExpect
  /** When true (default), `undefined`, `null`, empty/whitespace strings, and `"null"` normalize to `undefined`. */
  allowEmpty?: boolean
  /** Maximum JSON.parse unwrap passes for stringified / double-escaped JSON strings (default: 2). */
  maxStringUnwrapDepth?: number
}

export type NormalizeJsonToolArgResult<
  T = Record<string, unknown> | unknown[] | undefined
> =
  | { readonly ok: true; readonly value: T; readonly wasStringified: boolean }
  | { readonly ok: false; readonly error: string }

function expectLabelOf(expect: JsonToolArgExpect): string {
  if (expect === 'object') return '对象（如 {"key":"value"}）'
  if (expect === 'array') return '数组（如 [...]）'
  return '对象或数组'
}

export function normalizeJsonToolArg(
  raw: unknown,
  options: NormalizeJsonToolArgOptions & { expect: 'object' }
): NormalizeJsonToolArgResult<Record<string, unknown> | undefined>
export function normalizeJsonToolArg(
  raw: unknown,
  options: NormalizeJsonToolArgOptions & { expect: 'array' }
): NormalizeJsonToolArgResult<unknown[] | undefined>
export function normalizeJsonToolArg(
  raw: unknown,
  options: NormalizeJsonToolArgOptions
): NormalizeJsonToolArgResult<Record<string, unknown> | unknown[] | undefined>
export function normalizeJsonToolArg(
  raw: unknown,
  options: NormalizeJsonToolArgOptions
): NormalizeJsonToolArgResult<Record<string, unknown> | unknown[] | undefined> {
  const {
    fieldName,
    expect = 'object_or_array',
    allowEmpty = true,
    maxStringUnwrapDepth = 2
  } = options
  const expectLabel = expectLabelOf(expect)

  if (raw === undefined || raw === null) {
    if (allowEmpty) {
      return { ok: true, value: undefined, wasStringified: false }
    }
    return {
      ok: false,
      error: `${fieldName}: 参数不能为空，请传入标准 JSON ${expectLabel}。`
    }
  }

  let current: unknown = raw
  let wasStringified = false

  if (typeof current === 'string') {
    wasStringified = true
    const initialTrimmed = current.trim()
    if (!initialTrimmed) {
      if (allowEmpty) {
        return { ok: true, value: undefined, wasStringified: true }
      }
      return {
        ok: false,
        error: `${fieldName}: 参数不能为空字符串，请传入标准 JSON ${expectLabel}。`
      }
    }

    const maxPasses = Math.max(1, Math.min(4, maxStringUnwrapDepth))
    for (let pass = 0; pass < maxPasses; pass += 1) {
      if (typeof current !== 'string') break
      const trimmed = current.trim()
      if (!trimmed) {
        if (allowEmpty) {
          return { ok: true, value: undefined, wasStringified: true }
        }
        return {
          ok: false,
          error: `${fieldName}: JSON 字符串解包后为空，请传入标准 JSON ${expectLabel}。`
        }
      }
      try {
        current = JSON.parse(trimmed)
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        return {
          ok: false,
          error: `${fieldName}: JSON 字符串解析失败（请直接传合法的扁平 JSON ${expectLabel}，不要手拼残缺 JSON）：${msg}`
        }
      }
      if (current === null) {
        if (allowEmpty) {
          return { ok: true, value: undefined, wasStringified: true }
        }
        return {
          ok: false,
          error: `${fieldName}: 期望 JSON ${expectLabel}，实际收到 null。`
        }
      }
    }

    if (typeof current === 'string') {
      const stillLooksJson = /^[\s]*[{["]/.test(current)
      return {
        ok: false,
        error: stillLooksJson
          ? `${fieldName}: 检测到多层重复转义的 JSON 字符串，请直接传标准扁平 JSON ${expectLabel}，不要重复 JSON.stringify。`
          : `${fieldName}: 期望 JSON ${expectLabel}，实际收到普通字符串，请直接传扁平 JSON ${expectLabel}。`
      }
    }
  }

  if (typeof current !== 'object' || current === null) {
    return {
      ok: false,
      error: `${fieldName}: 期望 JSON ${expectLabel}，实际收到 ${current === null ? 'null' : typeof current}。`
    }
  }

  if (expect === 'object' && Array.isArray(current)) {
    return {
      ok: false,
      error: `${fieldName}: 期望 JSON ${expectLabel}，实际收到数组。`
    }
  }
  if (expect === 'array' && !Array.isArray(current)) {
    return {
      ok: false,
      error: `${fieldName}: 期望 JSON ${expectLabel}，实际收到对象。`
    }
  }

  return {
    ok: true,
    value: current as Record<string, unknown> | unknown[],
    wasStringified
  }
}

/**
 * Normalizes an array-typed tool argument that may arrive either as a stringified JSON array
 * or contain stringified JSON object items (e.g. `items: { type: 'array', items: { type: 'json' } }`).
 */
export function normalizeJsonArrayElementsToolArg(
  raw: unknown,
  options: { fieldName: string; allowEmpty?: boolean; parseStringElements?: boolean }
): NormalizeJsonToolArgResult<unknown[] | undefined> {
  const arrRes = normalizeJsonToolArg(raw, {
    fieldName: options.fieldName,
    expect: 'array',
    allowEmpty: options.allowEmpty
  })
  if (!arrRes.ok || arrRes.value === undefined) return arrRes
  if (options.parseStringElements === false) return arrRes

  let changed = arrRes.wasStringified
  const out: unknown[] = []
  for (let i = 0; i < arrRes.value.length; i += 1) {
    const item = arrRes.value[i]
    if (typeof item === 'string' && /^[\s]*[{[]/.test(item)) {
      const parsedItem = normalizeJsonToolArg(item, {
        fieldName: `${options.fieldName}[${i}]`,
        expect: 'object_or_array',
        allowEmpty: false
      })
      if (!parsedItem.ok) return parsedItem
      out.push(parsedItem.value)
      changed = true
    } else {
      out.push(item)
    }
  }
  return { ok: true, value: out, wasStringified: changed }
}
