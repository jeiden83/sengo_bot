# Sengo

![](https://jeiden.s-ul.eu/9dtHHLhw)

Bot de Discord para [**osu!**](https://osu.ppy.sh/) (Bancho, osu!droid y servidores privados). Inspirado en [**owo!**](https://github.com/AznStevy/owo-bot) y [**Bathbot**](https://github.com/MaxOhn/Bathbot).

🔗 **[Para invitar a Sengo a tu servidor](https://discord.com/oauth2/authorize?client_id=1064201701210468454)**

> El servidor mencionado en algunos comandos es el [**Osu Latinoamerica!**](https://discord.gg/Ey2PYd4J73)

---

## 🚀 Requisitos e Instalación

### Requisitos
- **Node.js**: `22.x` o superior.
- **Git**

### Pasos de Instalación
1. Clona el repositorio:
   ```bash
   git clone https://github.com/jeiden83/sengo_bot
   cd sengo_bot
   ```

2. Instala las dependencias:
   ```bash
   npm install
   ```

3. Copia el archivo de variables de entorno y configúralo:
   ```bash
   cp .env.example .env
   ```

4. Rellena las variables de entorno en `.env`:

```env
# ==========================================
# Configuración de Discord
# ==========================================
DISCORD_TOKEN=tu_token_de_discord_aqui
CLIENT_ID=id_de_tu_cliente_aqui
BOT_PREFIX=s.

# ==========================================
# Configuración de osu! API v2
# ==========================================
OSU_CLIENT_ID=tu_id_de_cliente_osu_aqui
OSU_CLIENT_SECRET=tu_secreto_de_cliente_osu_aqui

# ==========================================
# Bases de Datos
# ==========================================
# Supabase (Base de datos principal)
SUPABASE_URL=tu_url_de_supabase_aqui
SUPABASE_KEY=tu_anon_key_de_supabase_aqui

# Turso / LibSQL (Base de datos para Snipes y Top Scores)
TURSO_DATABASE_URL=libsql://tu_base_de_datos.turso.io
TURSO_AUTH_TOKEN=tu_token_de_turso_aqui

# ==========================================
# Renderizado de Replays (Bancho o!rdr y osu!droid)
# ==========================================
# Bancho (.osr): Si no se provee ORDR_API_KEY o ORDR_DEV_MODE=true, se usará el modo simulado de desarrollo
# osu!droid (.odr/.edr): Usa la cola en Supabase (droid_render_jobs y droid_skins)
ORDR_API_KEY=tu_api_key_de_ordr_aqui
ORDR_DEV_MODE=false

# ==========================================
# Integraciones y APIs Externas (Opcionales)
# ==========================================
# Tatsu API (para otorgar experiencia en Starboard)
TATSU_API_KEY=tu_tatsu_key_aqui

# Groq API (para análisis con IA de torneos y hojas de cálculo)
GROQ_API_KEY=tu_api_key_de_groq_aqui

# Google Gemini API (para análisis multimodal y OCR de afiches de torneos en foros)
GEMINI_API_KEY=tu_api_key_de_gemini_aqui

# TypeSafe AI Jev (para comprensión y ejecución de comandos con lenguaje natural)
TYPESAFE_API_KEY=tu_api_key_de_typesafe_aqui

# Token de GitHub (para webhooks de commits)
GITHUB_TOKEN=tu_token_de_github_aqui

# Huismetbenen (para el comando de Reworks de PP)
HUISMETBENEN_ACCESS_TOKEN=tu_token_de_huismetbenen_aqui
HUISMETBENEN_REFRESH_TOKEN=tu_token_de_refresh_huismetbenen_aqui

# Webhook de errores críticos (Opcional)
ERROR_WEBHOOK_URL=url_de_tu_webhook_de_errores_aqui

# Notificaciones push de estado y caídas (ntfy.sh - Opcional)
NTFY_TOPIC=tu_topico_privado_de_ntfy_aqui

# ==========================================
# Configuración de Hosting y URLs Públicas
# ==========================================
# URL pública del bot para OAuth de osu! (/oauth/callback), tarjetas y webhooks
PUBLIC_URL=https://tu-dominio.com

# Sengo Studio Online en Cloudflare Pages (opcional; por defecto usa PUBLIC_URL)
STUDIO_PUBLIC_URL=https://sengo-studio-web.pages.dev

# Cloudflare R2 (Opcional: almacenamiento híbrido de renders con egress $0,
# auto-borrado 7 días y tope seguro en 8.5 GiB con fallback automático a Drive)
CLOUDFLARE_ACCOUNT_ID=tu_account_id_de_cloudflare
CLOUDFLARE_API_TOKEN=tu_api_token_con_permisos_r2
R2_BUCKET_NAME=sengo-studio
R2_PUBLIC_URL=https://pub-xxxx.r2.dev

# ==========================================
# IDs Maestras de Discord
# ==========================================
OWNER_ID=tu_discord_id_aqui
SENGOBOT_GUILD_ID=tu_guild_id_aqui

# ==========================================
# Sesión Web de osu! (Opcional, para s.amigos)
# ==========================================
OSU_SESSION=tu_cookie_osu_session_aqui
OSU_USER_AGENT=Sengo/1.0
```

> [!IMPORTANT]
> **Configuraciones adicionales obligatorias en portales externos:**
> 1. **Discord Developer Portal:** En la sección **Bot**, debes habilitar obligatoriamente los **Privileged Gateway Intents**:
>    - `Message Content Intent` (para que el bot pueda leer los comandos de chat).
>    - `Server Members Intent` (para comandos de roles, identidad y tracking).
> 2. **osu! OAuth Application:** En tus ajustes de osu! (*Account Settings -> OAuth*), debes registrar el **Redirect URI**:
>    - Para local: `http://localhost:3000/oauth/callback`
>    - Para producción/VPS: `https://<tu-dominio>/oauth/callback`
> 3. **Bases de Datos:** Si usas un Supabase/Turso nuevo desde cero, asegúrate de tener creadas las tablas necesarias. Si apuntas a la misma base de datos existente, funcionará directamente sin pasos adicionales.

5. Inicia Sengo:
   ```bash
   node .
   ```

---

## 📖 Guía de Comandos de Sengo

Sengo responde tanto a comandos de chat clásicos con prefijo (`s.`) como a comandos de barra diagonal (**Slash Commands**).

---

### 🎮 Comandos de osu!

#### 🧠 Lenguaje Natural e Inteligencia Artificial (TypeSafe AI / Jev)
* **`s.ai <petición>` o `@Sengo <petición>`**
  Interpreta y ejecuta comandos de Sengo a partir de texto en lenguaje natural usando **Jev (TypeSafe AI)**.
  * *Métodos de activación (Híbrido):*
    * **Mención directa:** `@Sengo dime mi top en std` (en cualquier canal donde el bot esté presente).
    * **Mensaje Privado (DM):** Escribe directo a Sengo sin necesidad de prefijo (ej: `dime mi top en std`, `recomiéndame mapas`, `a cuánto está el bcv`).
    * **Comando con prefijo:** `s.ai <petición>` o `s.? <petición>`.
    * **Slash Command:** `/ai prompt:<petición>`.
  * *Ejemplos soportados:*
    * `dime mi top en std` ➔ `s.top -std`
    * `dime mis mejores jugadas de taiko en lista` ➔ `s.top -taiko -list`
    * `cuál fue mi última partida` ➔ `s.rs`
    * `muestra mi reciente con pass en ctb` ➔ `s.rs -fruits -ps`
    * `dime mi top con double time` ➔ `s.top +DT`
    * `recomiéndame mapas para farmear` ➔ `s.recommend`
    * `cómo están mis skills` ➔ `s.skills`
    * `qué necesito para subir` ➔ `s.subir`
    * `a cuánto está el dólar bcv` ➔ `s.bcv`
    * `cuánto es 100$ a bcv` ➔ `s.cambio 100 USD a BCV`
    * `cuánto es 100 usdt a bcv` ➔ `s.cambio 100 USDT a BCV`
    * `cuánto es 500 mxn a usd` ➔ `s.cambio 500 MXN a USD`
    * `cuál es el reto diario` ➔ `s.daily`
    * `compara mi score en este mapa: <enlace>` ➔ `s.c <enlace>`
    * `¿me puedo pasar este mapa?` ➔ `s.puedo <enlace>`
    * `show me my top 5 plays in mania` ➔ `s.top -mania -list 5`

#### 👤 Perfil y Jugadas
* **`s.osu` o `s.o [usuario]`**
  Muestra el perfil general de un jugador en osu!, con estadísticas de Ranked Play, PP, precisión, medallas, nivel y tiempo de juego.
  * *Flags:*
    * `-promedio` (o `-stats`, `-t100`, `-t200`, `-average`, `-meow`): Muestra un panel de 2 páginas:
      * **Página 1 (Stats del Top):** Tabla con valores mínimos, promedio y máximos del Top (Precisión, Combo, Fallos, PP, Estrellas con mods, BPM, HP, AR, CS, OD y Duración).
      * **Página 2 (Resumen Sengo):** Promedios y datos de Sengo cargados en segundo plano (snipes y #1 nacionales, habilidades de Aim/Velocidad/Precisión/Lectura con `SkillsModel`, PP del Top 10 vs Total, distribución de mods y gemelo más cercano con `TwinModel`).
    * `-d` o `-detail`: Muestra el perfil completo con grados y estadísticas avanzadas.
    * `-std` / `-taiko` / `-ctb` / `-mania`: Cambia el modo de juego.
    * `-bancho` / `-gatari`: Cambia el servidor consultado.
  * *Alias dedicados:* `s.promedio`, `s.topstats`, `s.t100`, `s.t200`, `s.meow`, `s.scores`.
  * *Slash Command:* `/osu [usuario] [modo] [servidor] [promedio]`
* **`s.rs [usuario]` (Recent Score)**
  Muestra la jugada más reciente del usuario.
  * *Flags y Filtros:*
    * `-l` o `-list`: Muestra la lista paginada de jugadas recientes.
    * `-b`: Ordena las jugadas recientes por PP y muestra la mejor.
    * `-? "<búsqueda>"`: Filtra por título, artista, dificultad o mapper (ej: `s.rs -? "monster effect"`).
    * `-m <mods>` / `-mx <mods>`: Filtra por mods exactos o contenidos (ej: `-m HDHR`, `-mx DT`).
    * `-sr <condición>` / `-g <pp>` / `-p`: Filtra por estrellas (`-sr >6`), PP mínimo (`-g 200`) o solo passes (`-p`).
    * `-acc`, `-c`, `-bpm`, `-cs`, `-ar`, `-od`, `-hp`, `-dur`, `-r`, `-rev`: Ordenamiento personalizado.
    * `-std` / `-taiko` / `-ctb` / `-mania`: Cambia el modo de juego.
* **`s.top [usuario]`**
  Muestra las mejores jugadas (Top Plays) de un usuario con filtrado interactivo.
  * *Flags y Filtros:*
    * `-i <índice>`: Muestra el embed individual de una jugada específica (ej: `s.top -i 5`).
    * `+<mods>` o `-m <mods>`: Filtra por mods exactos (ej: `+HDHR`, `+NM`).
    * `-mx <mods>`: Filtra por mods contenidos (ej: `-mx HR`).
    * `-? "<búsqueda>"`: Filtra por título, artista o dificultad (ej: `-? "last goodbye"`).
    * `-g <pp>` o `-pp <pp>`: Filtra por umbral de PP mínimo (ej: `-g 300`).
    * `-r`: Ordena por fecha (más recientes primero).
    * `-c`: Ordena por combo máximo.
    * `-acc`: Ordena por precisión.
    * `-bpm`: Ordena por BPM más alto (ajustado por mods DT/HT).
    * `-cs`: Ordena por Circle Size (CS) más alto (ajustado por mods HR/EZ/DA).
    * `-ar`: Ordena por Approach Rate (AR) más alto (ajustado por mods HR/EZ/DT/HT/DA).
    * `-od`: Ordena por Overall Difficulty (OD) más alto (ajustado por mods HR/EZ/DT/HT/DA).
    * `-hp`: Ordena por HP Drain más alto (ajustado por mods HR/EZ/DA).
    * `-rev` (o `-reverse`, `-inv`): Invierte el orden del listado (ej: `-ar -rev` para menor AR primero, o `s.top -rev` para menor PP primero).
    * `-p <página>`: Navega a una página específica.
    * `-std` / `-taiko` / `-ctb` / `-mania`: Cambia el modo de juego.
* **`s.c` o `s.compare [usuario]`**
  Compara las puntuaciones del usuario en el último mapa consultado en el canal.
  * *Flags:*
    * `-i <índice>`: Muestra el embed detallado de la puntuación en ese índice.
    * `+<mods>` / `-m <mods>`: Filtra por mods exactos.
    * `-mx <mods>`: Filtra por mods contenidos.
    * `-g <pp>`: Filtra puntuaciones con PP mayor o igual al valor.
    * `-ps`: Filtra mostrando solo jugadas completadas (passes).
    * `-p <página>`: Navega a una página específica.
* **`s.lazer` y `s.classic`**
  Alterna el cálculo y visualización de un embed de jugada reciente entre la puntuación estandarizada de **Lazer** (máx. 1M) y **Classic Score**.
  * *Uso:* Ejecutar `s.lazer` o `s.classic` respondiendo a un embed de jugada o enviándolo directamente tras una score.
* **`s.sim [mapa] [+mods] [acc%] [combox] [missesm]`**
  Simulador avanzado de jugadas y cálculo de PP para cualquier mapa. Permite proyectar puntuaciones personalizando parámetros.
  * *Ejemplos:*
    * `s.sim +HDDT 98.5% 1200x 2m`
    * `s.sim 99.2% 5x100 1x50`
* **`s.puedo [mapa/enlace] [+mods] [usuario]`**
  Calcula tus probabilidades de pasar (**Pass**) o hacer Full Combo (**FC**) en un beatmap.
  * *Cómo lo calcula:*
    * **Pass vs FC por separado:** Evalúa por aparte la probabilidad de supervivencia (Pass) y de consistencia (FC). En mapas de saltos (Aim), el techo de Pass puede quedar hasta ~1.5★ por encima del límite de FC.
    * **Curva de strains:** Desglosa Aim y Speed del mapa en intervalos de 400ms con `sengo-pp`.
    * **HP y BPM:** Tiene en cuenta el HP Drain y penaliza cuando el BPM supera tu zona cómoda en mapas de streams.
    * **Filtro de mods:** Separa mods asistidos (`RX`, `AP`, `AT`), de reducción (`EZ`, `HT`) o velocidad (`DT`) para evitar falsos positivos.
  * *Gráfica:*
    * Genera una imagen (1920x760 px) con la curva de strains a lo largo del mapa (Aim en magenta, Speed en cian), tus referencias de Pass y FC, y una comparativa con tu perfil.
  * *Flags y Filtros:*
    * `+<mods>` o `-m <mods>`: Simula la predicción con mods específicos (ej: `+HDDT`, `+HR`).
    * `-u <usuario>` o mención: Evalúa a otro jugador en vez del usuario vinculado.
    * `-std` / `-taiko` / `-ctb` / `-mania`: Cambia el modo de juego.
    * `-bancho` / `-gatari`: Cambia el servidor consultado.
  * *Alias:* `s.pass`, `s.canipass`, `s.canifc`.
* **`s.subir`**
  Sube y calcula los datos detallados de una jugada a partir de un archivo `.osr` adjunto o respondiendo a un embed de score compatible.
  * *Flags:* `-m <mods>` para sobrescribir o forzar mods detectados (ej: `-m HDDT`, `-m NM`).
* **`s.replay`**
  Analizador técnico de archivos `.osr` adjuntos.
* **`s.render`** / **`/render`**
  Renderiza replays a vídeo mediante dos motores independientes (separados por subcomandos en Slash y con autodetección por extensión en Chat):
  * **🖥️ Bancho / osu!standard ([o!rdr](https://ordr.issou.best/)) — archivos `.osr`:**
    * *Slash:* `/render osu [file] [skin] [resolution]` y `/render config`.
    * *Chat:* `s.render [.osr]` (o respondiendo a un embed Top Global), `s.render osu ...`, `s.render config` (`-config`).
    * *Flags:* `-skin <nombre>` (skin de o!rdr; si se omite usa tu preset), `-res <1280x720|1920x1080>`.
  * **📱 osu!droid (Renderer propio de Sengo) — archivos `.odr` / `.edr`:**
    * *Slash:* `/render droid [file] [skin] [resolution] [fps] [preset] [trim]` (con autocomplete de skins publicadas y presets de Sengo Studio) y `/render skins [set]`.
    * *Chat:* `s.render [.odr/.edr]`, `s.render droid ...`, `s.render studio`, `s.render skins` (`-skins`) y `s.render setskin <slug|nombre|default>` (`-setskin` / `-default`).
    * *Flags:* `-skin <slug|nombre>` (búsqueda exacta o parcial en `droid_skins`), `-res <1280x720|1920x1080>`, `-fps <30|60|120>` (por defecto: 30 FPS), `-preset <nombre>`, `-trim <inicio-fin>` (ej. `-trim 0:55-1:05` o `-start`/`-end`, conservando combo/acc/PP exactos), `-nocache`.
    * *Skin predeterminada:* al guardarla con `/render skins set` o `s.render setskin`, se aplica automáticamente a los botones de render en `.rs -droid`, `.top -droid` y `.c -droid`.
* **`s.card [usuario]`**
  Genera una tarjeta de perfil visual en Canvas con estadísticas, pilares de habilidades (Aim, Speed, Acc, Reading) y títulos dinámicos.
  * *Flags:*
    * `-mapper` / `-mpr`: Genera la tarjeta estética de perfil para mappers/creadores (estilo glassmorphism, estadísticas de creador, stacks de habilidades, último mapa subido y ranking).
    * `-embed`: Envía la tarjeta dentro de un embed interactivo.
    * `-userpage` / `-bbcode`: Envía por DM el snippet BBCode para colocar la tarjeta dinámica en el perfil de osu!.
    * `-compact`, `-linea`, `-panoramica`, `-ultra`, `-mini`: Presets de dimensiones y diseño.
    * `-refresh`: Fuerza la recarga ignorando la caché de 1 hora.
* **`s.skills [usuario]`**
  Desglosa las habilidades de la tarjeta de perfil a partir de tus mejores jugadas.
  * Muestra los promedios en puntos de Aim, Speed, Accuracy y Reading junto con el Top 3 de jugadas demostradas por cada habilidad. Soporta servidores alternativos (`-droid`, `-bancho`, `-gatari`, `-mameosu`) tanto en chat como en `/skills`.
  * *Ranking de Servidor de Habilidades:*
    * `s.skills -server` (o `-servidor`, `-guild`, `-srv`): Tabla de clasificación de habilidades de los miembros vinculados en el servidor local.
    * `s.skills -server <id>`: Consulta el ranking de habilidades para un servidor de Discord específico por su ID.
    * `s.skills -server [id] [habilidad] [-modo]`: Permite filtrar por habilidad específica (`aim`, `speed`, `acc`, `reading`, etc.) y modo de juego (`-taiko`, `-fruits`, `-mania`).
  * *Ranking Nacional de Habilidades:*
    * `s.skills -top -nacional` (o `s.skills -nacional`): Tabla de clasificación nacional de habilidades de los jugadores vinculados en Sengo (con respuesta instantánea y paginada en base de datos).
    * `s.skills -aim -nacional` / `s.skills -speed -pais CL` / `s.skills -reading -pais MX`: Clasificación nacional filtrada por habilidad específica y país (admite `-pais <código>` ej: `VE`, `CL`, `MX`, `AR`, `CO`, etc.).
  * *Mejores Jugadas por Habilidad:*
    * `s.skills -top` o `s.skills -aim` / `-speed` / `-acc` / `-reading`: Muestra la lista interactiva de mejores jugadas del usuario ordenadas por los puntos de esa habilidad.
  * *Alias:* `s.skill`, `s.ts`.
* **`s.antiskills [usuario]`**
  Muestra tus debilidades relativas, mods que más te cuestan y el tipo de mapa que más se te complica.
  * Compara cada habilidad frente a tu punto fuerte y marca la diferencia (🔴 Crítico, 🟡 Notable, 🟢 Equilibrado).
  * Revisa tu tasa de chokes en el Top 100 ($0.95^i$), tu techo de FC frente a los mapas que intentas pushear y tus límites de BPM.
  * Detecta qué mods usas menos o te cuestan más (por ejemplo, HR si juegas casi todo con EZ, o viceversa).
  * Resume el tipo de mapa más difícil para tu perfil (lectura densa, streams largos, precisión, saltos amplios o maratones) con sugerencias prácticas.
  * *Flags:* `-std`, `-taiko`, `-fruits`, `-mania` (para cambiar el modo de juego), `-droid`, `-gatari`, `-bancho` (servidor), `-force` (ignorar caché).
  * *Slash Command:* `/antiskills [usuario] [modo] [force]`
  * *Alias:* `s.antiskill`, `s.antihabilidades`, `s.debilidades`, `s.weaknesses`, `s.blindspots`.
* **`s.twins [usuario]`**
  Encuentra a tu gemelo de juego en osu! según la afinidad y ponderación matemática real de tus mods en tus mejores jugadas (decaimiento $0.95^i \times \text{pp}$), cercanía de PP o similitud de habilidades.
  * *Búsqueda para otro usuario:* Puedes especificar un jugador directamente por parámetro (ej: `s.twins milin`, `s.twins heidy_ls173`), mediante `-u <usuario>` o mencionando al usuario de Discord. Si se omite, buscará gemelos para tu cuenta vinculada.
  * *Vistas interactivas (Botones):*
    * **📊 Perfil y Mods / Skills:** Comparativa lado a lado en bloque ANSI del porcentaje ponderado de cada mod (o desglose de habilidades si se usa `-skills`), diferencia porcentual y barra visual de afinidad general. Navegación fluida entre los mejores candidatos.
    * **🗺️ Tops Compartidos:** Análisis de intersección de beatmaps en el top 100/200 de ambos jugadores, porcentaje de solapamiento y lista detallada de jugadas en común con PP, mods y precisión de cada uno.
    * **🏆 Tops del Gemelo:** Consulta rápida de las mejores jugadas registradas del gemelo para descubrir mapas recomendados que se adapten a tu estilo.
    * **📜 Vista de Lista Compacta:** Permite alternar entre la vista detallada y la lista paginada de a 5 gemelos.
  * *Flags y Filtros Avanzados:*
    * `[usuario]` o `-u <usuario>`: Busca gemelos para ese jugador específico en lugar del tuyo.
    * `-mods <mods>` / `+<mods>`: Evalúa la afinidad considerando únicamente la combinación de mods indicada (ej: `s.twins -mods EZ` o `s.twins -mods HDDT`).
    * `-pp`: Ordena los gemelos por cercanía en PP respecto a tu perfil (del más cercano al más lejano).
    * `-skills [ACC|AIM|SPEED|READING|STAMINA]`: Busca gemelos por cercanía en habilidades específicas o generales en lugar de mods.
    * `-pais [código]`: Si se especifica un país (ej: `s.twins -pais CL`), filtra exclusivamente gemelos de ese país. Si se usa sin parámetro (`s.twins -pais`), prioriza y muestra primero a los gemelos de tu país.
    * `-l` / `--list`: Muestra los resultados en una lista compacta de a 5 jugadores por página con navegación interactiva.
    * `-i <número>`: Salta directamente al índice o página del gemelo seleccionado (ej: `s.twins -i 4`).
    * `-rank` / `-close` / `-nivel`: Filtra únicamente jugadores con rango global similar al tuyo.
    * `-std`, `-taiko`, `-fruits`, `-mania`: Cambia el modo de juego a comparar.
  * *Slash Command:* `/twins [usuario] [modo] [mods] [pp] [skills] [pais] [priorizar_pais] [lista] [indice] [rank]`
  * *Alias:* `s.twin`, `s.gemelo`, `s.gemelos`, `s.similar`.

---

#### 📱 osu!droid (Cliente Móvil)
* **Soporte nativo mediante el flag `-droid` (chat) o `server: osu!droid` (slash)**
  Integración completa con la infraestructura oficial de osu!droid (`new.osudroid.moe/api2/`) y el motor nativo de dificultad/DPP (`@rian8337/osu-difficulty-calculator`), incluyendo soporte para **Custom Speed (`CS`)** (con multiplicación `DT/HT × CS`):
  * Perfil, jugadas y tablas: `s.osu -droid`, `s.rs -droid`, `s.top -droid`, `s.lb -droid` (con filtros `-m`, `-mx` y `-friends` de servidor), `s.c -droid`, `s.gap -droid`, `s.nacional -droid`, `s.entre -droid`, `s.card -droid`, `s.skills -droid` (incluyendo `-server` y `-nacional`), `s.antiskills -droid`, `s.recommend -droid` y `s.matchcost -droid`.
  * Mapas y simulación: `s.m -droid`, `s.sim -droid` (soporta `+CS(1.25x)` / `+HDCS(1.6x)`), y `s.puedo -droid`.
  * Todos los equivalentes Slash (`/osu`, `/rs`, `/recent`, `/top`, `/lb`, `/c`, `/gap`, `/nacional`, `/entre`, `/card`, `/skills`, `/antiskills`, `/recommend`, `/recomendar`, `/matchcost`, `/m`, `/sim`, `/puedo`) con `server: osu!droid`, soporte User-Installable y paridad en lenguaje natural (`@Sengo`).
  * Renderizado de replays y skins: `/render droid`, `/render skins [set]` (con autocomplete), `s.render [.odr/.edr]`, `s.render skins`, `s.render setskin <slug|default>` y botones de render directos en `.rs -droid`, `.top -droid` y `.c -droid`.
  * Vinculación: `s.link -droid <nombre_o_uid>` / `s.link -droid unlink` (o `/link server:osu!droid user:<nombre_o_uid|unlink>`).

---

#### 🏆 Competitivo, Rankings y Estadísticas
* **`s.lb` o `s.leaderboard`**
  Muestra la tabla de clasificación global o nacional del último mapa consultado.
  * *Flags:*
    * `-pais [código]`: Muestra el leaderboard del país indicado (o autodetecta el tuyo si estás vinculado).
    * `+<mods>` / `-m <mods>`: Filtra por combinación de mods.
    * `-stable` / `-lazer`: Alterna entre rankings clásicos o estandarizados de lazer.
    * `-std` / `-taiko` / `-ctb` / `-mania`: Cambia el modo de juego.
* **`s.snipes [usuario]`**
  Monitoreo de tops nacionales (#1s del país en **osu!std**), rivales y estadísticas de francotirador (exclusivo para el modo osu!standard).
  * *Modos y Flags:*
    * `s.snipes`: Resumen general con gráfico de barras por dificultad.
    * `s.snipes -d`: Perfil detallado de habilidad (estrellas, mappers más jugados, stats técnicos e hitos).
    * `s.snipes -nemesis`: Análisis de rivales (a quién has snipeado y quién te ha snipeado).
    * `s.snipes -top`: Lista paginada interactiva de tus #1s nacionales.
      * *Filtros en `-top`:* `-sr>5 -sr<8` (rango de estrellas), `+<mods>`, `-? "<texto>"`, `-g <pp>`, `-r`, `-c`, `-acc`, `-bpm`, `-cs`, `-ar`, `-od`, `-hp`, `-rev`, `-i <n>`.
    * `s.snipes -top -nacional`: Tabla de clasificación de tops nacionales (#1s) y snipes de tu país (admite `-pais <código>` ej: `-pais MX`).
* **`s.global`**
  Muestra la tabla de clasificación global de osu! (Bancho, Gatari, Mamesosu u osu!droid), Ranked Score global, variantes 4K/7K de mania, ranking de amigos con comparativa de PP, ranking del servidor de Discord o las mejores jugadas globales por PP.
  * *Flags:*
    * `-score`: Ordena por Ranked Score (Bancho y Mamesosu).
    * `-4k` / `-7k`: Ranking de `osu!mania` por variante 4K o 7K (Bancho).
    * `-friends [usuario]` / `-amigos [usuario]`: Filtra el ranking global de Bancho por amigos con resaltado propio y delta de PP (requiere vinculación OAuth; combinable con `-score`).
    * `-server` / `-servidor`: Muestra el ranking de los miembros vinculados del servidor de Discord actual (Bancho y osu!droid; combinable con `-score`).
    * `-plays`: Muestra las mejores jugadas globales por PP desde `osu.ppy.sh/rankings/top-plays` (Bancho) con estrellas reales calculadas con `sengo-pp`. Admite filtros `-m <mods>`, `-mx <mods>`, `-pais <código>`, `-? "<texto>"`, `-g <pp>`, `-sr<op><val>`, `-r`, `-acc`, `-c`, `-rev` y vista detallada `-i <n>`.
    * `-bancho` / `-gatari` / `-mameosu` / `-droid`: Cambia el servidor de osu! a consultar.
    * `-std` / `-taiko` / `-ctb` / `-mania`: Cambia el modo de juego.
    * `-p <página>`: Salta directamente a la página indicada.
  * *Slash Command:* `/global [modo] [servidor] [vista] [variante] [amigos_usuario] [page] [pais] [mods] [search] [sr] [min_pp] [index]`
* **`s.nacional [código/nombre]`**
  Muestra la tabla de clasificación por PP, por tops (#1s), o las mejores jugadas individuales por PP de un país específico.
  * *Flags:*
    * `-skills [habilidad]` / `-aim` / `-speed` / `-acc` / `-reading` / `-stamina`: Muestra el ranking nacional de habilidades de los jugadores registrados del país (ej: `s.nacional -skills`, `s.nacional -skills speed CL`, `s.nacional -skills acc ES`).
    * `-pp`: Muestra el ranking de mejores jugadas por PP a nivel nacional (admite `-pais <código>`, `-m <mods>`, `-mx <mods>`, `-sr>X`, `-g <pp>`, `-? "<texto>"`, `-r`, `-c`, `-acc`, `-bpm`, `-cs`, `-ar`, `-od`, `-hp`, `-rev`, `-i <n>`).
    * `-tops`: Muestra el ranking nacional ordenado por cantidad de #1s y snipes del país (admite `-pais <código>` ej: `s.nacional -tops -pais MX`).
    * `-acc`: Ordena por precisión (Acc).
    * `-score` / `-totalscore`: Ordena por Ranked Score o Score Total.
    * `-regional [región]`: Muestra la clasificación regional (osu!World).
    * `-std` / `-taiko` / `-ctb` / `-mania`: Cambia el modo de juego.
  * *Slash Command:* `/nacional [pais] [skills] [pagina] [pp] [tops] [mods] [buscar] [sr] [minpp] [index] [acc] [score] [totalscore] [regional]`

* **`s.regional [región]`**
  Consulta clasificaciones regionales de [osu!World](https://osuworld.octo.moe/).
  * *Flags:* `lista` (muestra regiones disponibles), `-pais [código]`.
* **`s.gap`**
  Muestra la brecha (gap) y diferencia exacta de puntuación, precisión y PP de los usuarios del servidor en el último mapa consultado.
  * *Flags:* `-p <página>`, `-force` (fuerza actualización desde la API), `$reply` (aplica sobre el mapa del mensaje respondido).
* **`s.entre [jugador1] [jugador2]`**
  Compara cara a cara las estadísticas generales (PP, rango, precisión, nivel, tiempo de juego, medallas) entre dos jugadores y calcula quién domina en más categorías.
* **`s.ranked` o `s.rk [usuario]`**
  Estadísticas de Ranked Play (matchmaking de lazer) de un usuario (ELO/rating, victorias, partidas jugadas, winrate).
  * *Flags:* `-top` (clasificación global), `-server` (clasificación del servidor), `-wins` / `-winrate` / `-plays`.
* **`s.amigos`**
  Compara y muestra el ranking entre tus amigos mutuals de osu! agregados a Sengo.
  * *Flags:* `-p <página>`, `-pais <código|self>`, `-std` / `-taiko` / `-ctb` / `-mania`.

---

#### 🗺️ Mapas, Recomendaciones y Rendimiento
* **`s.m` o `s.map [id_mapa] [+mods]`**
  Calcula y muestra estadísticas detalladas y valores de PP ajustados a mods de cualquier beatmap. Si no se provee ID, busca en el historial del canal.
  * *Flags:* `+<mods>` / `-m <mods>`, `-mapset` (muestra dificultades del mapset), `-std` / `-taiko` / `-ctb` / `-mania`.
* **`s.recommend` o `s.rec`**
  Sugiere mapas para subir PP según tu nivel, tus habilidades (Aim, Velocidad, Lectura, Resistencia, Precisión) y tu estilo (tanto para FCs como para mapas de mayor dificultad).
  * *Flags:*
    * `-std` / `-taiko` / `-catch` / `-mania`: Cambia el modo de juego para recomendaciones de mapas nativos.
    * `-pp <valor|rango>`: Filtra por PP objetivo (ej: `-pp 300` o `-pp 250-300`).
    * `-mods <mods>`: Filtra por mods específicos (ej: `-mods HDDT`, `-mods NM`).
    * `-aim` / `-speed` / `-length` / `-rarezas` / `-tags`: Filtra directamente por estilo de juego o patrones.
    * `-usertag <tag>`: Filtra por un tag específico de la comunidad (ej: `-usertag jumps/cross-screen`).
    * `-usertags`: Muestra la lista interactiva de tags comunitarios disponibles.
    * `-jugados`: Incluye mapas que ya estén en tu Top 100 (por defecto los excluye).
    * `-force`: Fuerza la recarga ignorando la caché.
  * *Ejemplos:*
    * `s.rec -taiko -pp 350`
    * `s.rec -pp 250-300 -mods HDDT`
    * `s.rec -aim -jugados`
    * `s.rec -usertag jumps/cross-screen`
* **`s.rework`**
  Estima el PP de mapas o compara el perfil de un usuario frente a los reworks próximos de PP calculados por [pp.huismetbenen.nl](https://pp.huismetbenen.nl/).
  * *Flags:* `-lista` (lista reworks activos), `-top` (top 5 recalculado), `[mapa] +mods` (estima PP del mapa bajo el rework).
* **`s.whatif <pp> [usuario]`** (alias: `s.wi`, `s.what_if`)
  Inserta una puntuación hipotética de *X* pp en tu top 100 (Bancho o osu!droid) y proyecta tu nuevo PP total, posición en tu top y rango global/nacional aproximado.
  * *Flags:* `-std`, `-taiko`, `-fruits`, `-mania`, `-droid`, `-bancho`, `-stable`, `-lazer`.
  * *Ejemplos:* `s.whatif 400`, `s.whatif 500pp Milin -droid`
* **`s.rank <rango> [PAÍS] [usuario]`** (alias: `s.reach`, `s.meta`)
  Calcula cuánto PP y qué jugadas necesitas para alcanzar un rango global o nacional objetivo (Bancho u osu!droid), con barra de progreso y **Pirámide de Esfuerzo** (1, 2 o 5 jugadas).
  * *Flags:* `-pais <ISO>`, `-std`, `-taiko`, `-fruits`, `-mania`, `-droid`, `-bancho`.
  * *Ejemplos:* `s.rank 10k`, `s.rank #50 VE Milin`, `s.rank 100 -droid`
* **`s.daily`**
  Muestra el Daily Challenge activo, mapa, estrellas, tiempo restante y top 3 de jugadas.
* **`s.bg`**
  Envía el fondo (background) en alta resolución del último mapa del canal o del ID especificado.

---

#### 🛠️ Mapeo, Comunidad y Tracking
* **`s.mapper` o `s.mappers [usuario]`**
  Estadísticas detalladas de creador/mapper (seguidores, Kudosu, mapas rankeados, amados, graveyard, guest diffs y nominaciones), top de mappers y Beatmap Nominators.
  * *Flags:*
    * `-card`: Genera la tarjeta estética de perfil para mappers con Canvas.
    * `-top`: Clasificación de mappers (filtros: `-pais [código]`, `-server`, `-mode <modo>`, `-kudosus`, `-ranked`, `-gd`, `-followers`, etc.).
    * `-bn`: Lista de Beatmap Nominators (BN) de Mappers' Guild.
    * **Mapping Tracker:**
      * `s.mapper -track -canal #canal`: Configura el canal de notificaciones automáticas de mapas.
      * `s.mapper -track -canal`: Deshabilita el tracking en el servidor.
      * `s.mapper -track -usuario <ID/mención>`: Añade un mapper al tracking.
      * `s.mapper -track -usuario -server`: Añade masivamente a todos los mappers vinculados del servidor.
      * `s.mapper -track -test`: Envía una notificación de prueba en el canal configurado.
* **`s.queue [usuario]`**
  Sistema de Modding Queue para mappers.
  * *Subcomandos:*
    * `s.queue`: Consulta tu queue o la de otro usuario.
    * `s.queue -set <mensaje>`: Define el mensaje de tu queue.
    * `s.queue -link <url>`: Agrega un enlace de formulario/detalles.
    * `s.queue -linkname <nombre>`: Texto descriptivo del enlace.
    * `s.queue -abrir` / `-cerrar`: Cambia el estado de la queue.
    * `s.queue -modo <STD/MANIA/etc.>`: Modos aceptados.
    * `s.queue -server`: Muestra los mappers con queue abierta en el servidor actual.
    * `s.queue -borrar`: Elimina tu queue.
* **`s.torneos`**
  Búsqueda, recomendaciones por perfil y feed automático de torneos de osu!.
  * *Flags:*
    * `s.torneos [-modo <std|mania|taiko|catch>] [-rango <rango>] [-tag <tag>] [-pasados] [-estado <estado>]`: Búsqueda interactiva con filtros.
    * `s.torneos -rec` *(o `-recomendar`)*: Te recomienda un torneo activo según tu rango y modo de juego.
    * `s.torneos -track <#canal>` *(o `-canal`)*: Configura el canal para recibir el feed automático de nuevos torneos (Admin).
    * `s.torneos -track -borrar` *(o `-canal -borrar`)*: Desactiva el feed de torneos en el servidor (Admin).
* **`s.matchcost`** *(Alias: `s.mc`, `/matchcost`)*
  Calcula el rendimiento (*match cost*) de cada jugador en una sala multijugador de **osu! Bancho**, **osu! Lazer** (`osu.ppy.sh/multiplayer/rooms/...`) u **osu!droid** (`osudroid.kansenindex.dev`) utilizando la fórmula oficial de Bathbot (rendimiento relativo, participación, variedad de mods y bono de tiebreaker). Soporta TeamVS, 1v1 y HeadToHead paginado.
  * *Flags:* `[warmups]` o `-w <n>` (ignora mapas iniciales), `-skip <n>` (ignora mapas finales), `-ez <mult>` (multiplicador para scores con EZ), `-lazer` (fuerza búsqueda en osu! Lazer por ID), `-droid` (fuerza búsqueda en osu!droid por ID), `-full` / `-compact` (alterna entre vista compacta con medallas y desglose completo).
* **`s.track`**
  Sistema de tracking de Top Plays en vivo para servidores de Discord con filtros jerárquicos de límite.
  * *Subcomandos (Requiere Administrador):*
    * `s.track canal #canal`: Configura el canal para anuncios automáticos de jugadas.
    * `s.track canal quitar`: Desactiva el canal de tracking.
    * `s.track limite <1-100>`: Configura el límite de Top Plays por defecto para todo el servidor (ej: `s.track limite 50`).
    * `s.track add <usuario_osu> [1-100]`: Añade un jugador al tracking (opcionalmente con límite propio independiente del servidor, ej: `s.track add Jeiden 100`).
    * `s.track remove <usuario_osu>`: Elimina un jugador del tracking.
    * `s.track list`: Lista todos los jugadores monitoreados en el servidor indicando su límite configurado (`servidor` o `propio`).
* **`s.populate` o `s.pop`**
  Sistema distribuido para colaborar poblando la base de datos de #1s nacionales de Sengo.
  * *Opciones:*
    * `s.populate <PAÍS>`: Inicia una sesión de trabajador con instrucciones para PowerShell (Windows).
    * `s.populate <PAÍS> -movil` (o `-mobile`, `-web`): Genera una sesión web interactiva (móvil/PC).
    * `s.populate <PAÍS> -bash`: Genera instrucciones para Bash (Linux/Mac/Termux).
    * `s.populate -lista`: Muestra el estado de avance y puestos libres por país.
    * `s.populate -top`: Tabla de clasificación de colaboradores.
* **`s.skin [@usuario]`**
  Vincula y comparte tu skin personalizada de osu!.
  * *Subcomandos:*
    * `s.skin -set <enlace> [-nombre <nombre>] [-osu|-ctb|-taiko|-mania]`: Vincula tu skin.
    * `s.skin -nombre <nombre>`: Cambia el nombre de tu skin.
    * `s.skin -delete [-osu|-ctb|-taiko|-mania]`: Elimina tu skin vinculada.
* **`s.link`**
  Vincula tu cuenta de osu! con tu usuario de Discord.
  * *Opciones:*
    * `s.link`: Envía el enlace oficial de autorización segura por OAuth 2.0 por mensaje privado.
    * `s.link -chat [usuario]`: Vinculación tradicional pública por chat.
    * `s.link unlink`: Desvincula tu cuenta de Discord de Sengo.
* **`s.pais` / `s.digitos` / `s.identidad`**
  Asignación automática de roles según tu cuenta de osu! vinculada (exclusivo para servidores compatibles como **Osu! Latinoamérica**):
  * `s.pais`: Asigna el rol de país.
  * `s.digitos`: Asigna el rol de dígitos según tu ranking global.
  * `s.identidad`: Asigna simultáneamente ambos roles (país y dígitos).

---

### 🛠️ Utilidades y Sistema

* **`s.language [es|en]` o `s.idioma`**
  Configura tu idioma personal o el del servidor (`es` para Español, `en` para Inglés).
  * `s.language [es|en]`: Cambia tu **idioma personal** (disponible para cualquier usuario, también en DMs).
  * `s.language server [es|en]`: Cambia el idioma del **servidor** (Requiere Administrador).
  * `s.language reset`: Restablece tu preferencia personal para seguir el idioma del servidor.
  * `s.language list`: Muestra los idiomas disponibles y tu estado actual.
  * También disponible mediante el comando slash `/language`.
* **`s.bug <texto>`**
  Envía un reporte de bug directamente a los desarrolladores. Soporta adjuntos de imágenes y responder a mensajes con errores.
* **`s.sugerencia <texto>`**
  Envía una propuesta de mejora o nueva función directamente a los desarrolladores.
* **`s.cambio <monto> <origen> [a] <destino> [-buy|-sell]`** (o `/cambio`, alias: `s.convertir`, `s.conv`, `s.divisa`, `s.fx`, `s.tasa`)
  Convierte montos de forma rápida y concisa entre BCV oficial, Binance P2P (USDT), bolívares (VES), divisas internacionales (MXN, COP, CLP, ARS, PEN, BRL, EUR, USD, etc.) y criptomonedas (BTC, ETH, SOL, etc.). Soporta también lenguaje natural vía TypeSafe Jev (ej: `cuánto es 100$ a bcv`, `100 usdt a bcv`, `500 mxn a usd`, `5000 bs a usdt`).
* **`s.bcv [moneda|monto]`** (o `/bcv`, alias: `s.dolar`, `s.euro`)
  Muestra la tasa oficial de cambio del Banco Central de Venezuela (USD, EUR, CNY, TRY, RUB) con caché rápido, o convierte un monto directamente (ej: `s.bcv 100`, `s.bcv 100 euro`, `s.bcv 5000 bs`).
* **`s.binance [monto|flags]`** (o `/binance`, alias: `s.p2p`, `s.usdt`)
  Muestra el promedio de la tasa P2P en Binance con filtros (`-buy`, `-sell`, `-cripto`, `-fiat`, `-amount`, `-methods`, `-verified`, `-unverified`, `-d`) o convierte montos directamente (ej: `s.binance 100`, `s.usdt 100 a bcv`).
* **`s.brecha`** (o `/brecha`)
  Calcula la brecha cambiaria en bolívares entre la tasa oficial del BCV y el mercado P2P de Binance.
* **`s.emojis`**
  Herramienta para listar, inspeccionar y exportar emojis del servidor (Owner / Admins).
* **`s.ping`**
  Muestra la latencia actual del bot con Discord.
* **`s.roll [rango]`**
  Genera un número entero aleatorio (ej: `s.roll 1-100`).
* **`s.tag [nombre]`**
  Guarda y reproduce textos o enlaces rápidos en el servidor.
* **`s.say [texto]`**
  Hace que Sengo repita el mensaje indicado.

---

### 🛡️ Moderación y Administración

* **`s.giveaway` o `s.sorteo`**
  Sistema interactivo para crear y gestionar sorteos en el servidor con verificación **Demostrablemente Justa** (*Provably Fair* con Hash SHA-256).
  * *Subcomandos:*
    * `crear <#canal> <ganadores> <tiempo> <premio>`: Inicia el creador interactivo.
    * `terminar <mensaje_id|enlace>`: Finaliza un sorteo activo y elige ganadores.
    * `reroll <mensaje_id|enlace>`: Vuelve a seleccionar ganadores de un sorteo concluido.
* **`s.cumple`**
  Gestión interactiva del calendario de cumpleaños del servidor y felicitaciones automáticas diarias.
  * *Uso:* `s.cumple [DD/MM]`, `s.cumple lista`, `s.cumple proximo`, `s.cumple canal #canal` (Admin).
* **`s.rol`**
  Gestión administrativa de roles y colores.
  * *Uso:* `s.rol color <rol_id> <hex>`, `s.rol otorgar <rol_id> <user_id>`, `s.rol otorgarTodos <rol_id>`.
* **`s.star`**
  Configura y procesa manualmente la función de *Starboard* (mensaje más votado del día anterior) con asignación de experiencia de Tatsu.
* **`s.github`**
  Permite a los administradores registrar canales para recibir notificaciones por webhook de nuevos commits en repositorios de GitHub.
  * *Uso:* `s.github colocar [#canal]`, `s.github borrar [#canal]`.
* **`s.blacklist`**
  Gestión de lista negra para restringir el acceso a comandos de Sengo a usuarios específicos (Solo Administradores).

---

### ℹ️ Información

* **`s.help` o `s.h [comando]`**: Menú de ayuda interactivo con paginación y búsqueda por comando.
* **`s.acerca` o `s.about`**: Resumen interactivo de Sengo y sus funciones principales.
* **`s.donadores`**: Lista de usuarios que apoyan económicamente el desarrollo del bot.
