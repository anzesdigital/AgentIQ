# Automatizaciones

Una automatización es trabajo que corre solo, sin pedírselo al Cerebro: comandos (por ejemplo `git pull`) y encargos directos a un agente, encadenados. En la oficina cada una es un **robot** en la sala **Taller**; el botón **Automatizaciones** (arriba, junto a Uso) muestra la lista, sus ajustes y el historial con la salida de cada paso.

Como los agentes, no son código: cada una es una carpeta con un `automation.md` dentro de `%USERPROFILE%\AgentIQ-data\automations`. La app vigila la carpeta.

La forma fácil: «crea una automatización que haga pull de main en api cada hora». Lo hace el agente integrado **automatizador** (Rob), que propone el archivo y lo escribe con tu permiso.

## Aprobación

Una automatización nueva **no corre** hasta que la revisas y apruebas (panel Automatizaciones, o pulsando su robot). Ves los comandos tal cual, dónde se ejecutan, qué agentes llama y qué permisos extra pide. Al aprobar queda activa.

- Si el archivo cambia (lo edites tú o un agente), vuelve a quedar pendiente de aprobación.
- La aprobación se guarda en los datos privados de la app, no en la carpeta de usuario, así que ningún agente puede aprobarse a sí mismo.
- El interruptor la activa o desactiva sin borrarla. «Ejecutar ahora» funciona aunque esté desactivada (si está aprobada).

## Formato

```markdown
---
id: pull-api
name: Pull de api
description: Mantiene api al día con origin/main
cuando:
  cada: 1h               # 30m, 2h, 1d… (mínimo 1m)
  al-arrancar: true      # al abrir la app
  archivos: inbox        # cuando cambia una carpeta del directorio de trabajo, o repo:api
  agente: [dev]          # antes de que el Cerebro le pase un encargo a dev; el encargo espera
pasos:
  - nombre: Traer cambios
    comando: git pull origin main
    repo: api            # o carpeta: output (dentro del directorio de trabajo); sin nada, el directorio de trabajo
    timeout: 120         # segundos (opcional; 120 por defecto, 900 para agentes)
  - agente: resumidor
    encargo: "Resume estos cambios en output/cambios.md:\n{salida}"
    modelo: rapido       # opcional
permitir: [Write]        # herramientas que los pasos de agente pueden usar sin preguntar
si-falla: parar          # o seguir
sprite:
  body: "#3aa6b8"        # color del robot
---
Notas libres.
```

| Campo | Qué es |
|---|---|
| `cuando.cada` | Intervalo. La próxima hora se recuerda al cerrar la app; si se pasó mientras estaba cerrada, corre a los pocos segundos de abrirla. |
| `cuando.al-arrancar` | Corre una vez al abrir la app. |
| `cuando.archivos` | Corre cuando cambia algo en esa carpeta (ignora `.git` y `node_modules`). Los cambios que hace la propia automatización no la relanzan. |
| `cuando.agente` | Corre antes de cada encargo del Cerebro a esos agentes, y el encargo espera a que termine (máximo 5 min). |
| `pasos[].comando` | Línea de comandos: PowerShell en Windows, `sh` en macOS/Linux. Debe terminar sola, sin pedir nada. |
| `pasos[].agente` + `encargo` | El agente trabaja solo (sin pasar por el Cerebro), con su prompt, herramientas, MCP y modelo. `{salida}` pone la salida del paso anterior (los últimos 4000 caracteres). |
| `permitir` | Sin nadie delante, lo que normalmente pediría permiso se deniega. Lo que pongas aquí se permite: `Bash`, `Write`, `mcp__servidor`… |
| `si-falla` | `parar` (por defecto) o `seguir` con el siguiente paso. |

Siempre se pueden lanzar a mano. Nunca corre la misma dos veces a la vez, y como mucho dos automatizaciones a la vez (las demás esperan).

## Historial

Se guardan las últimas 50 ejecuciones de cada una (disparador, duración, salida de cada paso). Los tokens de los pasos de agente cuentan en Uso.

## Bucles

