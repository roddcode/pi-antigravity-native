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

Usa Gemini y Claude desde tu sesión de Google Antigravity dentro de
[Pi Coding Agent](https://pi.dev) y [Gentle Shell](https://github.com/Gentleman-Programming/gentle-shell),
mediante el servidor oficial `agy acp` de Google. Pi conserva el bucle del agente, las herramientas,
las aprobaciones, el historial y las extensiones; `agy` es el backend del modelo.

## Instalación

```sh
pi install npm:@roddcode/pi-antigravity-native
# Gentle Shell
gentle-shell install npm:@roddcode/pi-antigravity-native
```

Requiere Node.js `>= 22.19.0`, la Antigravity CLI iniciada (`agy >= 1.5.1`) y Pi `>= 1.7.0` o Gentle Shell.
No cargues otro puente de Antigravity al mismo tiempo: los IDs de proveedor (`agy/*`) colisionan.

## Inicio rápido

```text
/agy-native setup    # comprueba agy, la sesión, los modelos y la cuota
/model               # elige cualquier modelo agy/*
```

Después, escribe tu prompt como siempre. Setup no gasta ningún turno del modelo y, si falta
algo, se detiene e indica qué hacer. Las sesiones usan el agente predeterminado de `agy` y
cuestan lo mismo que una sesión normal de la CLI.

## Qué obtienes

- **Tus herramientas siguen siendo tuyas.** Pi ejecuta cada llamada con sus propias
  aprobaciones, tarjetas y hooks. Ningún turno queda abierto mientras corre una herramienta,
  así que no se aplica el límite de 180 segundos de MCP.
- **Razonamiento en vivo e imágenes reales.** El razonamiento se pliega como en cualquier otro
  proveedor de Pi y las capturas pegadas llegan al modelo como imágenes.
- **La cuota, a la vista.** Gentle Shell muestra los límites de 5 horas y semanal en su propia
  vista de uso; Pi muestra un indicador con avisos al 20 % y al 0 %. Leerlos no gasta turnos
  del modelo en las versiones de `agy` medidas.
- **Modelos nuevos sin actualizar.** Los modelos y niveles de razonamiento los informa `agy`.
- **Búsqueda web opcional para cualquier modelo.** `/agy-native search on` expone una herramienta `google_search` que responde con `search_web` nativo de `agy` mediante la misma cuenta predeterminada. Está desactivada por defecto porque cada llamada consume cuota de Antigravity, y sus resultados son contenido web no confiable que se devuelve con enlaces de fuente.
- **Varias cuentas.** Cada cuenta adicional tiene su propio proveedor (`agy-<alias>`). La cuota
  solo está disponible para la cuenta predeterminada de Google.
- **Errores fáciles de reportar.** Los fallos llevan un código estable y `/agy-native doctor`
  genera un informe sin datos sensibles.
- **Las credenciales se quedan en `agy`.** La extensión nunca lee, guarda ni transmite tus
  credenciales OAuth de Google. En modo clave API, la clave se guarda en el directorio de esa
  cuenta y nunca se registra.
- **Sin dependencias npm en tiempo de ejecución.** La CI prueba Windows, macOS y Linux.

Cómo funciona cada parte: [docs/HOW-IT-WORKS.md](docs/HOW-IT-WORKS.md).

## Subagentes en Gemini

Las sesiones de subagentes heredan los proveedores `agy/*` de la sesión que los inicia. Conserva
tu modelo habitual como agente principal y asigna un modelo `agy/*` a los subagentes que
exploran, escriben tests o revisan. Los subagentes en proceso omiten el registro de esta
extensión (`PI_SUBAGENT_CHILD`), así que `google_search` solo lo registra la sesión principal.

## Comandos

| Comando | Propósito |
|---|---|
| `/agy-native` | Menú de cuentas y ajustes en TUI; resumen de estado en RPC/sin interfaz |
| `/agy-native setup` | Primera ejecución guiada para la cuenta predeterminada: `agy`, inicio de sesión, modelos y cuota; sin turno de modelo |
| `/agy-native search [on\|off]` | Activa o desactiva `google_search` (desactivada por defecto; cada búsqueda consume cuota de Antigravity); sin argumento muestra su estado |
| `/agy-native menu` / `status` / `accounts` | Superposición; estado de proceso, sesiones e inicio de sesión; cuentas, proveedores y correos enmascarados |
| `/agy-native add <id> [alias]` / `login <id>` | Añadir una cuenta (`agy-<alias>`); iniciar sesión de una cuenta adicional mediante `agy acp --login` |
| `/agy-native apikey <id>` / `use-agy-login <id>` | Definir o borrar una clave API de Gemini (solo UI interactiva); volver al inicio de sesión de Google de `agy` |
| `/agy-native alias <id> [alias]` / `email <id> [email]` | Definir o borrar el alias (`agy-<alias>`); definir o borrar la cuenta de Google esperada |
| `/agy-native enable <id>` / `disable <id>` | Registrar una cuenta de nuevo; ocultar sus modelos y detener su proceso |
| `/agy-native remove <id>` | Olvidar una cuenta (pregunta antes de borrar su inicio de sesión guardado) |
| `/agy-native check [id]` / `models [id]` | Arrancar una vez y listar modelos (sin cuota); listar los modelos que ofrece una cuenta |
| `/agy-native reset [id\|all]` | Detener procesos `agy` y limpiar las sesiones en el grupo |
| `/agy-native doctor [id]` | Informe saneado de handshake, host, compatibilidad, modelos, salud de la fuente de cuota y último error de turno ACP |
| `/agy-native quota [id]` | Límites de 5 horas y semanal de la cuenta predeterminada desde `agy usage --json` (sin turno) |
| `/agy-native help` | Mostrar la lista de comandos |

## Compatibilidad

Probado en CI en Windows, Linux y macOS con Node 22 y 24. La evidencia en vivo incluye
`agy` `1.6.1` y `1.6.4`, Pi `1.10.0`, Gentle Shell CLI `5.3.0` y Gentle Shell GPUI `0.1.37`.
La matriz empírica completa, las mediciones de caché, el registro de sincronización con fuentes
upstream y los límites restantes están en [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md); los
detalles de integración están en [docs/HOW-IT-WORKS.md](docs/HOW-IT-WORKS.md).

## Solución de problemas

- **`agy` no encontrado o sin sesión iniciada:** confirma que `agy --version` funciona, inicia sesión con `agy` y vuelve a ejecutar `/agy-native doctor`.
- **Modelos `agy/*` duplicados o en conflicto:** desinstala cualquier otro puente de Antigravity antes de cargar este paquete.
- **HTTP 429 o cuota agotada:** `/agy-native quota` lee los bloques de 5 horas y semanal
  de la cuenta predeterminada para Gemini frente a Claude/GPT mediante `agy usage --json`,
  incluido el reinicio anunciado por `agy`. Espera ese reinicio; una segunda cuenta es una
  decisión aparte, no una solución para el límite.
- **`Antigravity rejected this model route. Nothing was sent to agy.`:** un modelo cuyo
  proveedor o API no pertenece a esa cuenta de Antigravity se rechazó antes de ejecutar nada.
  Usa `/model` para elegir un modelo del proveedor actual (`agy` o `agy-<alias>`).
- **`Eligibility check failed`:** Antigravity rechaza esa cuenta de Google a nivel de CLI.
  El puente informa de la consulta fallida y no muestra cifras; verifica la cuenta primero
  en la Antigravity CLI.
- **Sesión atascada tras un turno interrumpido:** `/agy-native reset` (o `reset all`)
  termina los procesos `agy` en segundo plano y limpia las sesiones en el grupo.

## Términos del servicio

Sin afiliación ni respaldo de Google. Este proyecto usa la CLI oficial `agy` y su propio
servidor `acp` con la sesión existente del usuario; no llama directamente a los puntos de
conexión OAuth de consumo de Antigravity. La sección 6 de los Términos de servicio
adicionales de Google Antigravity restringe que software, herramientas o arneses de
terceros accedan a los puntos de conexión OAuth de consumo de Antigravity, y Google ha
suspendido cuentas de consumo por infracciones. Usa esta extensión solo con cuentas y
servicios para los que tengas autorización, y revisa los términos oficiales antes de
confiar en ella en un entorno gestionado o empresarial.

## Documentación

- [docs/HOW-IT-WORKS.md](docs/HOW-IT-WORKS.md): integración ACP, cuota, plano de datos y referencias de caché
- [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md): entornos verificados, nivel de evidencia y comprobaciones pendientes
- [ARCHITECTURE.md](ARCHITECTURE.md): límites de módulos, el ciclo `nothing parked`, invariantes y huecos conocidos
- [SECURITY.md](SECURITY.md): modelo de amenazas, aislamiento de credenciales y límites de permisos
- [CHANGELOG.md](CHANGELOG.md): historial de versiones
- [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md): licencias MIT de fuentes upstream (`@timmyjl12/pi-agy-bridge`, `pi-claude-code`, `pi-antigravity-bridge`)

## Licencia

MIT. Consulta [LICENSE](LICENSE) y [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
