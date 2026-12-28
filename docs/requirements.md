# message-summarize: requerimientos

Versión 1.5 · 2026-11-25 · Estado: aprobado

Este documento es la única spec del producto: qué hace y cómo se verifica. Cómo está construido está en [arquitectura.md](arquitectura.md) y por qué se decidió cada cosa, en [decisiones.md](decisiones.md). Para agregar o cambiar un requerimiento, ver la sección 8.

## 1. Propósito

**message-summarize** lee los mensajes que llegan a una cuenta de mensajería, los resume con un modelo de lenguaje y entrega un resumen periódico ("digest") que dice qué chats necesitan respuesta, qué pendientes quedaron y qué se puede ignorar.

La primera plataforma soportada es **WhatsApp**. El núcleo no depende de ella: WhatsApp es una *fuente* (de donde salen los mensajes) y un *destino* (adonde va el digest). Telegram, Slack o el correo se agregan más adelante como adaptadores nuevos, sin tocar el dominio.

### 1.1 Objetivos

| ID | Objetivo | Cómo se mide |
|---|---|---|
| OBJ-1 | Que alguien sin conocimientos técnicos lo instale y reciba su primer digest | Desde cero hasta el primer digest en menos de 10 minutos, sin usar la terminal después del instalador |
| OBJ-2 | Que los datos queden bajo control del usuario | Los mensajes se guardan solo en la máquina; nada sale hacia afuera salvo hacia el proveedor de LLM que el usuario eligió, y eso se informa en la interfaz |
| OBJ-3 | Que el digest sea útil | Mismo resultado que la herramienta personal actual con los mismos datos (golden files de la fase 0) |
| OBJ-4 | Que se pueda sumar otra plataforma sin reescribir | Agregar una fuente nueva solo requiere un adaptador que traduzca sus eventos a los eventos de captura (`CaptureMessages`) y, si corresponde, un adaptador de `DeliveryChannel`; `domain/` y `application/` no cambian |
| OBJ-5 | Que el proyecto sea mantenible por terceros | TypeScript estricto, CI en verde, cobertura del dominio de 90% o más |

### 1.2 Alcance de la v1

**Incluye:** una fuente (WhatsApp por Baileys), un destino (el chat propio de WhatsApp), varias cuentas por instalación, proveedores de LLM a elección del usuario (OpenAI, Anthropic, Gemini y Ollama), transcripción de audios local y opcional, web local, CLI, horarios configurables e instalación con Docker (`docker compose up`) y nativa en macOS, Linux y Windows (instalador `.exe` e `install.ps1`).

**No incluye:** otras plataformas de mensajería, responder mensajes en nombre del usuario, envío a terceros, mandar el digest de una cuenta a otra cuenta (cada digest es personal y solo lo recibe la cuenta resumida), acceso remoto a la web (fuera de la red local), app móvil, sincronización entre máquinas, modo multiusuario ni servicio en la nube.

## 2. Glosario

| Término | Significado |
|---|---|
| Cuenta | Una cuenta vinculada en una plataforma (por ejemplo, un número de WhatsApp). Una instalación puede tener varias |
| Fuente | Adaptador que recibe los eventos de una plataforma y los traduce a eventos de captura del dominio (`CaptureMessages`) |
| Destino | Adaptador que entrega el digest (`DeliveryChannel`). En la v1, el chat "Mensaje a mí mismo" de la misma cuenta |
| Conversación | Un chat individual o un grupo |
| Digest | El resumen de todas las conversaciones de una ventana de tiempo, ordenado por secciones |
| Ventana | El intervalo de tiempo que cubre un digest. Arranca donde terminó el anterior (puntero) |
| Horario | Una regla que dispara un digest (por ejemplo, "lun a vie 9:00") |
| Proveedor | El LLM que resume. Hay dos formas de conectarlo: por **API** (OpenAI, Anthropic, Gemini u Ollama local, con clave de API) o por **CLI** (el programa de línea de comandos del proveedor, como Claude Code, Gemini CLI o Codex, con la sesión que el usuario ya tiene iniciada) |
| Solo local | Conversación que se resume únicamente con un proveedor que corre en la máquina |
| Daemon | El único proceso de larga duración que mantiene conexiones, planifica y sirve la web |

## 3. Usuarios

- **Usuario final:** recibe muchos mensajes y quiere saber qué atender. Usa la web y no tiene por qué saber qué es un cron.
- **Usuario técnico:** prefiere Docker o la CLI, usa Ollama, edita el prompt.
- **Contribuidor:** agrega una plataforma o un proveedor. Necesita puertos claros y tests de contrato.

## 4. Requerimientos funcionales

Prioridad: **v1** (necesario para la v0.1.0) o **Luego**. Cada requerimiento tiene un criterio de aceptación verificable.

### 4.1 Cuentas y vinculación

| ID | Requerimiento | Prioridad | Criterio de aceptación |
|---|---|---|---|
| RF-01 | Vincular una cuenta de WhatsApp escaneando un QR desde la web | v1 | El QR aparece en la web en menos de 5 s y se renueva solo cuando vence; al escanearlo, la cuenta pasa a "conectada" sin recargar la página |
| RF-02 | Mostrar el progreso de la sincronización inicial | v1 | Barra de progreso con porcentaje, cantidad de chats y de mensajes guardados, actualizada en vivo (SSE). Al terminar, indica "sincronización completa" |
| RF-03 | Manejar varias cuentas en una misma instalación | v1 | Se pueden vincular dos cuentas o más; cada una tiene sus datos, configuración, horarios y digest separados. Borrar una cuenta elimina solo sus datos |
| RF-04 | Mostrar el estado de cada cuenta | v1 | Estados: conectada, reconectando, sesión cerrada, error. Si la sesión se cierra desde el celular, la web lo avisa y ofrece volver a vincular |
| RF-05 | Reconectar solo ante cortes | v1 | Tras un corte de red, la cuenta vuelve a "conectada" sin intervención y sin perder los mensajes recibidos mientras tanto (los que la plataforma reenvía) |
| RF-06 | Importar una instalación de la herramienta personal anterior | v1 | `message-summarize import --from <ruta>` toma la sesión, la base y la configuración, y la cuenta queda conectada sin escanear el QR otra vez |
| RF-07 | Agregar otras plataformas (Telegram, Slack, correo) | Luego | Una plataforma nueva se suma con un adaptador que alimenta `CaptureMessages` (y, si entrega, implementa `DeliveryChannel` y pasa su suite de contrato), sin cambios en `domain/` ni `application/` |