Un bucle repite el trabajo de un agente hasta que se cumple un objetivo comprobable. Es lo que Addy Osmani llama [loop engineering](https://addyosmani.com/blog/loop-engineering/): en vez de pedirle cosas al agente turno a turno, defines el objetivo, cómo se comprueba y los topes, y el sistema se encarga del resto.

Cada vuelta:

1. El agente de `hacer` recibe el objetivo, el final del **archivo de estado** (lo intentado antes) y el motivo por el que no se cumplió en la vuelta anterior. Empieza con el contexto limpio: la memoria está en el disco, no en la conversación.
2. Se **verifica**: primero el `comando` (código 0 = pasa). Si pasa, o si no hay comando, el **juez** (otro agente, nunca el que hizo el trabajo) responde `HECHO` o `SEGUIR: motivo`. Que el agente diga «hecho» no cuenta: lo que cuenta es la verificación.
3. Se anota la vuelta en el estado (`output/bucles/<id>.md`, que puedes leer cuando quieras).
4. Termina con `HECHO`, o al llegar a `max-vueltas` o a `max-coste`. Lo que no termina va a **Pendiente de ti** (botón arriba, con aviso de Windows).

**Nunca hace commits.** Los cambios quedan sin commitear en la rama en la que esté el repo, para que los revises. Los agentes del bucle no pueden ejecutar `git commit`, `push`, `checkout`, `reset`, `stash`… (se les deniega).

**Permisos.** Nadie responde a las preguntas de permiso de un bucle, así que lo que se permite depende de tu **modo de permisos**:

| Modo | En un bucle |
|---|---|
| Automático / Permitir todo | 100 % autónomo: cualquier comando, archivo o MCP, salvo commits/push/cambios de rama. |
| Aceptar ediciones | Archivos en cualquier carpeta; comandos y MCP solo si están en `permitir` o en tus reglas «Permitir siempre». |
| Preguntar | Solo lo que ya es libre, `permitir` y tus reglas «Permitir siempre». |

En todos los modos valen tus reglas de «Nunca» y los repos de solo lectura.

### En una automatización

`bucle:` sustituye a `pasos:`. Se aprueba, se programa y se ve en el Taller como cualquier automatización; el robot muestra «Vuelta N/M» y el panel, el progreso y el coste.

```markdown
---
id: tests-api
name: Tests en verde
cuando:
  cada: 1d
bucle:
  objetivo: "Todos los tests de api pasan"
  repo: api                 # o carpeta: …
  descubrir:                # opcional
    agente: dev
    encargo: "Lista cada test que falla en api como una tarea"
    max-tareas: 4
  hacer: { agente: dev, modelo: normal }
  verificar:
    comando: npm test
    juez: { agente: revisor, modelo: rapido }
  paralelo: 2               # tareas a la vez, cada una en su worktree
  preparar: npm ci          # en cada worktree nuevo
  max-vueltas: 4
  max-coste: 2
permitir: [Bash]
---
```

| Campo | Qué es |
|---|---|
| `objetivo` | La condición de fin, en palabras. Debe poder comprobarse. |
| `repo` / `carpeta` | Dónde trabaja (por defecto, el directorio de trabajo). |
| `descubrir` | Opcional. Un agente busca trabajo y lo devuelve como bloque `tareas`; cada tarea es un bucle. Si no encuentra nada, la ejecución termina como «Nada que hacer». |
| `hacer` | El agente que trabaja (`agente`, `modelo` y `timeout` opcionales). |
| `verificar.comando` | Comando de verificación. Si está, tiene que pasar. |
| `verificar.juez` | Otro agente que decide `HECHO` o `SEGUIR`. Solo se le pregunta si el comando pasó, así no gasta tokens con el build en rojo. El integrado `revisor` (Vera) está hecho para esto. |
| `paralelo` | 1-4. Con más de 1, cada tarea trabaja en su propio **worktree de git** (copia aislada con tus cambios sin commitear incluidos). Al terminar bien, su cambio se aplica sin commitear en el repo; si choca con el de otra tarea, va a Pendiente de ti con su `.patch`. |
| `preparar` | Comando que se ejecuta en cada worktree antes de empezar (instalar dependencias). |
| `max-vueltas` | Por tarea, 1-50 (5 por defecto). |
| `max-coste` | Para la ejecución entera: USD con Claude, premium requests con Copilot. |
| `estado` | Archivo de estado dentro del directorio de trabajo (por defecto `output/bucles/<id>.md`). Cada ejecución añade su sección, así la siguiente sabe qué se probó. |

### Desde el chat

Para algo puntual no hace falta automatización: «arregla los tests de api hasta que pase `npm test`». El Cerebro propone el bucle, tú ves el objetivo, la verificación y los topes (puedes cambiarlos) y lo lanzas. Corre en segundo plano como un trabajo encima del chat («Bucle: …» con vuelta N/M y botón Detener); al terminar, el resultado vuelve al Cerebro como el de cualquier trabajo.
