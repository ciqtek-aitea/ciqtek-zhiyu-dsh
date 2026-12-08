/**
 * Zhilian (智联招聘) numeric city & province code translator with runtime payload
 * extraction and safe raw-code fallback.
 *
 * Resolution priority:
 *  a. Explicit non-numeric Chinese label on the item (`cityLabel` / `cityName`),
 *  b. Dynamic runtime map extracted from the same resume/candidate payload
 *     (`user.cityId -> user.cityName`, `job.jobCityId -> job.jobCityName`,
 *      `user.huKouCityId` parsed from `user.huKouLabel`, etc.),
 *  c. Built-in verified Zhilian city & province dictionary (`ZHILIAN_CITY_CODE_MAP`),
 *  d. Raw code string fallback without throwing.
 */

export const ZHILIAN_CITY_CODE_MAP: Readonly<Record<string, string>> = {
  // Special
  '0': '不限',
  '489': '全国',

  // Municipalities
  '530': '北京',
  '531': '天津',
  '538': '上海',
  '551': '重庆',

  // Provinces / Regions / SARs
  '532': '河北',
  '533': '山西',
  '534': '内蒙古',
  '535': '辽宁',
  '536': '吉林',
  '537': '黑龙江',
  '539': '江苏',
  '540': '浙江',
  '541': '安徽',
  '542': '福建',
  '543': '江西',
  '544': '山东',
  '545': '河南',
  '546': '湖北',
  '547': '湖南',
  '548': '广东',
  '549': '广西',
  '550': '海南',
  '552': '四川',
  '553': '贵州',
  '554': '云南',
  '555': '西藏',
  '556': '陕西',
  '557': '甘肃',
  '558': '青海',
  '559': '宁夏',
  '560': '新疆',
  '561': '香港',
  '562': '澳门',
  '563': '台湾',

  // Anhui all 16 cities
  '664': '合肥',
  '665': '芜湖',
  '666': '蚌埠',
  '667': '淮南',
  '668': '马鞍山',
  '669': '淮北',
  '670': '铜陵',
  '671': '安庆',
  '672': '黄山',
  '673': '滁州',
  '674': '阜阳',
  '675': '宿州',
  '677': '六安',
  '678': '亳州',
  '679': '池州',
  '680': '宣城',

  // Yangtze River Delta / Major Cities (Jiangsu + Zhejiang)
  '635': '南京',
  '636': '无锡',
  '637': '徐州',
  '638': '常州',
  '639': '苏州',
  '640': '南通',
  '641': '连云港',
  '642': '淮安',
  '643': '盐城',
  '644': '扬州',
  '645': '镇江',
  '646': '泰州',
  '647': '宿迁',
  '653': '杭州',
  '654': '宁波',
  '655': '温州',
  '656': '嘉兴',
  '657': '湖州',
  '658': '绍兴',
  '659': '金华',
  '660': '衢州',
  '661': '舟山',
  '662': '台州',
  '663': '丽水',

  // Pearl River Delta / Major National Cities
  '763': '广州',
  '765': '深圳',
  '766': '佛山',
  '768': '珠海',
  '773': '惠州',
  '779': '东莞',
  '780': '中山',
  '801': '成都',
  '806': '绵阳',
  '809': '内江',
  '736': '武汉',
  '740': '宜昌',
  '741': '襄阳',
  '749': '长沙',
  '750': '株洲',
  '719': '郑州',
  '720': '洛阳',
  '702': '济南',
  '703': '青岛',
  '707': '烟台',
  '708': '潍坊',
  '681': '福州',
  '682': '厦门',
  '685': '泉州',
  '691': '南昌',
  '854': '西安',
  '599': '沈阳',
  '600': '大连',
  '613': '长春',
  '622': '哈尔滨',
  '565': '石家庄',
  '576': '太原',
  '587': '呼和浩特',
  '785': '南宁',
  '799': '海口',
  '822': '贵阳',
  '831': '昆明',
  '864': '兰州',
  '890': '乌鲁木齐'
}

const MUNICIPALITY_RE = /^(?:北京|上海|天津|重庆)市?$/
const DISTRICT_SUFFIX_RE = /(?:区|县)$/
const CITY_SPLIT_RE = /[,，、/;；]+/

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

