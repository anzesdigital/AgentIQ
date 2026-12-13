import { useEffect, useRef, useState } from 'react'
import { BRAIN_ID, USER_JOB_ID, type FreeModel, type JobInfo } from '@shared/types'
import { useStore } from '../store'

function duration(job: JobInfo, now: number): string {
  const secs = Math.max(0, Math.round(((job.endedAt ?? now) - job.startedAt) / 1000))
  if (secs < 60) return `${secs} s`
  const mins = Math.floor(secs / 60)
  return mins < 60 ? `${mins} min ${secs % 60} s` : `${Math.floor(mins / 60)} h ${mins % 60} min`
}

const ICON: Record<JobInfo['status'], string> = { running: '', ok: '✓', failed: '✗', stopped: '■' }
const STATUS: Record<JobInfo['status'], string> = {
  running: 'en marcha',
  ok: 'terminó bien',
  failed: 'falló',
  stopped: 'detenido'
}

function headline(job: JobInfo): string {
  return job.status === 'running' ? STATUS.running : (job.headline ?? STATUS[job.status])
}

/** Background commands of this conversation, above the input box. */
export function JobsBar() {
  const jobs = useStore((s) => s.jobs)
  const conversationId = useStore((s) => s.status?.conversation.id)
  const setJobs = useStore((s) => s.setJobs)
  const [open, setOpen] = useState<string>()
  const [now, setNow] = useState(Date.now())
  const provider = useStore((s) => s.status?.provider)
  /** Model that reads results at no premium cost (Copilot); undefined = none. */
  const [free, setFree] = useState<FreeModel>()

  useEffect(() => {
    setFree(undefined)
    void window.brain
      .getFreeModel()
      .then(setFree)
      .catch(() => setFree(undefined))
  }, [provider])

  // Each conversation has its own jobs.
  useEffect(() => {
    if (conversationId === undefined) return
    setOpen(undefined)
    void window.brain.listJobs().then(setJobs)
  }, [conversationId, setJobs])

  const running = jobs.some((j) => j.status === 'running')
  useEffect(() => {
    if (!running) return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [running])

  if (!jobs.length) return null
  const shown = jobs.find((j) => j.id === open)

  return (
    <div className="jobsbar">
      {shown && (
        <JobDetail job={shown} now={now} free={free} copilot={provider === 'copilot'} onClose={() => setOpen(undefined)} />
      )}
      <ul className="jobsbar-chips" aria-label="Trabajos en segundo plano">
        {jobs.map((job) => (
          <li key={job.id}>
            <button
              type="button"
              className={`job-chip job-${job.status}${job.id === open ? ' job-chip-open' : ''}`}
              title={`${job.command}\n${job.cwd}\n${headline(job)} · clic para ver detalles`}
              aria-expanded={job.id === open}
              onClick={() => setOpen(job.id === open ? undefined : job.id)}
            >
              {job.status === 'running' ? <span className="job-spinner" aria-hidden /> : <span aria-hidden>{ICON[job.status]}</span>}
              <span className="job-chip-label">{job.label}</span>
              {job.loop && job.status === 'running' && (
                <span className="job-chip-loop">
                  {job.loop.round}/{job.loop.maxRounds}
                </span>
              )}
              <span className="job-chip-time">{duration(job, now)}</span>
              {job.status !== 'running' && !job.consumed && <span className="job-chip-new" aria-label="resultado sin usar" />}
            </button>
          </li>
        ))}
      </ul>
    </div>
  )
}

function JobDetail({
  job,
  now,
  free,
  copilot,
  onClose
}: {
  job: JobInfo
  now: number
  free?: FreeModel
  copilot: boolean
  onClose: () => void
}) {
  const agents = useStore((s) => s.agents)
  const busy = useStore((s) => s.busy)
  const addJobAttachment = useStore((s) => s.addJobAttachment)
  const [copied, setCopied] = useState(false)
  const [error, setError] = useState('')
  const tailRef = useRef<HTMLPreElement>(null)
  const agentName =
    job.agentId === BRAIN_ID
      ? 'el Cerebro'
      : job.agentId === USER_JOB_ID
        ? 'ti (!comando)'
        : (agents.find((a) => a.id === job.agentId)?.name ?? job.agentId)
  // What sending the result alone costs: nothing with a free model, else one premium request (Copilot).
  const autoCost = free ? ` (gratis con ${free.name})` : copilot ? ' (gasta 1 premium request)' : ''
  const finished = job.status !== 'running'

  // Follow the live output while it runs.
  useEffect(() => {
    const el = tailRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [job.tail])

  const copy = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(job.command)
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch {
      setError('No se pudo copiar.')
    }
  }

  // Marked as used when the message is sent.
  const attach = (): void => {
    addJobAttachment({ id: job.id, label: job.label, title: `${job.label} ${ICON[job.status]} ${headline(job)}` })
    onClose()
  }

  const act = (fn: () => Promise<void>) => () => {
    setError('')
    fn().catch((err: Error) => setError(err.message))
  }

  return (
    <section className="job-detail" aria-label={`Trabajo ${job.label}`}>
      <header className="job-detail-head">
        <strong>
          #{job.id} · {job.label}
        </strong>
        <span className={`job-status job-${job.status}`}>
          {ICON[job.status]} {headline(job)} · {duration(job, now)}
        </span>
        <button type="button" className="link-button" onClick={onClose} aria-label="Cerrar detalles">
          ×
        </button>
      </header>

      {job.loop && (
        <p className="job-meta">
          Bucle: {job.loop.round} de {job.loop.maxRounds} vueltas · {job.loop.tasksDone}/{job.loop.tasksTotal} tareas
          {job.loop.cost ? ` · coste ${job.loop.cost}` : ''} · los cambios quedan sin commitear
        </p>
      )}
      <div className="job-command">
        <pre>{job.command}</pre>
        <button type="button" className="btn-ghost" onClick={() => void copy()}>
          {copied ? 'Copiado' : 'Copiar'}
        </button>
      </div>
      <p className="job-meta">
        En <code>{job.cwd}</code> · lanzado por {agentName} a las {new Date(job.startedAt).toLocaleTimeString()}
      </p>

      <pre ref={tailRef} className="job-tail">
        {job.tail || (finished ? '(sin salida)' : 'Esperando salida…')}
      </pre>

      {error && <p className="inputbar-error">{error}</p>}
      <div className="job-actions">
        {!finished && (
          <button type="button" className="btn-stop" onClick={act(() => window.brain.stopJob(job.id))}>
            Detener
          </button>
        )}
        {finished && job.status !== 'stopped' && (
          <button
            type="button"
            className="btn-primary"
            onClick={attach}
            title="Va con el próximo mensaje que escribas: no gasta una petición aparte"
          >
            {job.consumed ? 'Añadir otra vez a mi mensaje' : 'Añadir a mi próximo mensaje'}
          </button>
        )}
        {finished && job.status !== 'stopped' && free && (
          <button
            type="button"
            className="btn-ghost"
            disabled={busy}
            title={busy ? 'Espera a que el Cerebro termine' : `Lo lee ${free.name}, que no gasta premium requests`}
            onClick={act(async () => {
              await window.brain.send('', [], [job.id])
              onClose()
            })}
          >
            Que lo revise ya (gratis · {free.name})
          </button>
        )}
        <button type="button" className="btn-ghost" onClick={act(() => window.brain.openJobLog(job.id))}>
          Ver log completo
        </button>
        {!job.consumed && job.status !== 'stopped' && (
          <label className="job-auto" title={`Al terminar, el Cerebro recibe el resultado y sigue solo${autoCost}`}>
            <input
              type="checkbox"
              checked={job.autoContinue}
              onChange={(e) => void window.brain.setJobAuto(job.id, e.target.checked)}
            />
            Continuar solo al terminar{autoCost}
          </label>
        )}
        <button
          type="button"
          className="link-button job-dismiss"
          onClick={act(async () => {
            await window.brain.dismissJob(job.id)
            onClose()
          })}
        >
          {finished ? 'Quitar' : 'Detener y quitar'}
        </button>
      </div>
    </section>
  )
}
