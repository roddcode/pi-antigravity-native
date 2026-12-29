<div align="center">
  <img src="https://raw.githubusercontent.com/roddcode/pi-antigravity-native/main/assets/banner.gif" width="1200" alt="Pi Antigravity Native: Gemini y Claude dentro de Pi y Gentle Shell">
</div>

<h1 align="center">Pi Antigravity Native</h1>

<p align="center"><b>Usa tu suscripción de Google Antigravity en Pi y Gentle Shell: Gemini, Claude y Nano Banana, sin clave API.</b></p>

<p align="center">
  <a href="https://www.npmjs.com/package/@roddcode/pi-antigravity-native"><img src="https://img.shields.io/npm/v/@roddcode/pi-antigravity-native?style=for-the-badge&labelColor=1A1218&color=F095C8" alt="npm version"></a>
  <a href="https://github.com/roddcode/pi-antigravity-native/actions"><img src="https://img.shields.io/github/actions/workflow/status/roddcode/pi-antigravity-native/ci.yml?branch=main&style=for-the-badge&labelColor=1A1218&color=F095C8&label=CI" alt="CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-F095C8?style=for-the-badge&labelColor=1A1218" alt="MIT license"></a>
</p>

<p align="center">
  <a href="#instalación">Instalación</a> ·
  <a href="#inicio-rápido">Inicio rápido</a> ·
  <a href="#quién-hace-qué">Quién hace qué</a> ·
  <a href="#comandos">Comandos</a> ·
  <a href="docs/HOW-IT-WORKS.md">Cómo funciona</a>
</p>

<p align="center"><a href="README.md">English</a> · Español</p>