function asNonEmptyScalarString(value: unknown): string | null {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return trimmed.length > 0 ? trimmed : null
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(Math.trunc(value))
  }
  return null
}

export function isNumericZhilianCityCode(value: string): boolean {
  return /^\d+$/.test(value.trim())
}

function asNonNumericCityLabel(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed || isNumericZhilianCityCode(trimmed)) return null
  return trimmed
}

/**
 * Parses a Zhilian `huKouLabel` string (e.g. `"安徽-合肥"`, `"安徽 合肥"`, `"合肥"`,
 * `"安徽-合肥-蜀山区"`, `"上海 浦东新区"`) into its city-level label.
 */
export function parseZhilianHuKouCityLabel(raw: unknown): string | null {
  const label = asNonNumericCityLabel(raw)
  if (!label) return null
  const parts = label
    .split(/[\s\-/·、,，]+/)
    .map((p) => p.trim())
    .filter((p) => p.length > 0 && !isNumericZhilianCityCode(p))
  if (parts.length === 0) return null
  if (parts.length === 1) return parts[0]!
  if (parts.length === 2) {
    if (MUNICIPALITY_RE.test(parts[0]!) && DISTRICT_SUFFIX_RE.test(parts[1]!)) {
      return parts[0]!
    }
    return parts[1]!
  }
  const last = parts[parts.length - 1]!
  if (DISTRICT_SUFFIX_RE.test(last)) {
    return parts[1]!
  }
  return last
}

/**
 * Extracts a dynamic numeric-code -> Chinese city name map from a Zhilian resume or
 * candidate payload (`user.cityId -> user.cityName`, `job.jobCityId -> job.jobCityName`,
 * `user.huKouCityId -> parseZhilianHuKouCityLabel(user.huKouLabel)`, etc.).
 */
export function extractZhilianRuntimeCityMap(payload: unknown): Map<string, string> {
  const primary = new Map<string, string>()
  const secondary = new Map<string, string>()
  const visited = new Set<object>()

  const registerPrimary = (codeRaw: unknown, labelRaw: unknown) => {
    const code = asNonEmptyScalarString(codeRaw)
    const label = asNonNumericCityLabel(labelRaw)
    if (code && isNumericZhilianCityCode(code) && label) {
      primary.set(code, label)
    }
  }

  const registerSecondary = (codeRaw: unknown, label: string | null) => {
    const code = asNonEmptyScalarString(codeRaw)
    if (code && isNumericZhilianCityCode(code) && label && !secondary.has(code)) {
      secondary.set(code, label)
    }
  }

  const inspectObject = (obj: Record<string, unknown>, depth: number) => {
    if (visited.has(obj) || depth > 5) return
    visited.add(obj)

    registerPrimary(obj.cityId, obj.cityName ?? obj.cityLabel)
    registerPrimary(obj.livingCityId, obj.livingCityName ?? obj.livingCity)
    registerPrimary(obj.jobCityId, obj.jobCityName ?? obj.cityName)
    registerPrimary(obj.workCityId, obj.workCityName ?? obj.workCity)
    registerPrimary(obj.city, obj.cityLabel ?? obj.cityName)

    if (obj.huKouCityId !== undefined && obj.huKouCityId !== null) {
      const huKouName =
        asNonNumericCityLabel(obj.huKouCityName) ?? parseZhilianHuKouCityLabel(obj.huKouLabel)
      registerSecondary(obj.huKouCityId, huKouName)
    }

    const nestedKeys = [
      'data',
      'response',
      'detail',
      'resume',
      'resumeInfo',
      'user',
      'job',
      'position',
      'candidate',
      'baseInfo',
      'basicInfo',
      'raw',
      'expect'
    ] as const
    for (const key of nestedKeys) {
      const child = asRecord(obj[key])
      if (child) inspectObject(child, depth + 1)
    }

    for (const arrKey of ['purposes', 'intentions'] as const) {
      const arr = obj[arrKey]
      if (Array.isArray(arr)) {
        for (const item of arr) {
          const itemObj = asRecord(item)
          if (itemObj) inspectObject(itemObj, depth + 1)
        }
      }
    }
  }

  const root = asRecord(payload)
  if (root) inspectObject(root, 0)

  const merged = new Map<string, string>(primary)
  for (const [code, label] of secondary) {
    if (!merged.has(code)) {
      merged.set(code, label)
    }
  }
  return merged
}

