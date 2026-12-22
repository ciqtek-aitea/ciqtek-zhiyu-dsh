export function privateWorkspace(home?: string): string
export function inspectStartup(options?: {
  home?: string
  directory?: string
  profileDir?: string
  hrWorkspace?: string
  skillsPath?: string
  handle?: string
  timeoutMs?: number
}): Promise<{ configured: boolean; directory: string }>