Pi Antigravity Native es una extensión para el agente de código [Pi](https://pi.dev) y para
[Gentle Shell](https://github.com/Gentleman-Programming/gentle-shell). Los conecta con `agy`, la CLI oficial de
Antigravity de Google, para que trabajes con los modelos de tu plan Google AI Pro, Ultra o gratuito. Inicias sesión
con la propia CLI de Google, y tus herramientas, aprobaciones e historial se quedan donde están.

<img src="https://raw.githubusercontent.com/roddcode/pi-antigravity-native/main/assets/demo.webp" width="1200" alt="Sesión de Gentle Shell: Claude dirige la conversación y llama a generate_image, Nano Banana 3 pinta un escritorio nocturno con un pi brillante, una galera, una rosa y un mate, y Claude convierte la imagen en un tema animado con pétalos que caen">

*Gentle Shell se redecora a sí mismo. **Claude** dirige la sesión y escribe el tema. **Nano Banana 3** pinta la
imagen cuando Claude se la pide. Sesión real, con las esperas recortadas y la iluminación retocada a mano.
[Llévate el tema](extras/gentle-night).*

## Instalación

Para usar tu suscripción de Antigravity en Gentle Shell o Pi, primero
[instala la CLI de Antigravity de Google](https://antigravity.google/docs/getting-started/?tab=cli) (en inglés) e
inicia sesión:

```sh
agy login
```

Después, agrega la extensión a Pi:

```sh
pi install npm:@roddcode/pi-antigravity-native
```

O a Gentle Shell:

```sh
gentle-shell install npm:@roddcode/pi-antigravity-native
```

Reinícialo, o ejecuta `/reload` si ya estaba abierto.

Necesitas Node.js `>= 22.19.0`, `agy >= 1.5.1` y Pi `>= 1.7.0` o Gentle Shell. Quita antes cualquier otra extensión
de Antigravity: usan los mismos nombres de modelo y entran en conflicto.

## Inicio rápido

```text
/agy-native setup    # comprueba agy, la sesión, los modelos y la cuota
/model               # elige cualquier modelo agy/*, por ejemplo agy/gemini-4-neon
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

## Quién hace qué

| | Función |
|---|---|
| **El modelo que elijas** (Gemini, Claude o cualquier otro en Pi) | Habla contigo y decide el siguiente paso |
| **Pi o Gentle Shell** | Ejecuta las herramientas, pide aprobación y guarda el historial |
| **`agy`, la CLI de Google** | Conserva tu sesión y sirve los modelos de Antigravity |
| **Nano Banana** | Dibuja, cuando tu modelo llama a `generate_image` |

Por eso la demo muestra a Claude en la barra de estado: Claude no sabe dibujar, así que le pide la imagen a Nano Banana.

## Qué puedes hacer

**Trabajar con Gemini o Claude como modelo principal.** Pi ejecuta cada herramienta con sus propias
aprobaciones, tarjetas y hooks. El razonamiento se ve en vivo y las capturas que pegues llegan al modelo
como imágenes.

**Dar un modelo de Antigravity a tus subagentes.** Mantén tu modelo habitual al mando y asigna un modelo
`agy/*` a los subagentes que exploran, escriben tests o revisan.

**Crear y editar imágenes desde cualquier modelo.** Actívalo con `/agy-native images on`. Tu modelo redacta el
pedido, Nano Banana lo dibuja y el archivo queda en tu proyecto sin sobrescribir nada. Tu modelo también ve el
resultado, así que puedes seguir pidiendo cambios.

<img src="https://raw.githubusercontent.com/roddcode/pi-antigravity-native/main/assets/images.jpg" width="1200" alt="El mismo escritorio generado dos veces: de noche con la lámpara encendida, y editado al amanecer con cada objeto en su lugar">

*Izquierda: la imagen generada. Derecha: «el mismo escritorio al amanecer, con la lámpara apagada».*

**Buscar en la web desde cualquier modelo.** Actívalo con `/agy-native search on`. Google Search responde con
enlaces a sus fuentes.

Las dos vienen desactivadas porque gastan cuota de Antigravity. Una búsqueda medida usó unos 26.000
tokens. Las imágenes tienen además un límite aparte que Antigravity no publica; si una falla, la
herramienta indica si llegaste a un límite o si Google no tenía capacidad libre. Los subagentes no
reciben estas dos herramientas.

## Por qué esta extensión

| | Evidencia |
|---|---|
| **Menos turnos.** El modelo puede usar varias herramientas a la vez | Leer cuatro archivos llevó 2 turnos y 4,2 s, frente a 5 turnos y 9,1 s de uno en uno |
| **Menos cuota al usar herramientas con Gemini.** La conversación se conserva en caché | 70 % menos de entrada sin caché en una tarea de cuatro turnos: 40.309 tokens en lugar de 135.331 |
| **Tu cuota a la vista.** Gentle Shell la muestra en su propia vista; Pi la muestra en la barra de estado y avisa cuando queda un 20 % y cuando se agota | Leerla no gasta tokens y cada cuenta de Google tiene sus propios números |
| **Las herramientas lentas pueden terminar.** El turno del modelo cierra antes de que Pi ejecute una herramienta | Una suite de tests larga nunca queda esperando dentro del turno del modelo |
| **Tu sesión se queda en la CLI de Google** | La extensión nunca lee, guarda ni envía tus credenciales OAuth de Google |
| **Arranque liviano y descubrimiento compartido.** Los módulos pesados se cargan solo al usar Antigravity, y las sesiones concurrentes comparten un único handshake | La carga en Gentle Shell bajó de 273 ms a 53-88 ms (`PI_TIMING=1`); 8 sesiones concurrentes con caché vacía lanzan 1 proceso `agy` en lugar de 8 (0 con caché fresca) |
| **Nada más que instalar** | Sin dependencias npm en ejecución. La CI corre en Windows, macOS y Linux |

Las dos mediciones comparan esta extensión con sus propias versiones anteriores, en una ejecución en Windows con
`agy 1.6.4`. El
[registro de compatibilidad](docs/COMPATIBILITY.md) (en inglés) detalla las condiciones. Los modelos nuevos aparecen
solos, porque los informa `agy`. Para conocer el diseño, lee [cómo funciona](docs/HOW-IT-WORKS.md) (en inglés).

## Comandos

| Comando | Qué hace |
|---|---|
| `/agy-native setup` | Revisa el binario `agy` resuelto, la versión, la sesión, los modelos y la cuota sin gastar un turno |
| `/agy-native quota [id\|all]` | Muestra los límites de 5 horas y semanal de una cuenta o de todas |
| `/agy-native search [on\|off]` | Activa o desactiva `google_search`, o muestra su estado |
| `/agy-native images [on\|off]` | Activa o desactiva `generate_image`, o muestra su estado |
| `/agy-native doctor` | Genera un informe sin datos sensibles para diagnosticar problemas |
| `/agy-native reset` | Detiene `agy` y limpia las sesiones atascadas |
| `/agy-native` | Abre el menú de cuentas y ajustes |

<details>
<summary>Cuentas y el resto de los comandos</summary>

Cada cuenta adicional registra su propio proveedor, `agy-<alias>`, e informa su propia cuota. La extensión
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
Windows 11, con `agy` `1.6.1`, `1.6.4` y `1.6.5`, Pi `1.10.0` y Gentle Shell. El
[registro de compatibilidad](docs/COMPATIBILITY.md) (en inglés) detalla qué se probó en cada versión y
qué falta.

## Preguntas frecuentes

- **¿Qué planes de Antigravity sirven?** Cualquiera que te permita iniciar sesión en `agy`; verás los modelos que
  Google le da a esa cuenta. Hoy el plan gratuito incluye Gemini Helium y Hydrogen, y los planes pagos Google AI Pro y
  Ultra suman Gemini Neon, Gemini Carbon y Claude. La lista vigente está en
  [la página de planes de Google](https://antigravity.google/docs/plans/) (en inglés).
- **¿Gasta la cuota de mi suscripción?** Sí. Los modelos, las búsquedas y las imágenes gastan la cuota de la
  cuenta con la que iniciaste sesión.
- **¿Gasta más cuota que usar `agy` directamente?** Puede pasar, en especial en charlas cortas: una conversación nueva
  lleva las instrucciones y herramientas de Pi además de las propias de `agy`. Los turnos siguientes continúan la misma
  sesión de `agy`, así que ese texto puede salir de la caché. En la tarea de cuatro turnos con Gemini de más arriba,
  entre el 93 % y el 94 % del prompt salió de la caché desde el segundo turno. Aún no hay una comparación amplia
  con la CLI sola.
- **¿Tiene su propio inicio de sesión de Google?** No. Inicias sesión a través de `agy`, que conserva la sesión. La
  extensión no extrae sus tokens ni llama por su cuenta a los servidores de Antigravity.
- **¿Necesito una clave API de Gemini?** No. Puedes configurar una por cuenta si prefieres pagar por API.
- **¿Puedo usar varias cuentas de Google?** Sí. Cada una es un proveedor propio con su propia cuota. La
  extensión nunca cambia de cuenta por ti.
- **¿Antigravity modifica mis archivos?** No. La extensión nunca aprueba pedidos de `agy` para tocar archivos o
  ejecutar comandos (cancela herramientas nativas de orquestación no mapeadas e ignora ejemplos dentro de bloques
  de código Markdown), y Pi ejecuta las herramientas.

## Solución de problemas

Empieza con `/agy-native doctor`: genera un informe que puedes pegar en un [issue](https://github.com/roddcode/pi-antigravity-native/issues), con los correos
y tu carpeta personal ocultos.

<details>
<summary>Mensajes concretos y qué hacer</summary>

- **`agy` no encontrado o sin sesión iniciada:** confirma que `agy --version` funciona, inicia sesión con `agy` y vuelve a ejecutar `/agy-native doctor`.
- **Modelos `agy/*` duplicados o en conflicto:** desinstala cualquier otra extensión de Antigravity antes de cargar esta.
- **HTTP 429 o cuota agotada:** `/agy-native quota` muestra los límites de 5 horas y
  semanal de Gemini y de Claude/GPT, con la hora de reinicio que anunció `agy`. Espera ese reinicio; una segunda cuenta es una
  decisión aparte, no una solución para el límite.
- **`Antigravity rejected this model route. Nothing was sent to agy.`:** un modelo cuyo
  proveedor o API no pertenece a esa cuenta de Antigravity se rechazó antes de ejecutar nada.
  Usa `/model` para elegir un modelo del proveedor actual (`agy` o `agy-<alias>`).
- **`Eligibility check failed`:** Antigravity rechaza esa cuenta de Google a nivel de CLI.
  La extensión informa del fallo y no muestra cifras; verifica la cuenta primero
  en la Antigravity CLI.
- **Sesión atascada tras un turno interrumpido:** `/agy-native reset` (o `reset all`)
  termina los procesos `agy` en segundo plano y limpia las sesiones abiertas.

</details>

## Términos del servicio

Este proyecto no está afiliado a Google ni cuenta con su respaldo. Ejecuta la CLI oficial `agy` con tu
sesión existente y no llama a los servicios OAuth de Antigravity. La sección 6 de los
[términos adicionales de Antigravity](https://antigravity.google/terms) trata el uso con software de
terceros, y las infracciones pueden causar la suspensión del acceso a Antigravity. Léelos y usa solo
cuentas para las que tengas autorización.

## Documentación

- [docs/CONFIGURATION.md](docs/CONFIGURATION.md): todas las variables de entorno y su valor predeterminado
- [docs/HOW-IT-WORKS.md](docs/HOW-IT-WORKS.md): integración ACP, cuota, plano de datos y referencias de caché
- [Cancelar antes me costó toda la caché](https://www.roddcode.com/writing/gemini-prompt-cache-cancelled-turn): por qué se deja terminar el primer turno de Gemini, con las mediciones
- [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md): entornos verificados, nivel de evidencia y comprobaciones pendientes
- [ARCHITECTURE.md](ARCHITECTURE.md): límites de módulos, el ciclo `nothing parked`, invariantes y huecos conocidos
- [SECURITY.md](SECURITY.md): modelo de amenazas, aislamiento de credenciales y límites de permisos
- [CHANGELOG.md](CHANGELOG.md): historial de versiones
- [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md): licencias de terceros

## Licencia

MIT. Consulta [LICENSE](LICENSE) y [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
