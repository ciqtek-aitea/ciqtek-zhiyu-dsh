export interface ScheduleCandidate {
  id: string
  handle: string | null
  platform: string | null
  accountId: string | null
  current: string | null
  history: Set<string>
  valid: boolean
}

type RecordLike = Record<string, unknown>
export function matchScheduleTarget(candidates: ScheduleCandidate[], ...records: (RecordLike | null)[]):
  { index: number; bindingSource: 'bot_id' | 'current_session' | 'topic_history' | 'bot_handle' | 'account_binding' } | null
export function consistentTopicEvidence(topics: Record<string, unknown>, owner: ScheduleCandidate,
  ...records: (RecordLike | null)[]): boolean
export function rebindOfflineSchedules(options: {
  dshHome: string
  home: string
  assertOffline: () => void
}): { changed: string[]; backup?: string }
