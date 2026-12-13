import { useState } from 'react'
import { INBOX_REASONS, type InboxItem } from '@shared/types'
import { cleanError } from '../automations/controls'
import { useStore } from '../store'

function when(ts: number): string {
  return new Date(ts).toLocaleString('es', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })
}

function Item({ item }: { item: InboxItem }) {
  const [error, setError] = useState('')
  const act = (fn: () => Promise<void>) => () => {
    setError('')
    fn().catch((err) => setError(cleanError(err)))
  }
  return (
    <li className={`inbox-item inbox-${item.reason}`}>
      <header>
        <strong>{item.task}</strong>
        <small>
          {item.loopName} · {INBOX_REASONS[item.reason]} · {when(item.ts)}
        </small>
      </header>
      {item.detail && <pre>{item.detail}</pre>}
      {error && <p className="inputbar-error">{error}</p>}
      <div className="modal-actions">
        {item.patchPath && (
          <button
            type="button"
            className="btn-ghost"
            title="El cambio que hizo el agente, sin aplicar (git apply para probarlo)"
            onClick={act(() => window.brain.openInboxItem(item.id, 'parche'))}
          >
            Ver parche
          </button>
        )}
        {item.statePath && (
          <button type="button" className="btn-ghost" onClick={act(() => window.brain.openInboxItem(item.id, 'estado'))}>
            Ver estado
          </button>
        )}
        <button type="button" className="btn-ghost" onClick={act(() => window.brain.dismissInbox(item.id))}>
          Hecho, quitar
        </button>
      </div>
    </li>
  )
}

/** «Pendiente de ti»: tasks a loop could not finish, for the user to take over. */
export function InboxPanel() {
  const items = useStore((s) => s.inbox)
  const close = (): void => useStore.getState().setInboxOpen(false)
  return (
    <div className="modal-backdrop" onClick={close}>
      <div className="modal modal-wide" role="dialog" aria-labelledby="inbox-title" onClick={(e) => e.stopPropagation()}>
        <header className="usage-head">
          <h2 id="inbox-title">Pendiente de ti</h2>
          <button type="button" className="btn-ghost" onClick={close}>
            Cerrar
          </button>
        </header>
        {items.length === 0 ? (
          <p className="modal-note">Nada pendiente: los bucles terminaron todo lo que empezaron.</p>
        ) : (
          <>
            <p className="modal-note">
              Lo que un bucle no pudo terminar (se acabaron las vueltas o el presupuesto, o su cambio choca con otro). Los
              cambios que sí se aplicaron están sin commitear en el repo.
            </p>
            <ul className="inbox-list">
              {items.map((item) => (
                <Item key={item.id} item={item} />
              ))}
            </ul>
          </>
        )}
      </div>
    </div>
  )
}