function translateSingleToken(
  token: string,
  runtimeCityMap?: ReadonlyMap<string, string> | null
): string {
  const trimmed = token.trim()
  if (!trimmed) return ''
  if (!isNumericZhilianCityCode(trimmed)) return trimmed
  return runtimeCityMap?.get(trimmed) ?? ZHILIAN_CITY_CODE_MAP[trimmed] ?? trimmed
}

/**
 * Translates a Zhilian city value (number, numeric string, delimited code list, or
 * explicit Chinese label) into a clean display string, preserving unknown codes cleanly.
 */
export function resolveZhilianCityCode(
  raw: unknown,
  runtimeCityMap?: ReadonlyMap<string, string> | null
): string | null {
  const list = resolveZhilianCityList(raw, runtimeCityMap)
  return list.length > 0 ? list.join('、') : null
}

/**
 * Translates a Zhilian city value or array into a deduplicated ordered array of city labels.
 */
export function resolveZhilianCityList(
  raw: unknown,
  runtimeCityMap?: ReadonlyMap<string, string> | null
): string[] {
  const out: string[] = []
  const pushUnique = (val: string) => {
    const trimmed = val.trim()
    if (trimmed && !out.includes(trimmed)) {
      out.push(trimmed)
    }
  }

  const processItem = (item: unknown) => {
    if (item === null || item === undefined) return
    if (Array.isArray(item)) {
      for (const child of item) processItem(child)
      return
    }
    const obj = asRecord(item)
    if (obj) {
      const explicitLabel =
        asNonNumericCityLabel(obj.cityLabel) ??
        asNonNumericCityLabel(obj.cityName) ??
        asNonNumericCityLabel(obj.workCityName) ??
        asNonNumericCityLabel(obj.name) ??
        asNonNumericCityLabel(obj.label)
      if (explicitLabel) {
        for (const token of explicitLabel.split(CITY_SPLIT_RE)) {
          const translated = translateSingleToken(token, runtimeCityMap)
          if (translated) pushUnique(translated)
        }
        return
      }
      const fallbackVal =
        obj.workCity ?? obj.city ?? obj.cityId ?? obj.code ?? obj.cityLabel ?? obj.cityName
      if (fallbackVal !== undefined && fallbackVal !== null) {
        processItem(fallbackVal)
      }
      return
    }

    const str = asNonEmptyScalarString(item)
    if (!str) return
    for (const token of str.split(CITY_SPLIT_RE)) {
      const translated = translateSingleToken(token, runtimeCityMap)
      if (translated) pushUnique(translated)
    }
  }

  processItem(raw)
  return out
}

/**
 * Resolves cities on a single Zhilian `purposes[]` entry following strict priority:
 *  a. Explicit non-numeric `cityLabel` / `cityName` / `workCityName`,
 *  b. Dynamic runtime map (`runtimeCityMap`),
 *  c. Built-in `ZHILIAN_CITY_CODE_MAP`,
 *  d. Clean raw code fallback.
 */
export function resolveZhilianPurposeCities(
  purposeObj: Record<string, unknown>,
  runtimeCityMap?: ReadonlyMap<string, string> | null
): string[] {
  // (a) Explicit non-numeric Chinese label on the item
  for (const labelKey of ['cityLabel', 'cityName', 'workCityName'] as const) {
    const label = asNonNumericCityLabel(purposeObj[labelKey])
    if (label) {
      return resolveZhilianCityList(label, runtimeCityMap)
    }
  }

  // (b/c/d) Numeric code or fallback city fields resolved via runtime map -> built-in dict -> raw
  const codeCandidates = [
    purposeObj.workCity,
    purposeObj.city,
    purposeObj.cityId,
    purposeObj.expectCity,
    purposeObj.locationName,
    purposeObj.cityLabel,
    purposeObj.cityName
  ]
  for (const candidate of codeCandidates) {
    const resolved = resolveZhilianCityList(candidate, runtimeCityMap)
    if (resolved.length > 0) {
      return resolved
    }
  }

  return []
}
