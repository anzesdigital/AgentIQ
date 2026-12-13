---
id: bucle-tests
name: Tests en verde
description: Cada mañana arregla los tests rotos de api, sin hacer commits
cuando:
  cada: 1d
bucle:
  objetivo: "Todos los tests de api pasan: npm test termina sin errores y no se ha desactivado ni borrado ningún test"
  repo: api
  descubrir:
    agente: dev
    encargo: "Ejecuta npm test en api y lista cada test que falla como una tarea independiente"
    max-tareas: 4
  hacer:
    agente: dev
  verificar:
    comando: npm test
    juez:
      agente: revisor
      modelo: rapido
  paralelo: 2
  preparar: npm ci
  max-vueltas: 4
  max-coste: 2
permitir: [Bash]
---
Ejemplo de bucle. Cópialo a tu carpeta `automations/`, cambia `api` y `dev` por tu repo y tu agente de código, y apruébalo en Automatizaciones.

- Cada tarea trabaja en su propio worktree de git; al terminar, sus cambios se aplican **sin commitear** en la rama actual de api.
- Lo que no se arregle en 4 vueltas (o si se pasa de 2 USD) aparece en «Pendiente de ti».
- El estado de cada ejecución queda en `output/bucles/bucle-tests.md`.
