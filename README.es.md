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

**Usa Gemini, Claude y Nano Banana en [Pi](https://pi.dev) y
[Gentle Shell](https://github.com/Gentleman-Programming/gentle-shell) con tu sesión de Google
Antigravity.** Esta extensión los conecta con `agy acp`, el servidor de la CLI oficial de Antigravity.
Pi conserva el control del agente, las herramientas, las aprobaciones y el historial. No necesitas una
clave API.

<img src="https://raw.githubusercontent.com/roddcode/pi-antigravity-native/main/assets/demo.webp" width="1200" alt="En Gentle Shell, Claude le pide a Nano Banana un escritorio de caballero con un pi brillante, una galera, una rosa y un mate; después convierte la imagen en un tema animado de Gentle Shell con pétalos que caen">

*Gentle Shell se redecora a sí mismo. Claude dirige la sesión, Nano Banana pinta el fondo y Claude lo convierte
en un tema animado. Sesión real, con las esperas recortadas y la iluminación retocada a mano.*

*¿Te gustó el escritorio? [Llévate el tema](extras/gentle-night): copia sus dos archivos en la carpeta `themes` de Gentle Shell Desktop.*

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

`setup` no gasta ningún turno del modelo. Si falta algo, se detiene e indica qué hacer.

Después, prueba con uno de estos:

```text
Lee package.json, README.md y el archivo de entrada, y explica cómo arranca este proyecto.
```

```text
Ejecuta los tests, corrige el primer fallo y vuelve a ejecutarlos.
```

Para las imágenes, activa la herramienta una vez con `/agy-native images on`:

```text
Pinta un fondo 16:9 para mi shell: un escritorio tranquilo de noche con un π rosa que brilla. Guárdalo como night.
```

## Qué puedes hacer

**Trabajar con Gemini o Claude como modelo principal.** Pi ejecuta cada herramienta con sus propias
aprobaciones, tarjetas y hooks. El razonamiento se ve en vivo y las capturas que pegues llegan al modelo
como imágenes.

**Dar un modelo de Antigravity a tus subagentes.** Mantén tu modelo habitual al mando y asigna un modelo
`agy/*` a los subagentes que exploran, escriben tests o revisan.

**Crear y editar imágenes desde cualquier modelo.** `/agy-native images on` agrega la herramienta
`generate_image`. Nano Banana dibuja la imagen, el archivo queda en tu proyecto y tu modelo activo ve el
resultado, aunque no sea de Antigravity. Nunca sobrescribe un archivo.

<img src="https://raw.githubusercontent.com/roddcode/pi-antigravity-native/main/assets/images.jpg" width="1200" alt="El mismo escritorio generado dos veces: de noche con la lámpara encendida, y editado al amanecer con cada objeto en su lugar">

*Izquierda: la imagen generada. Derecha: «el mismo escritorio al amanecer, con la lámpara apagada».*

**Buscar en la web desde cualquier modelo.** `/agy-native search on` agrega la herramienta
`google_search`, que responde con enlaces a las fuentes.

Las dos vienen desactivadas porque gastan cuota de Antigravity. Una búsqueda medida usó unos 26.000
tokens. Las imágenes tienen además un límite aparte que Antigravity no publica; si una falla, la
herramienta indica si llegaste a un límite o si Google no tenía capacidad libre. Los subagentes no
reciben estas dos herramientas.

## Por qué este puente

| Qué obtienes | Medido o comprobado |
|---|---|
| **Menos turnos.** Los modelos pueden llamar a varias herramientas en una respuesta | Leer cuatro archivos con Claude: antes 5 turnos y 9,1 s, ahora 2 turnos y 4,2 s |
| **Menos cuota al usar herramientas con Gemini.** El prompt queda en caché desde el segundo turno | La misma tarea de cuatro turnos: la entrada sin caché bajó de 135.331 a 40.309 tokens |
| **La cuota, donde trabajas.** Gentle Shell la muestra en su propia vista; Pi, con un indicador y avisos al 20 % y al 0 % | Leerla no gasta tokens. Cada cuenta de Google muestra sus propios números |
| **Las herramientas lentas pueden terminar.** El turno del modelo cierra antes de que Pi ejecute una herramienta | El límite de 180 segundos de MCP no se aplica a tu suite de tests |
| **Tu sesión se queda en `agy`.** | La extensión nunca lee, guarda ni envía tus credenciales OAuth de Google |
| **Nada extra que instalar.** | Sin dependencias npm en ejecución. Los tests corren en Windows, macOS y Linux |

Las fechas, versiones y condiciones de cada prueba están en el [registro de compatibilidad](docs/COMPATIBILITY.md)
(en inglés). Los modelos nuevos y sus niveles de razonamiento aparecen solos, porque los informa `agy`.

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

## Preguntas frecuentes

- **¿Usa mi plan de Antigravity?** Sí. Los modelos, las búsquedas y las imágenes gastan la cuota de la
  cuenta con la que iniciaste sesión. Las sesiones usan el agente predeterminado de `agy` y cuestan lo
  mismo que una sesión normal de la CLI.
- **¿Necesito una clave API de Gemini?** No. Puedes configurar una por cuenta si prefieres pagar por API.
- **¿Puedo usar varias cuentas de Google?** Sí. Cada una es un proveedor propio con su propia cuota. El
  puente nunca cambia de cuenta por ti.
- **¿Antigravity modifica mis archivos?** No. El puente rechaza los pedidos de `agy` para tocar archivos o
  ejecutar comandos, y Pi ejecuta las herramientas.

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

- [docs/CONFIGURATION.md](docs/CONFIGURATION.md): todas las variables de entorno y su valor predeterminado
- [docs/HOW-IT-WORKS.md](docs/HOW-IT-WORKS.md): integración ACP, cuota, plano de datos y referencias de caché
- [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md): entornos verificados, nivel de evidencia y comprobaciones pendientes
- [ARCHITECTURE.md](ARCHITECTURE.md): límites de módulos, el ciclo `nothing parked`, invariantes y huecos conocidos
- [SECURITY.md](SECURITY.md): modelo de amenazas, aislamiento de credenciales y límites de permisos
- [CHANGELOG.md](CHANGELOG.md): historial de versiones
- [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md): licencias de terceros

## Licencia

MIT. Consulta [LICENSE](LICENSE) y [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
