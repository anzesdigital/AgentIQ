import { useEffect, useRef, useState, type ReactNode } from 'react'
import { useStore } from '../store'

/** The brain wants to start a loop: the user sees goal, check and caps, and may lower them. */
export function LoopConfirm() {
  const request = useStore((s) => s.loopRequests[0])
  const drop = useStore((s) => s.dropLoopRequest)
  const agents = useStore((s) => s.agents)
  const provider = useStore((s) => s.status?.provider)
  const cancel = useRef<HTMLButtonElement>(null)
  const [rounds, setRounds] = useState('')
  const [cost, setCost] = useState('')

  useEffect(() => {
    cancel.current?.focus()
    setRounds(String(request?.maxRounds ?? ''))
    setCost(request?.maxCost !== undefined ? String(request.maxCost) : '')
  }, [request?.id, request?.maxRounds, request?.maxCost])

  if (!request) return null
  const name = (id: string): string => agents.find((a) => a.id === id)?.name ?? id
  const roundsN = Number(rounds)
  const costN = Number(cost.replace(',', '.'))
  const roundsOk = Number.isInteger(roundsN) && roundsN >= 1 && roundsN <= 50
  const costOk = !cost.trim() || (Number.isFinite(costN) && costN > 0)

  const answer = (ok: boolean): void => {
    void window.brain.decideLoop(
      request.id,
      ok ? { ok, maxRounds: roundsN, ...(cost.trim() ? { maxCost: costN } : { maxCost: 0 }) } : { ok }
    )
    drop(request.id)
  }

  return (
    <div className="modal-backdrop">
      <div className="modal" role="alertdialog" aria-labelledby="loop-title">
        <h2 id="loop-title">¿Lanzo este bucle?</h2>
        <p className="modal-summary">{request.goal}</p>
        <ul className="loop-facts">
          <li>
            Trabaja: <strong>{name(request.agent)}</strong>
            {request.repo ? (
              <>
                {' '}
                en el repo <code>{request.repo}</code>
              </>
            ) : null}
          </li>
          <li>
            Comprueba:{' '}
            {[request.command && <code key="c">{request.command}</code>, request.judge && <strong key="j">{name(request.judge)}</strong>]
              .filter(Boolean)
              .reduce<ReactNode[]>((acc, el, i) => (i ? [...acc, ' y ', el] : [el]), [])}
          </li>
          <li>Los cambios quedan sin commitear en la rama actual. Corre sin preguntar: solo con los permisos de siempre.</li>
        </ul>
        <div className="loop-caps">
          <label>
            Máximo de vueltas
            <input type="number" min={1} max={50} value={rounds} onChange={(e) => setRounds(e.target.value)} />
          </label>
          <label>
            Coste máximo {provider === 'copilot' ? '(premium requests)' : '(USD)'}
            <input inputMode="decimal" placeholder="sin límite" value={cost} onChange={(e) => setCost(e.target.value)} />
          </label>
        </div>
        {(!roundsOk || !costOk) && <p className="inputbar-error">Vueltas: de 1 a 50. Coste: un número mayor que 0, o vacío.</p>}
        <div className="modal-actions">
          <button ref={cancel} type="button" className="btn-ghost" onClick={() => answer(false)}>
            No lanzar
          </button>
          <button type="button" className="btn-primary" disabled={!roundsOk || !costOk} onClick={() => answer(true)}>
            Lanzar bucle
          </button>
        </div>
      </div>
    </div>
  )
}
