<div align="center">
  <img src="https://raw.githubusercontent.com/roddcode/pi-antigravity-native/main/assets/banner.gif" width="1200" alt="Pi Antigravity Native: Gemini y Claude dentro de Pi y Gentle Shell">
</div>

<h1 align="center">Pi Antigravity Native</h1>

<p align="center">
  <a href="https://www.npmjs.com/package/@roddcode/pi-antigravity-native"><img src="https://img.shields.io/npm/v/@roddcode/pi-antigravity-native?style=for-the-badge&labelColor=1A1218&color=F095C8" alt="npm version"></a>
  <a href="https://github.com/roddcode/pi-antigravity-native/actions"><img src="https://img.shields.io/github/actions/workflow/status/roddcode/pi-antigravity-native/ci.yml?branch=main&style=for-the-badge&labelColor=1A1218&color=F095C8&label=CI" alt="CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-F095C8?style=for-the-badge&labelColor=1A1218" alt="MIT license"></a>
</p>

<p align="center">
  <a href="#instalación">Instalación</a> ·
  <a href="#inicio-rápido">Inicio rápido</a> ·
  <a href="#comandos">Comandos</a> ·
  <a href="docs/HOW-IT-WORKS.md">Cómo funciona</a>
</p>

<p align="center"><a href="README.md">English</a> · Español</p>

