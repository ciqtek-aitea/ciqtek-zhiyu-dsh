import { AsyncLocalStorage } from 'node:async_hooks'

const context = new AsyncLocalStorage<() => void>()

export function assertTurnMayDispatch(): void {
  context.getStore()?.()
}

// An abort request (including a truthy return value) is not a terminal event.
export class TurnIsolation {
  private readonly pending = new Map<string, Set<string>>()
  private readonly retired = new Map<string, Set<string>>()
  private readonly current = new Map<string, string>()

  begin(session: string, turn: string): void {
    const previous = this.current.get(session)
    if (previous && previous !== turn) this.quarantine(session, previous)
    this.current.set(session, turn)
  }

  quarantine(session: string, turn: string): void {
    const turns = this.pending.get(session) ?? new Set()
    turns.add(turn)
    this.pending.set(session, turns)
  }

  bind(key: string, session: string, turn: string): void {
    if (this.current.get(key) !== turn || this.current.has(session)) return
    this.current.delete(key)
    this.current.set(session, turn)
    if (this.pending.get(key)?.delete(turn)) {
      if (!this.pending.get(key)?.size) this.pending.delete(key)
      this.quarantine(session, turn)
    }
  }

  isCurrent(session: string, turn: string): boolean {
    return this.current.get(session) === turn
  }

  get count(): number {
    return [...this.pending.values()].reduce((sum, turns) => sum + turns.size, 0)
  }

  isPending(session: string, turn?: string | null): boolean {
    const turns = this.pending.get(session)
    return turn ? !!turns?.has(turn) : !!turns?.size
  }

  isRetired(session: string, turn: string): boolean {
    return !!this.retired.get(session)?.has(turn)
  }

  finish(session: string, turn: string): void {
    if (this.current.get(session) === turn) this.current.delete(session)
    if (this.pending.get(session)?.delete(turn)) {
      if (!this.pending.get(session)?.size) this.pending.delete(session)
      const old = this.retired.get(session) ?? new Set()
      old.add(turn)
      this.retired.set(session, old)
    }
  }

  blocked(session?: string | null, turn?: string | null): boolean {
    if (!session) return this.count > 0
    const current = this.current.get(session)
    if (!turn) return this.isPending(session)
    return this.isPending(session, turn) || this.isRetired(session, turn) || !!(current && current !== turn)
  }

  run<T>(session: string | null | undefined, turn: string | null | undefined, task: () => T): T {
    if (this.blocked(session, turn)) {
      throw Object.assign(new Error('原轮次超时或已失效，未下发操作。'), { code: 'TURN_QUARANTINED' })
    }
    const parent = context.getStore()
    const captured = turn ?? (session && this.current.get(session))
    const check = () => {
      parent?.()
      if (this.blocked(session, captured)) {
        throw Object.assign(new Error('原轮次超时或已失效，未下发操作。'), { code: 'TURN_QUARANTINED' })
      }
    }
    check()
    return context.run(check, task)
  }
}