### 4.2 Captura de mensajes

| ID | Requerimiento | Prioridad | Criterio de aceptación |
|---|---|---|---|
| RF-10 | Guardar los mensajes entrantes y salientes de todas las conversaciones | v1 | Se guardan texto, imagen, video, audio, documento, sticker, ubicación, contacto, encuesta y evento, con una representación de texto para cada tipo. Un mensaje sin texto que no es audio aparece en la transcripción con la representación de su tipo (por ejemplo, "[imagen]"), en grupos y en chats individuales, y nunca hace fallar el digest. Un tipo que el adaptador no maneja se guarda como `other`, con su contenido crudo (RF-17): no aparece en digests ni en Ask y no cuenta como no leído |
| RF-11 | Registrar las ediciones de mensajes | v1 | Un mensaje editado reemplaza al original en el digest |
| RF-12 | Llevar el estado de no leídos por conversación | v1 | El contador refleja lo que muestra el celular: se toma en la sincronización inicial, se actualiza al leer desde cualquier dispositivo, y marcar como no leído en el celular vuelve a incluir el chat. La foto inicial no pisa lo que llegó en vivo |
| RF-13 | Resolver la identidad de los remitentes | v1 | Se muestra el nombre de la agenda si existe; si no, el nombre público y el número con espacios (para poder tocarlo en WhatsApp Web). Los identificadores internos (LID) se traducen a número cuando es posible |
| RF-14 | Excluir conversaciones | v1 | Una conversación excluida (por nombre o identificador) no se guarda ni se resume. Sin exclusiones configuradas no se excluye nada: la falta de la opción no hace fallar ni la captura ni el digest |
| RF-15 | Descargar los audios para transcribirlos | v1 | Los audios de los últimos N días del historial (`transcription.historyAudioDays`, 14 por defecto) y todos los que llegan en vivo se descargan si la transcripción está activa. Las descargas no esperan a whisper, porque la dirección firmada de un audio vence en semanas: el único límite es el tamaño de la carpeta de audios de la cuenta (`transcription.maxMediaMb`, 500 MB por defecto). Con la carpeta llena, las descargas nuevas esperan sin fallar y se retoman cuando una transcripción libera lugar; `doctor` muestra cuánto ocupa |
| RF-16 | Pedir el historial completo al vincular (opt-in) | v1 | La opción `fullHistoryOnLink` (por cuenta, `false` por defecto) hace que el celular mande todo su historial al vincular. Es una excepción aprobada a RNF-17. Todos los tipos de sincronización de historial que entrega la plataforma (inicial, reciente, completo, bajo demanda, nombres) se guardan como historial, sin filtrar; el progreso se registra como `history.progress` con solo cantidades (bloques, mensajes, chats) |
| RF-17 | Conservar el contenido original de cada mensaje | v1 | Cada mensaje guarda en `messages.raw` el contenido decodificado como JSON (con los descriptores de los archivos: `directPath`, `mediaKey`, `url`, `mimetype`, `fileLength`, `seconds`, `fileSha256`, `fileEncSha256`), para poder armar reglas sobre cualquier tipo de mensaje más adelante. Se descartan las miniaturas y nunca se guardan claves de sesión o identidad de Signal |
| RF-18 | Modelar el contenido por tipo | v1 | Se guardan en columnas y tablas propias: a qué mensaje responde (`quoted_*`, incluido si es una respuesta a un estado), si fue reenviado y si es de ver una vez; archivos (`media`), ubicaciones (`locations`), contactos compartidos (`shared_contacts`, uno por contacto), encuestas (`polls`; los votos llegan cifrados y se guardan tal cual en `poll_votes`), pedidos y productos de WhatsApp Business (`orders`, `products`, con los tipos de mensaje `order` y `product`) y reacciones (`reactions`). Las reacciones y los votos no son mensajes: no aparecen en digests ni transcripciones. La transcripción muestra de forma compacta la respuesta a un estado (\"[respondió a tu estado: imagen «…»]\") y el mensaje citado de una respuesta solo si es corto |
| RF-19 | Registrar los mensajes que no se pueden descifrar | v1 | Un mensaje que llega sin contenido se cuenta (`droppedNoMessage`) y se registra como máximo un aviso `capture.undecryptable` por minuto, con la cantidad y sin identificadores |

### 4.3 Transcripción de audios

| ID | Requerimiento | Prioridad | Criterio de aceptación |
|---|---|---|---|
| RF-20 | Transcribir audios localmente con whisper.cpp | v1 | La transcripción reemplaza al "[audio]" en el digest. Nunca se envía audio a un servicio externo |
| RF-21 | Activar o desactivar la transcripción | v1 | Si está desactivada o falta whisper, el producto funciona igual y los audios aparecen como "[audio]" |
| RF-83 | Leer el texto de las imágenes (opcional) | v1 | Opt-in (`imageReading.enabled`, desactivado por defecto). La imagen se descarga igual que un audio (cola durable, solo del host de medios de WhatsApp, 10 MB como máximo), la lee un modelo con visión por el CLI de Claude Code y el texto reemplaza al "[imagen]" en el digest y en Ask; la imagen se borra al leerla. A diferencia del audio, **la imagen sale de la máquina** (va a Anthropic por el proveedor `claude-cli`, el único que lee imágenes): por eso `doctor` lo avisa y pide el consentimiento del proveedor, y una conversación de `localOnlyPatterns` nunca se lee (se revisa al capturar y otra vez justo antes de leer). Sin texto que leer, la imagen sigue como "[imagen]". Si el CLI no puede leer por algo ajeno a la imagen (falta, se venció su sesión, se agotó el cupo), la imagen queda en la cola, se lee cuando vuelve y no frena la transcripción de los audios |
| RF-22 | Descargar el modelo de whisper desde la web | v1 | Se elige el modelo, se ve una barra de progreso y se verifica el checksum al terminar |
| RF-23 | Elegir el idioma de la transcripción | v1 | Configurable por cuenta, con detección automática como opción |

### 4.4 Generación del digest

| ID | Requerimiento | Prioridad | Criterio de aceptación |
|---|---|---|---|
| RF-30 | Resumir cada conversación con un LLM | v1 | Por cada conversación con mensajes en la ventana se obtiene: resumen, pendientes, si necesita respuesta y prioridad (alta, media, baja), con salida JSON validada contra un esquema. Una respuesta que no cumple el esquema (por ejemplo, una prioridad fuera de alta, media o baja) se trata como una llamada fallida de esa conversación: se reintenta y pasa al respaldo según RF-42 y RF-48, y si no se puede resumir se cuenta entre las que fallaron. No corta el digest |
| RF-31 | Resumir solo lo no leído | v1 | Con la opción activa, cada conversación se resume desde su primer mensaje no leído y las ya leídas no aparecen. Los mensajes previos se pasan como contexto, marcados para no resumirlos. Si la fuente no informa qué está leído, la opción no se ofrece y se resume por ventana de tiempo (RF-32) |
| RF-32 | Ventana de tiempo con puntero | v1 | Cada digest arranca donde terminó el anterior. El puntero nunca retrocede; la vista previa no lo mueve. Se puede pedir una ventana explícita (`--hours`, `--from`, `--to`). Sin puntero ni inicio explícito, la ventana cubre las N horas anteriores a su fin (N configurable, 24 por defecto). La ventana es inválida si una fecha no se puede interpretar, si `--hours` no es un número positivo o si un inicio explícito no es anterior al fin; en ese caso el digest falla con un error que lo explica y el puntero no se mueve. Una ventana válida sin mensajes no es un error, incluido el caso en que el inicio sale del puntero y es posterior al fin pedido |
| RF-33 | Ignorar mensajes masivos propios | v1 | Un texto propio de 40 caracteres o más que aparece igual en 3 conversaciones o más no se resume, no cuenta como respuesta y no marca la conversación como leída. La longitud se mide en caracteres Unicode (puntos de código), con el mismo criterio al recibir el mensaje y al resumir |
| RF-34 | Deduplicar avisos repetidos en varios grupos | v1 | El mismo aviso de otra persona en varios grupos se resume una sola vez |
| RF-35 | Ordenar el digest en secciones | v1 | Orden: contactos sin agendar (opcional, destacados), necesitan respuesta, con pendientes, el resto. Dentro de cada sección, por prioridad y luego por cantidad de mensajes |
| RF-36 | Ocultar el detalle de "el resto" | v1 | Con la opción activa, el mensaje enviado muestra solo cuántas conversaciones hay en esa sección; el historial guarda el detalle completo |
| RF-37 | Limitar el tamaño por conversación | v1 | Si una conversación supera el máximo de caracteres (24 000 por defecto), se recortan los mensajes más viejos y se indica. Si la opción falta en la configuración, se usa el valor por defecto |
| RF-38 | Editar el prompt | v1 | El prompt se edita desde la web, admite la variable `{{name}}` y tiene un botón para volver al original. El esquema de salida no es editable |
| RF-39 | Idioma del digest | v1 | Español o inglés, configurable por cuenta: afecta títulos de sección, fechas y prompt por defecto |

### 4.5 Proveedores de LLM

| ID | Requerimiento | Prioridad | Criterio de aceptación |
|---|---|---|---|
| RF-40 | Usar el LLM que prefiera el usuario, por API | v1 | Proveedores por API: OpenAI, Anthropic, Gemini y Ollama. El adaptador de OpenAI acepta una URL base, así que también sirve para cualquier API compatible (LM Studio, OpenRouter, etc.). Todos pasan el mismo test de contrato |
| RF-41 | Elegir proveedor y modelo por cuenta | v1 | No hay proveedor por defecto: el asistente pide elegir uno y la forma de conectarlo (API o CLI), pide la clave de API cuando corresponde y tiene un botón "Probar conexión" que hace una llamada real y muestra el resultado o el error. Para cada proveedor muestra si cobra, si los datos salen de la máquina y qué hace el proveedor con ellos. El modelo nunca se escribe: se elige de una lista (los alias de Claude Code; los modelos instalados en Ollama; y, para OpenAI, Anthropic y Gemini, la lista que da el proveedor, pedida por el daemon con la clave ya guardada). Si la lista no se puede leer, solo Anthropic ofrece una corta de modelos conocidos, marcada como tal; para OpenAI y Gemini se muestra el error y se puede volver a buscar. Un modelo fuera de la última lista conocida (misma dirección y misma clave, vigente) se rechaza al guardar; solo un servidor compatible que no da lista admite un nombre escrito |
| RF-42 | Proveedor de respaldo | v1 | Si una llamada falla, esa conversación se reintenta con el proveedor de respaldo configurado, y el digest indica cuáles se resumieron con el respaldo |
| RF-43 | Conversaciones solo locales | v1 | Una conversación marcada como "solo local" se resume siempre con un proveedor local (Ollama). Si no hay ninguno disponible, se omite y se avisa; nunca se envía a un proveedor externo. Única excepción, elegida por el dueño y apagada por defecto: `connector.includeLocalOnly` deja que el conector (RF-84) las entregue al asistente que las pide |
| RF-44 | Informar el costo o consumo | Luego | El historial muestra tokens usados por digest y proveedor |
| RF-45 | Modelo local chico para Ollama | v1 | El asistente recomienda un modelo según la RAM disponible y lo descarga con barra de progreso. El modelo recomendado se elige con una evaluación contra el set de golden files: tiene que devolver JSON válido en el 100% de los casos y coincidir con el resumen de referencia en "necesita respuesta" en el 90% o más. Candidatos a evaluar en la fase 3: modelos de 3 a 8 mil millones de parámetros (familias Qwen, Gemma, Llama, Phi), revisando cuáles son los vigentes en ese momento |
| RF-46 | Respetar los límites de los planes gratuitos | v1 | Si el proveedor responde por límite de uso (por ejemplo, el plan gratuito de Gemini), se espera y se reintenta respetando el tiempo que indica; si no alcanza, el digest sale con las conversaciones que se pudieron resumir y avisa cuáles faltaron |
| RF-47 | Usar el LLM por su propia CLI | v1 | Para quien ya paga un plan (Claude, ChatGPT, Gemini) o tiene una cuenta gratuita y no quiere sacar una clave de API: se usa la CLI del proveedor con la sesión que el usuario ya inició. Vienen configuradas Claude Code (`claude -p`, la que usa hoy la instalación personal), Gemini CLI y Codex CLI. Además hay un modo **CLI genérica**: cualquier comando que reciba el prompt por stdin y devuelva texto por stdout, configurado como plantilla de comando. Pasa el mismo test de contrato que los proveedores por API |
| RF-48 | Salida estructurada con CLIs | v1 | Si la CLI permite forzar un esquema JSON (como `--json-schema` de Claude Code), se usa. Si no, el esquema va en el prompt, la respuesta se valida y, si es inválida, se reintenta una vez pidiendo corregirla; si vuelve a fallar, esa conversación pasa al respaldo (RF-42) |
| RF-49 | Ejecutar las CLIs sin herramientas | v1 | Las CLIs de proveedores son agentes que pueden leer archivos y ejecutar comandos, y el texto de los chats lo escriben terceros (riesgo de *prompt injection*). Cada llamada corre con las herramientas, MCP y la persistencia de sesión desactivadas (hoy: `--tools ''`, `--strict-mcp-config`, `--no-session-persistence`), en un directorio temporal vacío y con un tiempo máximo. Una CLI configurada solo se habilita si el producto puede verificar que corre así; la CLI genérica muestra la advertencia y pide confirmación explícita |

### 4.6 Entrega

| ID | Requerimiento | Prioridad | Criterio de aceptación |
|---|---|---|---|
| RF-50 | Enviar el digest al chat propio | v1 | Llega al chat "Mensaje a mí mismo" de la cuenta, dividido en partes de 3 500 caracteres como máximo, con formato de WhatsApp |
| RF-51 | No enviar nunca a terceros ni a otra cuenta | v1 | El digest de una cuenta solo se entrega al chat propio de esa misma cuenta. El destino de WhatsApp rechaza con error cualquier otro identificador, incluido el de otra cuenta vinculada en la misma instalación. El motivo: el digest contiene conversaciones privadas de terceros. Los mensajes que el dueño pide mandar por el conector son otra cosa (RF-85) y no pasan por este destino |
| RF-52 | Reintentar envíos pendientes | v1 | Si la cuenta está desconectada al terminar el digest, queda en una cola persistente y se envía al reconectar, aun después de reiniciar el daemon |
| RF-53 | Otros destinos (correo, Telegram, archivo, webhook) | Luego | Implementando `DeliveryChannel` |

### 4.7 Horarios y ejecución

| ID | Requerimiento | Prioridad | Criterio de aceptación |
|---|---|---|---|
| RF-60 | Programar digests desde la web | v1 | Un editor visual (días de la semana + hora) crea el horario; se ve la próxima ejecución calculada. Ejemplo: 9:00 y 18:00 todos los días; el asistente crea esos dos horarios al terminar |
| RF-61 | Cambios de horario en caliente | v1 | Crear, editar o borrar un horario se aplica sin reiniciar el daemon |
| RF-62 | Zona horaria | v1 | Se toma la zona de la computadora (la del navegador, sin consultar la red) al configurar y se puede cambiar después en los Ajustes. Los horarios respetan los cambios de horario de verano |
| RF-63 | Resumir ahora | v1 | Botón en la web y comando en la CLI que genera y envía el digest en el momento |
| RF-64 | Vista previa | v1 | Genera el digest y lo muestra en la web sin enviarlo ni mover el puntero |
| RF-65 | Ejecuciones perdidas | v1 | Si la máquina estaba apagada a la hora programada, al arrancar el daemon corre el digest pendiente una sola vez (no uno por cada horario perdido) |
| RF-66 | Evitar ejecuciones simultáneas | v1 | Si un digest de una cuenta está en curso, otro pedido para esa cuenta espera o se rechaza con un aviso; nunca corren dos a la vez |

### 4.8 Web local

| ID | Requerimiento | Prioridad | Criterio de aceptación |
|---|---|---|---|
| RF-70 | Asistente de primer uso | v1 | Pasos: tu nombre y el de la cuenta → proveedor (con prueba y consentimiento) → QR y sincronización. La página empieza en español; en una instalación nueva sigue el idioma del navegador (español o inglés) y la zona horaria del navegador, y el primer paso tiene un selector Español | English (se escribe el idioma que se ve al guardarlo); después ambos se cambian en los Ajustes; al terminar se crean los horarios por defecto. La transcripción de audios no es un paso: está desactivada hasta que se activa en los Ajustes (RF-21). Se puede retomar si se cierra a mitad |
| RF-71 | Panel | v1 | Estado de cada cuenta, último digest, próxima ejecución, botones de resumir ahora y vista previa |
| RF-72 | Gestión de conversaciones | v1 | Listar y buscar conversaciones; marcarlas como excluidas o solo locales |
| RF-73 | Configuración | v1 | Todas las opciones editables (solo no leídos, ocultar el resto, sin agendar destacados, máximo de caracteres, días de audios del historial, idioma, zona horaria). La configuración se valida al cargarla y al guardarla: un valor inválido se rechaza con un mensaje que indica la opción y el motivo, y una opción que falta toma su valor por defecto |
| RF-74 | Historial | v1 | Lista de digests anteriores con su contenido completo, proveedor usado, duración y errores de cada ejecución |
| RF-75 | Logs | v1 | Ver los últimos logs del daemon, filtrables por cuenta y nivel |
| RF-76 | Pedir algo sobre los chats | v1 | Una pestaña de la cuenta recibe una consulta escrita o dictada (resumen a medida, lista de pedidos, qué dijo alguien) sobre los chats de un período (hoy, 24 h, 3 o 7 días), con un filtro opcional de chats, y la responde con UNA sola respuesta que escribe el modelo viendo todos los chats juntos, no una por conversación. Se elige qué mensajes de cada chat se leen: `unanswered` (lo que otros escribieron después de la última respuesta propia, útil y no masiva, de ese chat, con 3 mensajes anteriores de contexto separados por una línea que dice que lo de arriba ya estaba respondido; un grupo donde la dueña nunca escribió se omite), `unread` (la parte no leída con su contexto, como en el digest) o `all` (todos los de la ventana); por defecto sigue la opción de la cuenta ("solo no leídos": `unread`; si no, `all`). Respeta las exclusiones (el filtro no las pisa); su propio chat, los mensajes masivos y los chats donde solo escribió ella no entran. Cada chat individual llega al proveedor con su número cuando la plataforma lo conoce ("Nombre - ( +54… )", agendado o no), y la respuesta nombra a los contactos así, con los espacios dentro de los paréntesis para que el número se pueda tocar en WhatsApp. El texto es cada chat bajo un título (`### Chat con: <nombre> (agendado|sin agendar)` o `### Grupo: <nombre>`) con sus líneas con fecha y hora, `[VOS]` para la dueña y la transcripción de los audios, los chats con el mensaje recibido más reciente primero. Hasta 150 000 caracteres es una sola llamada; si es más, se parte en partes de hasta 150 000 (un chat más grande que una parte se corta entre líneas y repite su título con "(sigue)"), una llamada de extracción por parte (de a 3) que devuelve solo lo útil para la consulta o exactamente `NADA` (una parte que vuelve con `NADA` se lee una vez más, porque un modelo puede pasar por alto lo que sí está), y una llamada final que junta los extractos sin repetir y escribe la respuesta (la página muestra el avance, parte i de n); si ningún extracto sirvió no hay llamada final. Más de 1 200 000 caracteres falla con un error que pide acortar el período o filtrar chats. La consulta admite hasta 4000 caracteres (en el servidor y en el cuadro de texto) y conserva los saltos de línea. El texto de los chats se trata siempre como no confiable: el prompt lo dice y las llamadas de los proveedores no tienen herramientas (RF-49). Cada proveedor habilitado (Gemini, Anthropic, compatible con OpenAI, Ollama, Claude Code, comando genérico) responde texto libre con el puerto `Answerer` (con un modelo Gemini 2.5, la respuesta lleva un presupuesto de razonamiento de 4096 tokens: sin él, Flash no razona y contesta que no hay nada), con el mismo manejo de claves, topes, redacción y reintentos que el `Summarizer`, y el respaldo (RF-42) pasa al proveedor de respaldo. RF-43: las conversaciones "solo locales" no entran en el texto salvo que todos los proveedores de la cadena sean locales (Ollama); si no, quedan afuera y la respuesta avisa cuántas. La casilla "Mandarlo a mi WhatsApp" (activada por defecto) encola la respuesta terminada, convertida al formato de WhatsApp (`##` en línea en negrita, `**x**` en `*x*`, `-` en `•`) y partida como el digest, por la misma cola de envío y entrega: solo al chat propio de la cuenta (RF-51), nunca a otro destino, y la página muestra si quedó en cola o enviada. Las consultas y respuestas se guardan en la base de la cuenta (las últimas 50, se pueden borrar) y sobreviven a un reinicio; el texto de la respuesta nunca va a eventos ni a logs. No mueve el puntero; corre una consulta a la vez por cuenta. Cada cuenta puede guardar consultas (`askPresets`: lista de `{ name, text }`, hasta 20, nombre de hasta 60 caracteres y texto de hasta 4000) que se eligen con un clic y se pueden guardar o quitar desde la pestaña; el valor de la cuenta reemplaza al de la instalación y, sin ninguna, el programa ofrece dos ("Pedidos" y "Pendientes"). El dictado usa el reconocimiento de voz del navegador, que puede enviar el audio a Google o Apple, y la web lo avisa. Cada cuenta puede definir `askHints`: contexto propio que se suma al prompt solo cuando la consulta contiene alguna de sus palabras como palabra entera (sin distinguir mayúsculas ni tildes); nunca se usa en el digest, y el de la cuenta reemplaza al de la instalación |
| RF-84 | Conector para un asistente en la nube | v1 | Un servidor MCP opcional (`mcp/msum-mcp-http.mjs`, HTTP con OAuth) le permite a un asistente como claude.ai leer los chats. Es de solo lectura, salvo las herramientas de RF-85 y RF-86: ninguna otra manda, borra ni marca nada, y una consulta hecha por ahí nunca se envía a WhatsApp. Herramientas: panorama (qué espera respuesta, qué está sin leer), buscar chats, leer los mensajes tal como se escribieron (autor, hora, cita y transcripción de los audios, por páginas; todos o solo los no leídos, con la regla de RF-31, y de un período en horas, días o fechas), buscar palabras en mensajes y transcripciones (sin distinguir mayúsculas ni tildes, con los mensajes de alrededor) y hacer una consulta (RF-76) y leer su respuesta por separado. Las cuentas, los chats y los digests son *resources*, y hay tres *prompts* en el idioma de la instalación. El daemon decide qué sale, en un solo lugar (`/api/accounts/:id/reader/*`): una conversación excluida (RF-14) y el chat propio no aparecen nunca, ni por nombre ni en una cuenta; una "solo local" (RF-43) tampoco, salvo con `connector.includeLocalOnly` (apagado por defecto, solo en el `config.json` de la instalación), y entonces sale marcada como sensible. Nombrar un chat cerrado responde igual que uno que no existe. Sin esa opción, un digest en el que participó Ollama se retiene entero y una consulta deja afuera las "solo locales" aunque el proveedor sea local. El texto de un digest o de una respuesta ya guardados no se puede separar por chat: puede nombrar uno que se excluyó después. El texto de los chats va siempre dentro de un bloque marcado como no confiable, con un límite al azar que un mensaje no puede cerrar |
| RF-85 | Mandar un mensaje desde el conector (opt-in) | v1 | Con `connector.sendMessages` (apagado por defecto, solo en el `config.json` de la instalación) la herramienta `send_message` del conector (RF-84) manda un texto, tal cual y en el momento, a un contacto o grupo. Recibe el chat y el mensaje (hasta 4000 caracteres). El chat se nombra por su id, su número o su nombre completo, sin distinguir mayúsculas ni tildes: una parte del nombre no alcanza. Como cada persona elige su nombre de perfil y el de sus grupos, el nombre solo sirve para un contacto agendado, y si ningún otro chat lo lleva; un grupo se nombra siempre por su id, porque cualquier miembro puede cambiarle el nombre; ante la duda no se manda nada y se muestran los candidatos para elegir por id. Si el nombre coincide con el de un chat cerrado, la respuesta es la misma que ante cualquier duda, para no revelarlo. Solo llega a chats que el conector puede leer: nunca a uno excluido, a un "solo local" cerrado ni a un número sin chat. La excepción es el chat propio, que se nombra con `me` o con su número: se le puede escribir, pero sigue sin poder leerse ni aparecer. Hasta 10 mensajes cada 10 minutos por cuenta. No hay cola ni reintentos: sin conexión no se manda, y si WhatsApp no confirma se avisa que puede haber salido. No marca "en línea"; el chat queda como leído solo con RF-86. La herramienta se declara como una que modifica, para que el asistente pida permiso, y sus instrucciones exigen que el pedido venga del dueño y no de un mensaje. En el log queda que se mandó, sin el chat ni el texto |
| RF-86 | Marcar un chat como leído desde el conector (opt-in) | v1 | Con `connector.markRead` (apagado por defecto, solo en el `config.json` de la instalación) la herramienta `mark_read` del conector (RF-84) marca un chat como leído en WhatsApp, también en el celular, y `send_message` (RF-85) marca el chat al que escribe, como al responder desde el celular, salvo que se le pida que no (`mark_read: false`). El chat se nombra igual que en RF-85 y solo puede ser uno que el conector puede leer; el propio no. Marca los mensajes ajenos sin leer (hasta 100) y siempre al menos el último, porque el celular puede tener como no leído lo que acá ya no cuenta. Usa la confirmación de lectura de WhatsApp: la otra persona ve los tildes azules, salvo que la cuenta tenga apagadas las confirmaciones, y entonces solo se enteran los dispositivos propios. Leer un chat por el conector no lo marca. Si el mensaje salió y la marca falló, se avisa sin tratarlo como un envío fallido. Lo que llega después de mandar no se marca. Hasta 60 chats a pedido cada 10 minutos por cuenta. En el log queda que se marcó, sin el chat |
| RF-87 | Conectar un asistente que se registra solo (opt-in) | v1 | Con `OAUTH_APPROVAL_KEY` en el entorno del conector (RF-84; sin ella no existe) puede entrar un cliente que se registra solo, como Grok Bot. Registrarse no da nada: al autorizar, una página pide la clave de aprobación del dueño y muestra a quién se entrega el permiso. La dirección de retorno tiene que ser una de una lista cerrada y el código queda atado al cliente y a PKCE. Ese cliente solo lee, salvo que el conector tenga `OAUTH_SELF_REGISTERED_SEND=1` y la instalación `connector.sendMessages`: entonces también tiene `send_message` (RF-85), con el mismo tope de mensajes por cuenta que el cliente fijo, y la página de aprobación lo dice. Un permiso dado para leer no pasa a servir para mandar: hay que aprobarlo de nuevo. No tiene `mark_read` ni marca al mandar, y las conversaciones "solo locales" no aparecen nunca, aunque la instalación haya prendido las opciones de `connector`. Lo aplica el daemon, en rutas propias (`/api/accounts/:id/restricted-reader/*`) donde marcar no existe. Tampoco recibe digests, porque su texto puede nombrar un chat que se cerró después, ni la respuesta de una consulta si las listas de privacidad cambiaron desde que la hizo; puede hacer hasta 10 consultas cada 10 minutos por cuenta. Después de 10 claves equivocadas en un minuto no se mira ninguna hasta que pase. El permiso dura 180 días desde que se aprobó, aunque se renueve. Cambiar la clave de aprobación revoca a todos los que se registraron y no toca al cliente fijo |

### 4.9 CLI

| ID | Requerimiento | Prioridad | Criterio de aceptación |
|---|---|---|---|
| RF-80 | Comandos | v1 | Se instala como `message-summarize` y con el alias corto `msum`. Comandos: `init`, `daemon`, `open`, `link`, `digest [--dry-run --hours --from --to --account]`, `schedule add/ls/rm`, `accounts`, `import`, `doctor`, `service install/uninstall` |
| RF-81 | Diagnóstico | v1 | `doctor` verifica versión de Node, ffmpeg, whisper, modelo, proveedor de LLM, permisos del directorio de datos y estado de cada cuenta, y explica cómo resolver cada problema |
| RF-82 | Abrir la web autenticada | v1 | `open` abre el navegador en la URL local con el token de acceso |

## 5. Requerimientos no funcionales

| ID | Atributo | Requerimiento | Métrica o verificación |
|---|---|---|---|
| RNF-01 | Privacidad | Mensajes, audios, transcripciones y digests se guardan solo en el directorio de datos local. No hay telemetría | Revisión de código + test que falla si hay llamadas de red no declaradas. Las llamadas declaradas incluyen pedir la lista de modelos al proveedor ya elegido, con su clave y solo a su host |
| RNF-02 | Privacidad | Antes de activar un proveedor externo, la web muestra qué datos se envían y a quién | Paso obligatorio del asistente; queda registrado el consentimiento |
| RNF-03 | Seguridad | La web escucha solo en `127.0.0.1` por defecto y exige un token generado en la instalación | Test de integración: sin token responde 401; exponerla en otra interfaz requiere una opción explícita |
| RNF-04 | Seguridad | Las claves de API y la sesión de WhatsApp se guardan con permisos 600 (o ACL equivalente en Windows) y nunca aparecen en logs | Test que verifica permisos; los logs pasan por una lista de campos a ocultar |
| RNF-05 | Portabilidad | Funciona en macOS (arm64 y x64), Linux (x64 y arm64) y Docker (amd64 y arm64). Windows 11 nativo (x64) con instalador `.exe` o `install.ps1`; también por Docker | Matriz de CI con macOS, Linux y Windows + build multi-arch |
| RNF-06 | Instalación | Instalación completa en menos de 10 minutos con buena conexión, sin contar la descarga del modelo de whisper | Prueba cronometrada en VMs limpias antes de cada release |
| RNF-07 | Disponibilidad | El daemon arranca solo con el sistema (servicio del usuario o `restart: unless-stopped`) y se recupera de caídas | Matar el proceso → vuelve en menos de 30 s |
| RNF-08 | Durabilidad | Ningún mensaje recibido ni digest generado se pierde por un reinicio | SQLite en modo WAL; cola de envíos persistente; test de reinicio en mitad de un digest |
| RNF-09 | Rendimiento | Menos de 150 MB de RAM en reposo con una cuenta y sin whisper | Medición en CI |
| RNF-10 | Rendimiento | Un digest de 50 conversaciones tarda menos de 5 minutos con un proveedor en la nube | Medición con proveedor falso con latencia simulada; las conversaciones se resumen en paralelo con un límite configurable |
| RNF-11 | Escala | Funciona con 1 000 conversaciones y 1 millón de mensajes por cuenta | Base sintética en tests de rendimiento; consultas con índices |
| RNF-12 | Observabilidad | Logs estructurados (JSON) con rotación; estado y última ejecución por cuenta visibles en la web | Tamaño máximo de logs configurable (50 MB por defecto) |
| RNF-13 | Internacionalización | Interfaz, digest, prompt por defecto y mensajes de la CLI en español e inglés | Ningún texto de interfaz fuera de los archivos de traducción (regla de lint) |
| RNF-14 | Extensibilidad | Plataformas y proveedores se agregan como adaptadores sin modificar `domain/` ni `application/` | Tests de contrato por puerto; el dominio no importa infraestructura (regla de lint de dependencias) |
| RNF-15 | Mantenibilidad | TypeScript estricto, Biome, Vitest, CI obligatorio en cada PR | Cobertura de dominio de 90% o más y de casos de uso de 80% o más |
| RNF-16 | Compatibilidad | Los datos sobreviven a las actualizaciones | Migraciones versionadas (`schema_version`), probadas desde cada versión publicada |
| RNF-17 | Respeto a la plataforma | El cliente de WhatsApp no se marca "en línea" al conectarse, para que el celular siga recibiendo notificaciones, y no envía nada fuera del chat propio. **Cinco excepciones, aprobadas explícitamente por la persona dueña del proyecto:** (1) la opción `fullHistoryOnLink` de cada cuenta (apagada por defecto, ver RF-16) crea el socket con `syncFullHistory: true`. Es opt-in y solo cambia cuánto historial manda el celular al vincular el dispositivo: el navegador sigue siendo uno de escritorio (WhatsApp lo exige para mandarlo), no se marca "en línea" y no se envía nada; (2) cuando un audio ya no está en los servidores de WhatsApp, se le pide al celular propio que lo vuelva a subir (`updateMediaMessage`, un recibo de reintento de media dirigido solo a la cuenta misma), con un pedido cada 2 s como máximo y hasta 4 intentos por audio; (3) al conectar, se le pide al servidor de WhatsApp el lote siguiente de la cola offline (`offline_batch`, de a 100) cada vez que llega el anterior o pasan 3 s sin novedades, hasta la marca de fin, el cierre del socket o 200 pedidos por conexión, porque Baileys pide uno solo y WhatsApp retiene el resto, incluidos los mensajes en vivo. Ninguna de las tres manda nada a terceros; (4) `connector.sendMessages` (apagada por defecto, ver RF-85) manda un texto a un chat cuando el dueño lo pide por el conector; (5) `connector.markRead` (apagada por defecto, ver RF-86) manda la confirmación de lectura de un chat cuando el dueño lo pide o le escribe por el conector. Las dos últimas son las únicas que llegan a terceros | Configuración fija en el adaptador, cubierta por test; el test verifica que sin la opción el socket sigue con `syncFullHistory: false` y que con ella solo cambia ese valor, y que `sendNode` aparece una sola vez, en el pedido del lote offline |
| RNF-18 | Licencia | MIT, con dependencias de licencias compatibles | Chequeo de licencias en CI |
| RNF-19 | Peso de la web | La web es lo más liviana posible: Svelte 5 compilado con Vite, sin librería de componentes. El daemon la sirve como archivos estáticos | Bundle de JS de menos de 100 KB comprimido (gzip), verificado en CI |

## 6. Restricciones y supuestos

- **Node 22 o superior.** Se usan `node:sqlite` y ESM; no hay módulos nativos de npm, lo que permite empaquetar un binario único más adelante.
- **Baileys** es un cliente no oficial de WhatsApp y hoy se usa una versión RC. Su API puede cambiar; queda aislado en `infrastructure/whatsapp/`, que traduce sus eventos a `CaptureMessages` e implementa `DeliveryChannel`.
- **ffmpeg y whisper.cpp** son dependencias del sistema y opcionales.
- **Un solo daemon por instalación.** Los horarios viven en la base y los ejecuta el daemon (con `croner`); no se escribe en el crontab ni en el planificador del sistema operativo. Lo único que se registra en el sistema es el daemon como servicio.
- Los horarios solo se cumplen si la máquina está encendida y el daemon corriendo. Para garantizarlos hace falta un servidor (Docker en un VPS o una Raspberry Pi).

## 7. Riesgos

| Riesgo | Impacto | Mitigación |
|---|---|---|
| WhatsApp bloquea la cuenta por usar un cliente no oficial | Alto | Aviso legal claro en el README y en el asistente; comportamiento de solo lectura; sin envíos a terceros salvo los que el dueño habilita y pide (RF-85 y RF-86, con tope); sin marcarse en línea |
| Cambios en Baileys o en el protocolo de WhatsApp rompen la conexión | Alto | Versión fijada, Renovate, tests de contrato del adaptador con fixtures grabados |
| El contenido de los chats sale hacia el proveedor de LLM | Alto | Consentimiento explícito (RNF-02), opción solo local (RF-43), Ollama como opción totalmente local |
| El plan gratuito de Gemini puede usar el contenido para mejorar los productos de Google (incluida revisión humana), según sus términos | Alto | El asistente lo advierte al elegir Gemini sin facturación (RF-41) y sugiere marcar como solo locales los chats sensibles. Revisar los términos vigentes antes de cada release |
| Un mensaje de un tercero contiene instrucciones que una CLI con herramientas podría ejecutar en la máquina del usuario (*prompt injection*) | Alto | CLIs sin herramientas, en directorio vacío y con tiempo máximo (RF-49); test que verifica las opciones con las que se lanza cada CLI |
| Los términos de algunos planes de suscripción podrían no permitir el uso automatizado de su CLI | Medio | Revisar los términos de Claude, ChatGPT/Codex y Gemini antes de la v0.1.0 y documentar en el README qué permite cada uno; la responsabilidad de cumplirlos queda del lado del usuario |
| Las CLIs cambian sus opciones entre versiones | Medio | `doctor` verifica la versión y las opciones de cada CLI configurada; tests de contrato con una CLI falsa |
| Un modelo chico de Ollama resume mal o devuelve JSON inválido | Medio | Evaluación contra golden files (RF-45); salida forzada con esquema JSON (`format`) de Ollama; reintento con el respaldo |
| El asistente del conector (RF-84) recibe texto literal, que queda en sus conversaciones, y un mensaje ajeno puede intentar darle órdenes (*prompt injection*) | Alto | Opcional; solo lectura salvo RF-85 y RF-86, que están apagados por defecto, tienen tope y solo llegan a chats existentes; OAuth; excluidas y solo locales afuera por defecto; texto marcado como no confiable. Marcarlo baja el riesgo, no lo elimina: importa qué otras herramientas tiene el asistente |
| La web expuesta da acceso a todos los chats | Alto | Solo localhost + token (RNF-03) |
| Instalación nativa difícil en Windows (whisper, ffmpeg) | Medio | Transcripción opcional; Docker como vía recomendada; `doctor` |
| El nombre o el logo se confunden con la marca WhatsApp | Medio | Nombre neutro (`message-summarize`); WhatsApp se menciona solo como plataforma soportada |

## 8. Cómo se mantiene esta spec

- **Una fila por requerimiento:** ID, qué hace en una oración, prioridad (`v1` o `Luego`) y un criterio de aceptación que un test o una persona pueda verificar.
- **IDs:** uno nuevo toma el siguiente número libre de todo el documento (hoy RF-86 y RNF-20), aunque la fila vaya en otra sección, porque varias secciones ya llenaron su decena. Un ID borrado no se reusa.
- **Regla:** el PR que cambia lo que el usuario ve o recibe (web, CLI, digest, una regla de privacidad o seguridad) cambia su fila en el mismo PR, y el test que lo cubre cita el ID. Un refactor, un test o una dependencia no tocan la spec.
- **Decisiones:** cuando un cambio contradice una fila o una decisión anterior, se agrega una línea fechada en [decisiones.md](decisiones.md).
- **Chequeo:** `npm run check:spec` falla si el código o los tests citan un ID que no está acá, y lista los `v1` que ningún test cita.
- **Trazabilidad:** no se mantiene a mano. Qué parte del código atiende cada área está en [arquitectura.md](arquitectura.md); qué test cubre cada requerimiento se encuentra buscando su ID en `test/`.

Las decisiones de producto y de implementación que estaban en las secciones 9 y 10 de la versión 1.4 están ahora en [decisiones.md](decisiones.md), con la misma numeración.
