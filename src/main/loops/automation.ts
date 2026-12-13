import type { AutomationRun, AutomationTrigger, LoopProgress } from '@shared/types'
import type { AutomationSpec } from '../automations/spec'
import { runLoop, type LoopDeps } from './runner'

/** Runs an automation whose automation.md has a `bucle:`; the result reads like any other run. */
export async function runLoopAutomation(
  spec: AutomationSpec,
  trigger: AutomationTrigger,
  detail: string | undefined,
  deps: LoopDeps,
  signal: AbortSignal,
  onProgress: (p: LoopProgress) => void = () => undefined
): Promise<AutomationRun> {
  if (!spec.loop) throw new Error(`La automatización ${spec.id} no tiene bucle.`)
  const startedAt = Date.now()
  const outcome = await runLoop({ id: spec.id, name: spec.name, allow: spec.allow }, spec.loop, deps, signal, onProgress)
  const run: AutomationRun = {
    automationId: spec.id,
    trigger,
    startedAt,
    endedAt: Date.now(),
    ok: outcome.ok,
    steps: outcome.steps
  }
  if (detail) run.detail = detail
  if (outcome.note) run.note = outcome.note
  return run
}