**Usa Gemini y Claude con tu sesión de Antigravity en [Pi](https://pi.dev) y
[Gentle Shell](https://github.com/Gentleman-Programming/gentle-shell).** Pi conserva el control del
agente, las herramientas, las aprobaciones y el historial. Los modelos llegan por `agy acp`, el
servidor oficial de Google.

## Instalación

```sh
pi install npm:@roddcode/pi-antigravity-native
# Gentle Shell
gentle-shell install npm:@roddcode/pi-antigravity-native
```

Requiere Node.js `>= 22.19.0`, la CLI de Antigravity con sesión iniciada (`agy >= 1.5.1`) y Pi `>= 1.7.0` o Gentle Shell.
No cargues otro puente de Antigravity al mismo tiempo: los IDs de proveedor (`agy/*`) colisionan.

## Inicio rápido

```text
/agy-native setup    # comprueba agy, la sesión, los modelos y la cuota
/model               # elige cualquier modelo agy/*
```

Después, escribe tu prompt como siempre. `setup` no gasta ningún turno del modelo y, si falta
algo, se detiene e indica qué hacer. Las sesiones usan el agente predeterminado de `agy` y
cuestan lo mismo que una sesión normal de la CLI.

<img src="https://raw.githubusercontent.com/roddcode/pi-antigravity-native/main/assets/demo.gif" width="994" alt="Sesión de Gentle Shell: setup pasa y Gemini ejecuta los tests, corrige el error y los vuelve a ejecutar mientras la cuota se actualiza en la barra de estado">

*Sesión real de Gentle Shell con `gemini-4-neon`, acelerada y con las pausas recortadas.*

## Cuatro formas de usarlo

**Como modelo principal.** Elige un modelo `agy/*` y trabaja como siempre. Pi ejecuta cada
herramienta con sus propias aprobaciones, tarjetas y hooks. El razonamiento se ve en vivo y las
capturas que pegues llegan al modelo como imágenes.

**Para tus subagentes.** Mantén tu modelo habitual al mando y asigna un modelo `agy/*` a los
subagentes que exploran, escriben tests o revisan. Heredan los proveedores de la sesión que los inicia.

**Como búsqueda web para cualquier modelo.** Ejecuta `/agy-native search on` y el modelo que estés
usando tendrá una herramienta `google_search` que responde con enlaces a las fuentes. Viene
desactivada: cada búsqueda gasta cuota de Antigravity, unos 26.000 tokens en una búsqueda medida.
Los subagentes no reciben esta herramienta.

**Para crear imágenes con cualquier modelo.** Ejecuta `/agy-native images on` y pide una imagen, o un cambio
sobre una que ya tengas. La crea Nano Banana, de Antigravity; el archivo queda en tu proyecto y tu modelo ve
el resultado. Nunca sobrescribe un archivo.

<img src="https://raw.githubusercontent.com/roddcode/pi-antigravity-native/main/assets/images.jpg" width="600" alt="Dos íconos de zorro generados con el mismo dibujo: el original naranja y el editado azul">

*Izquierda: ícono de un zorro naranja. Derecha: «haz el zorro azul y conserva lo demás igual». Cada una
tardó unos 40 segundos.*

También viene desactivada. Antigravity limita las imágenes por separado, no publica ese límite y a veces no
tiene capacidad libre; la herramienta te dice cuál de las dos cosas pasó.

## Por qué este puente

- **La cuota, donde trabajas.** Gentle Shell muestra tus límites de 5 horas y semanal en su propia
  vista de uso. Pi muestra un indicador y avisa al 20 % y al 0 %. Cada cuenta de
  Google muestra sus propios números.
- **Las herramientas lentas pueden terminar.** El puente cierra el turno del modelo antes de que Pi
  ejecute una herramienta, así que el límite de 180 segundos de MCP no corta una suite de tests larga.
- **Varias herramientas a la vez.** Los modelos pueden leer archivos o iniciar subagentes en paralelo.
  Leer cuatro archivos llevó dos turnos en lugar de cinco en nuestra prueba.
- **Menos cuota al usar herramientas con Gemini.** Las sesiones conservan su prompt en caché desde el
  segundo turno. En una tarea de cuatro turnos, la entrada sin caché bajó de 135.331 a 40.309 tokens.
- **Los modelos nuevos aparecen solos.** `agy` informa los modelos y sus niveles de razonamiento.
- **Tu sesión se queda en `agy`.** La extensión nunca lee, guarda ni transmite tus credenciales OAuth
  de Google.
- **Problemas fáciles de reportar.** Los fallos llevan un código estable y `/agy-native doctor`
  genera un informe sin datos sensibles.
- **Sin dependencias npm en ejecución.** Los tests corren en Windows, macOS y Linux.

¿Quieres los detalles? Lee [cómo funciona](docs/HOW-IT-WORKS.md) (en inglés).

## Comandos

| Comando | Qué hace |
|---|---|
| `/agy-native setup` | Revisa `agy`, la sesión, los modelos y la cuota sin gastar un turno |
| `/agy-native quota [id\|all]` | Muestra los límites de 5 horas y semanal de una cuenta o de todas |
| `/agy-native search [on\|off]` | Activa o desactiva `google_search`, o muestra su estado |
| `/agy-native images [on\|off]` | Activa o desactiva `generate_image`, o muestra su estado |
| `/agy-native doctor` | Genera un informe sin datos sensibles para diagnosticar problemas |
| `/agy-native reset` | Detiene `agy` y limpia las sesiones atascadas |
| `/agy-native` | Abre el menú de cuentas y ajustes |

<details>
<summary>Cuentas y el resto de los comandos</summary>

Cada cuenta adicional registra su propio proveedor, `agy-<alias>`, e informa su propia cuota. El puente
nunca cambia de cuenta por ti. Una cuenta con clave API no tiene cuota de suscripción; su clave se guarda
en el directorio de esa cuenta y nunca se registra.

| Comando | Qué hace |
|---|---|
| `/agy-native accounts` | Lista cuentas, proveedores y correos enmascarados |
| `/agy-native add <id> [alias]` | Agrega una cuenta |
| `/agy-native login <id>` | Inicia sesión en una cuenta adicional |
| `/agy-native apikey <id>` | Define o borra una clave API de Gemini, solo en la interfaz interactiva |
| `/agy-native use-agy-login <id>` | Vuelve a la sesión de Google |
| `/agy-native alias <id> [alias]` | Define o borra el alias |
| `/agy-native email <id> [email]` | Define o borra la cuenta de Google esperada |
| `/agy-native enable <id>` / `disable <id>` | Muestra u oculta los modelos de una cuenta |
| `/agy-native remove <id>` | Olvida una cuenta y pregunta antes de borrar su sesión guardada |
| `/agy-native check [id]` / `models [id]` | Inicia una cuenta una vez, o lista sus modelos |
| `/agy-native status` | Muestra el estado de procesos y sesiones |
| `/agy-native menu` / `help` | Abre el menú, o lista los comandos |

`doctor`, `quota` y `reset` también aceptan el ID de una cuenta.

</details>

## Compatibilidad

La CI prueba Windows, Linux y macOS con Node 22 y 24. Las pruebas en vivo se hicieron hasta ahora en
Windows 11, con `agy` `1.6.1` y `1.6.4`, Pi `1.10.0` y Gentle Shell. El
[registro de compatibilidad](docs/COMPATIBILITY.md) (en inglés) detalla qué se probó en cada versión y
qué falta.

## Solución de problemas

- **`agy` no encontrado o sin sesión iniciada:** confirma que `agy --version` funciona, inicia sesión con `agy` y vuelve a ejecutar `/agy-native doctor`.
- **Modelos `agy/*` duplicados o en conflicto:** desinstala cualquier otro puente de Antigravity antes de cargar este paquete.
- **HTTP 429 o cuota agotada:** `/agy-native quota` muestra los límites de 5 horas y
  semanal de Gemini y de Claude/GPT, con la hora de reinicio que anunció `agy`. Espera ese reinicio; una segunda cuenta es una
  decisión aparte, no una solución para el límite.
- **`Antigravity rejected this model route. Nothing was sent to agy.`:** un modelo cuyo
  proveedor o API no pertenece a esa cuenta de Antigravity se rechazó antes de ejecutar nada.
  Usa `/model` para elegir un modelo del proveedor actual (`agy` o `agy-<alias>`).
- **`Eligibility check failed`:** Antigravity rechaza esa cuenta de Google a nivel de CLI.
  El puente informa de la consulta fallida y no muestra cifras; verifica la cuenta primero
  en la Antigravity CLI.
- **Sesión atascada tras un turno interrumpido:** `/agy-native reset` (o `reset all`)
  termina los procesos `agy` en segundo plano y limpia las sesiones abiertas.

## Términos del servicio

Este proyecto no está afiliado a Google ni cuenta con su respaldo. Ejecuta la CLI oficial `agy` con tu
sesión existente y no llama a los servicios OAuth de Antigravity. La sección 6 de los
[términos adicionales de Antigravity](https://antigravity.google/terms) trata el uso con software de
terceros, y las infracciones pueden causar la suspensión del acceso a Antigravity. Léelos y usa solo
cuentas para las que tengas autorización.

## Documentación

- [docs/HOW-IT-WORKS.md](docs/HOW-IT-WORKS.md): integración ACP, cuota, plano de datos y referencias de caché
- [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md): entornos verificados, nivel de evidencia y comprobaciones pendientes
- [ARCHITECTURE.md](ARCHITECTURE.md): límites de módulos, el ciclo `nothing parked`, invariantes y huecos conocidos
- [SECURITY.md](SECURITY.md): modelo de amenazas, aislamiento de credenciales y límites de permisos
- [CHANGELOG.md](CHANGELOG.md): historial de versiones
- [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md): licencias de terceros

## Licencia

MIT. Consulta [LICENSE](LICENSE) y [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
