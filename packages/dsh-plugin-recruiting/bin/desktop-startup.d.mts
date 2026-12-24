export function privateWorkspace(home?: string): string
export function resolveSafeProbeCwd(options?: {
  env?: NodeJS.ProcessEnv
  home?: string
  platform?: NodeJS.Platform
}): string
export function inspectStartup(options?: {
  home?: string
  directory?: string
  profileDir?: string
  hrWorkspace?: string
  skillsPath?: string
  handle?: string
  timeoutMs?: number
  execPath?: string
}): Promise<{ configured: boolean; directory: string }>
