import type { JobSettings } from './types'

/** Commands that take minutes: builds and test suites. */
export const DEFAULT_JOB_PATTERNS: readonly string[] = [
  String.raw`^\s*(\.[\\/])?(mvn|mvnw)(\.cmd)?\b.*\b(test|verify|install|package|integration-test)\b`,
  String.raw`^\s*(\.[\\/])?(gradle|gradlew)(\.bat)?\b.*\b(test|build|check)\b`,
  String.raw`^\s*(npm|pnpm|yarn)\s+(run\s+)?(test|build|e2e)\b`,
  String.raw`^\s*(python\s+-m\s+)?pytest\b`,
  String.raw`^\s*dotnet\s+(test|build)\b`,
  String.raw`^\s*cargo\s+(test|build)\b`
]

export const DEFAULT_JOB_TIMEOUT_MIN = 60

/** config.json `jobs` when nothing is set; also what «Restablecer» puts back. */
export function defaultJobSettings(): JobSettings {
  return { patterns: [...DEFAULT_JOB_PATTERNS], autoContinue: false, timeoutMin: DEFAULT_JOB_TIMEOUT_MIN }
}
