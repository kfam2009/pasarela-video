'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const config = require('./lib/config');
const { db } = require('./lib/db');
const cf = require('./lib/cloudflare');
const archivo = require('./lib/archivo');
const { estadoEvento, olvidar, TEXTOS } = require('./lib/estado');
const { pagina, reproductor, mensaje, ingresoCodigo } = require('./lib/vistas');
const { firmar, verificar, cifrar, descifrar, sha256, esc, ahora, fechaLinda, plata } = require('./lib/util');
const guia = require('./lib/guia');
const tv = require('./lib/tv');

/* ------------------------------------------------------------------ utilidades HTTP */

function enviar(res, codigo, cuerpo, tipo = 'text/html; charset=utf-8', extra = {}) {
  res.writeHead(codigo, { 'Content-Type': tipo, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...extra });
  res.end(cuerpo);
}
const json = (res, codigo, obj, extra = {}) => enviar(res, codigo, JSON.stringify(obj), 'application/json; charset=utf-8', extra);
const redirigir = (res, a, extra = {}) => { res.writeHead(303, { Location: a, 'Cache-Control': 'no-store', ...extra }); res.end(); };

function leerCuerpo(req, limite = 64 * 1024) {
  return new Promise((ok, mal) => {
    let tam = 0;
    const partes = [];
    req.on('data', (c) => {
      tam += c.length;
      if (tam > limite) { mal(new Error('Cuerpo demasiado grande')); req.destroy(); return; }
      partes.push(c);
    });
    req.on('end', () => {
      const txt = Buffer.concat(partes).toString('utf8');
      const tipo = String(req.headers['content-type'] || '');
      if (!txt) return ok({});
      if (tipo.includes('application/json')) {
        try { return ok(JSON.parse(txt) || {}); } catch { return ok({}); }
      }
      return ok(Object.fromEntries(new URLSearchParams(txt)));
    });
    req.on('error', mal);
  });
}

function cookies(req) {
  const out = {};
  String(req.headers.cookie || '').split(';').forEach((p) => {
    const i = p.indexOf('=');
    if (i > 0) out[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim());
  });
  return out;
}

function baseUrl(req) {
  if (config.baseUrl) return config.baseUrl;
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0] || (req.socket.encrypted ? 'https' : 'http');
  return `${proto}://${req.headers.host}`;
}
const esHttps = (req) => baseUrl(req).startsWith('https://');

/* ------------------------------------------------------------------ panel: sesión */

const intentos = new Map();
function puedeIntentar(ip) {
  const ahoraMs = Date.now();
  const r = (intentos.get(ip) || []).filter((t) => ahoraMs - t < 10 * 60 * 1000);
  intentos.set(ip, r);
  return r.length < 10;
}

function esAdmin(req) {
  const t = verificar(cookies(req).pv);
  return Boolean(t && !t.vencido && t.u === 'admin');
}

function iguales(a, b) {
  const x = crypto.createHash('sha256').update(String(a)).digest();
  const y = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(x, y);
}

/* ------------------------------------------------------------------ datos */

const q = {
  clientes: () => db.prepare('SELECT c.*, (SELECT COUNT(*) FROM eventos e WHERE e.cliente_id = c.id) AS n_eventos FROM clientes c ORDER BY c.nombre').all(),
  cliente: (id) => db.prepare('SELECT * FROM clientes WHERE id = ?').get(id),
  clientePorClave: (k) => db.prepare('SELECT * FROM clientes WHERE api_hash = ? AND activo = 1').get(sha256(k)),
  eventos: () => db.prepare(`SELECT e.*, c.nombre AS cliente,
      (SELECT COUNT(*) FROM accesos a WHERE a.evento_id = e.id AND a.revocado = 0) AS n_accesos
      FROM eventos e JOIN clientes c ON c.id = e.cliente_id ORDER BY COALESCE(e.fecha, e.creado) DESC`).all(),
  evento: (id) => db.prepare('SELECT e.*, c.nombre AS cliente, c.precio_entrada AS precio_cliente FROM eventos e JOIN clientes c ON c.id = e.cliente_id WHERE e.id = ?').get(id),
  acceso: (id) => db.prepare('SELECT * FROM accesos WHERE id = ?').get(id),
};

function precioDe(ev) {
  return ev.precio_cliente != null && ev.precio_cliente !== '' ? Number(ev.precio_cliente) : config.precioEntrada;
}

function resumen(eventoId) {
  const hace = Date.now() - 60 * 1000;
  return db.prepare(`SELECT
      COUNT(*) FILTER (WHERE revocado = 0) AS emitidas,
      COUNT(*) FILTER (WHERE revocado = 0 AND primera_vista IS NOT NULL) AS vistas,
      COUNT(*) FILTER (WHERE revocado = 1) AS anuladas,
      COUNT(*) FILTER (WHERE revocado = 0 AND sesion_latido > ?) AS ahora
    FROM accesos WHERE evento_id = ? AND comprador <> 'prueba-panel'`).get(hace, eventoId);
}

/** Crea (o reutiliza) el acceso de un comprador y devuelve el link firmado. */
function linkDeAcceso(req, ev, comprador, horas) {
  db.prepare('INSERT INTO accesos (evento_id, comprador, creado) VALUES (?, ?, ?) ON CONFLICT(evento_id, comprador) DO NOTHING').run(ev.id, comprador, ahora());
  const a = db.prepare('SELECT * FROM accesos WHERE evento_id = ? AND comprador = ?').get(ev.id, comprador);
  const vence = Math.floor(Date.now() / 1000) + Math.round(horas * 3600);
  return { acceso: a, url: `${baseUrl(req)}/ver/${firmar({ a: a.id, e: vence })}`, vence: new Date(vence * 1000).toISOString() };
}

async function fuentes(ev, est) {
  if (est.estado === 'vivo') return [{ id: ev.cf_uid, url: await cf.urlHls(ev.cf_uid, 6) }];
  if (est.estado === 'repeticion') return Promise.all(est.partes.map(async (p) => ({ id: p.uid, url: await cf.urlHls(p.uid, 6) })));
  return [];
}

/* ------------------------------------------------------------------ panel: vistas */

function pill(estado) {
  return `<span class="pill ${esc(estado)}">${esc(TEXTOS[estado] || estado)}</span>`;
}

// Estado que informa el relé (relay/relay.js) de cada evento con señal externa
const releEstado = { visto: 0, eventos: new Map() };

/* ---- Grabación programada: el relé se reanuda y se pausa solo en los horarios del evento (hora de Argentina) */
function minutosAR(d = new Date()) {
  const p = d.toLocaleString('en-GB', { timeZone: 'America/Argentina/Buenos_Aires', hour: '2-digit', minute: '2-digit', hour12: false }).split(':');
  return (Number(p[0]) % 24) * 60 + Number(p[1]);
}
function leerHoras(txt) {
  return String(txt || '').split(/[,;\s]+/).map((h) => /^(\d{1,2})(?::(\d{2}))?$/.exec(h.trim())).filter(Boolean)
    .map((m) => (Number(m[1]) % 24) * 60 + Number(m[2] || 0));
}
const hhmm = (m) => `${String(Math.floor(((m % 1440) + 1440) % 1440 / 60)).padStart(2, '0')}:${String(((m % 60) + 60) % 60).padStart(2, '0')}`;
/** Dentro de un horario: {dentro, inicio, fin}; si no, el próximo inicio. */
function ventana(ev, ahora = minutosAR()) {
  const horas = leerHoras(ev.prog_horas), dur = Number(ev.prog_dur) || 0;
  if (!horas.length || !dur) return null;
  for (const h of horas) if ((ahora - h + 1440) % 1440 < dur) return { dentro: true, inicio: h, fin: h + dur };
  const prox = horas.map((h) => ({ h, falta: (h - ahora + 1440) % 1440 })).sort((a, b) => a.falta - b.falta)[0];
  return { dentro: false, proximo: prox.h };
}
const deseado = new Map(); // evento -> último estado aplicado por la programación (true = grabando)
function aplicarProgramacion() {
  const evs = db.prepare("SELECT * FROM eventos WHERE activo = 1 AND prog_on = 1 AND fuente IS NOT NULL AND fuente <> ''").all();
  for (const ev of evs) {
    const w = ventana(ev);
    if (!w) continue;
    if (deseado.get(ev.id) === w.dentro) continue; // solo actúa cuando entra o sale de un horario
    deseado.set(ev.id, w.dentro);
    const pausado = !!ev.fuente_pausa;
    if (w.dentro && pausado) {
      db.prepare('UPDATE eventos SET fuente_pausa = 0, fuente_pausa_desde = NULL WHERE id = ?').run(ev.id);
      console.log('[programa] reanuda', ev.id, ev.titulo);
    } else if (!w.dentro && !pausado) {
      db.prepare('UPDATE eventos SET fuente_pausa = 1, fuente_pausa_desde = ? WHERE id = ?').run(Date.now(), ev.id);
      console.log('[programa] pausa', ev.id, ev.titulo);
    }
    releEstado.eventos.delete(ev.id);
  }
}
setInterval(aplicarProgramacion, 20000).unref();
setTimeout(aplicarProgramacion, 5000).unref();

const ESPERA_CORTE = 90; // segundos: Cloudflare cierra la grabación al minuto sin señal
function programaHtml(ev) {
  const w = ev.prog_on ? ventana(ev) : null;
  const dur = Number(ev.prog_dur) || 165;
  const info = !ev.prog_on ? '<small class="muted">Desactivada: el relé se maneja a mano con Pausar / Reanudar.</small>'
    : !w ? '<small class="error">Revisá los horarios y la duración.</small>'
    : w.dentro ? `<span class="pill vivo">Grabando juego de las ${hhmm(w.inicio)}</span> <small>corta solo a las <b>${hhmm(w.fin)}</b></small>`
    : `<span class="pill">Esperando</span> <small>el próximo juego arranca solo a las <b>${hhmm(w.proximo)}</b></small>`;
  return `<div style="margin-top:16px;padding-top:14px;border-top:1px solid rgba(255,255,255,.12)">
      <b>Grabación programada (todos los días, hora de Argentina)</b>
      <form method="post" action="/panel/eventos/${ev.id}/programa" style="margin-top:8px">
        <label>Horarios de inicio</label><input name="horas" value="${esc(ev.prog_horas || '12:00, 15:00, 18:00, 21:00, 00:00')}" placeholder="12:00, 15:00, 18:00">
        <label>Duración de cada juego (horas:minutos)</label><input name="dur" value="${hhmm(dur)}" style="max-width:140px">
        <label class="check" style="margin-top:10px"><input type="checkbox" name="on" value="1" ${ev.prog_on ? 'checked' : ''}> Activada: el relé se reanuda y se pausa solo</label>
        <div style="margin-top:8px"><button class="btn chico">Guardar programación</button></div>
      </form>
      <p style="margin:8px 0 0">${info}</p>
      <small class="muted">Cada juego queda en su propio archivo. Dejá al menos 2 minutos libres entre el corte de un juego y el inicio del siguiente.${ev.prog_on && config.r2Listo() ? '<br><b>Pase automático a R2:</b> unos minutos después de cada corte, el juego se copia a R2 y se borra de Stream, así el espacio de Cloudflare no se llena.' : ''}</small>
    </div>`;
}

function seccionRele(ev, est) {
  if (!config.relayClave) return '';
  const vivo = Date.now() - releEstado.visto < 60000;
  const e = releEstado.eventos.get(ev.id);
  let estado = '';
  const faltan = ev.fuente_pausa && ev.fuente_pausa_desde ? Math.max(0, ESPERA_CORTE - Math.floor((Date.now() - Number(ev.fuente_pausa_desde)) / 1000)) : 0;
  if (ev.fuente && ev.fuente_pausa) {
    const sigueVivo = est && est.estado === 'vivo';
    estado = sigueVivo && faltan === 0
      ? '<span class="pill" style="background:#c62828;color:#fff">⚠ Sigue llegando señal por otro lado</span> <small><b>El relé está en pausa, pero el evento sigue en vivo</b>: alguien más está mandando a este evento (¿un destino en Castr o vMix con esta URL y clave?). Mientras siga, la grabación no se corta.</small>'
      : faltan > 0
        ? `<span class="pill">En pausa</span> <small>Esperá <b id="faltan">${faltan}</b> s antes de reanudar: así Cloudflare cierra la grabación y el próximo partido queda en un archivo aparte.</small>`
        : '<span class="pill ok">En pausa · grabación cerrada</span> <small>Ya podés reanudar: el próximo partido queda en un archivo aparte.</small>';
  } else if (ev.fuente) {
    if (!vivo) estado = '<span class="pill">El servidor relé no responde</span>';
    else if (!e) estado = '<span class="pill">Esperando al relé…</span>';
    else if (e.estado === 'transmitiendo') {
      const st = e.stats || {};
      const kb = parseFloat(st.bitrate);
      const num = [st.fps ? `${Math.round(parseFloat(st.fps))} cuadros/s` : '', kb ? `${(kb / 1000).toFixed(1)} Mbps` : '', st.velocidad ? `velocidad ${esc(st.velocidad)}` : ''].filter(Boolean).join(' · ');
      estado = `<span class="pill vivo">Recibiendo y enviando</span> <small>desde ${fechaLinda(e.desde)}${num ? ' · ' + num : ''}${e.quieto > 6 ? ` · <b>sin imagen nueva hace ${e.quieto} s</b>` : ''}</small>`;
    }
    else estado = `<span class="pill">${e.estado === 'conectando' ? 'Conectando…' : 'Sin señal de origen, reintentando'}</span> ${e.msg ? `<small>${esc(e.msg)}</small>` : ''}`;
  }
  return `<h2>Tomar la señal de otro servidor</h2>
    <div class="card">
      <p class="muted" style="margin-top:0">Pegá un link SRT (por ejemplo de Castr). El servidor relé en la nube toma esa señal y la manda a este evento, sin pasar por ninguna PC. Si la señal se corta, reintenta solo.</p>
      <form method="post" action="/panel/eventos/${ev.id}/fuente">
        <input name="fuente" value="${esc(ev.fuente || '')}" placeholder="srt://servidor:puerto?streamid=..." style="width:100%">
        <div class="fila" style="margin-top:8px"><button class="btn chico">Guardar</button>
        ${ev.fuente ? '<button class="btn sec chico" name="quitar" value="1">Quitar el link</button>' : ''}</div>
      </form>
      ${ev.fuente ? `<form method="post" action="/panel/eventos/${ev.id}/pausa" style="margin-top:12px">
        <button id="bpausa" class="btn ${ev.fuente_pausa ? '' : 'peligro'}" style="font-size:1.05rem;padding:12px 22px" ${faltan > 0 ? 'disabled' : ''}>${ev.fuente_pausa ? (faltan > 0 ? `▶ Reanudar (en ${faltan} s)` : '▶ Reanudar (empieza partido)') : '■ Pausar (termina partido)'}</button>
      </form>${faltan > 0 ? `<script>(function(){var n=${faltan},b=document.getElementById('bpausa'),f=document.getElementById('faltan');var t=setInterval(function(){n--;if(f)f.textContent=n;if(n<=0){clearInterval(t);location.reload()}else b.textContent='▶ Reanudar (en '+n+' s)'},1000)})()</script>` : ''}` : ''}
      ${estado ? `<p style="margin-bottom:0">${estado}</p>` : ''}
      ${ev.fuente ? programaHtml(ev) : ''}
      ${releEstado.version ? `<small class="muted">Relé versión ${esc(releEstado.version)}</small>` : ''}
    </div>`;
}

function srtCompleta(ev) {
  const pass = descifrar(ev.srt_pass);
  if (!ev.srt_url) return '';
  const sep = ev.srt_url.includes('?') ? '&' : '?';
  return `${ev.srt_url}${sep}passphrase=${encodeURIComponent(pass || '')}&streamid=${encodeURIComponent(ev.srt_id || '')}`;
}

async function vistaEventos(res, aviso = '') {
  const eventos = q.eventos();
  const estados = await Promise.all(eventos.map((e) => (e.activo ? estadoEvento(e) : Promise.resolve({ estado: 'cerrado' }))));
  const clientes = q.clientes();
  const filas = eventos.map((e, i) => `<tr>
      <td><a href="/panel/eventos/${e.id}"><b>${esc(e.titulo)}</b></a><br><small>${esc(e.cliente)}</small></td>
      <td>${fechaLinda(e.fecha) || '<span class="muted">—</span>'}</td>
      <td>${pill(estados[i].estado)}</td>
      <td>${e.n_accesos}</td>
      <td><a class="btn sec chico" href="/panel/eventos/${e.id}">Abrir</a></td></tr>`).join('');
  const sinCf = config.cloudflareListo() ? '' : '<div class="aviso"><b>Falta conectar Cloudflare:</b> cargá CF_ACCOUNT_ID y CF_API_TOKEN en las variables del servicio.</div>';
  const cuerpo = `
    <div class="fila" style="justify-content:space-between"><div><h1>Eventos</h1><p class="sub">Cada evento tiene su propia señal para vMix u OBS.</p></div>
    ${clientes.length ? '<a class="btn" href="/panel/eventos/nuevo">+ Nuevo evento</a>' : '<a class="btn" href="/panel/clientes">Primero cargá un cliente</a>'}</div>
    ${aviso}${sinCf}
    <div class="card tabla">${eventos.length ? `<table><thead><tr><th>Evento</th><th>Fecha</th><th>Estado</th><th>Entradas</th><th></th></tr></thead><tbody>${filas}</tbody></table>`
      : '<p class="muted" style="margin:0">Todavía no hay eventos.</p>'}</div>`;
  enviar(res, 200, pagina({ titulo: 'Eventos', cuerpo, nav: 'panel', activo: 'eventos' }));
}

function vistaNuevoEvento(res, err = '', datos = {}) {
  const clientes = q.clientes().filter((c) => c.activo);
  const opciones = clientes.map((c) => `<option value="${c.id}" ${String(datos.cliente_id) === String(c.id) ? 'selected' : ''}>${esc(c.nombre)}</option>`).join('');
  const cuerpo = `<h1>Nuevo evento</h1><p class="sub">Se crea la señal en Cloudflare y te damos los datos para vMix u OBS.</p>
    ${err ? `<div class="error">${esc(err)}</div>` : ''}
    <form method="post" action="/panel/eventos/nuevo" class="card" style="max-width:620px">
      <label>Cliente</label><select name="cliente_id" required>${opciones}</select>
      <label>Título del evento</label><input name="titulo" required maxlength="140" value="${esc(datos.titulo || '')}" placeholder="Ej: Final del torneo">
      <label>Fecha y hora de inicio</label><input type="datetime-local" name="fecha" value="${esc(datos.fecha || '')}">
      <label class="check" style="margin-top:16px"><input type="checkbox" name="grabar" value="1" ${datos.titulo && !datos.grabar ? '' : 'checked'}> Grabar para repetición</label>
      <label>Repetición disponible durante (horas después de terminar, 0 = sin límite)</label>
      <input type="number" name="repeticion_horas" min="0" max="2160" value="${esc(datos.repeticion_horas || '48')}">
      <div style="margin-top:18px"><button class="btn">Crear evento</button> <a class="btn sec" href="/panel">Cancelar</a></div>
    </form>`;
  enviar(res, err ? 422 : 200, pagina({ titulo: 'Nuevo evento', cuerpo, nav: 'panel', activo: 'eventos' }));
}

async function vistaEvento(req, res, ev, aviso = '') {
  const est = ev.activo ? await estadoEvento(ev) : { estado: 'cerrado' };
  const r = resumen(ev.id);
  const codigos = db.prepare("SELECT COUNT(*) AS total, COUNT(primera_vista) AS usados FROM accesos WHERE evento_id = ? AND comprador LIKE 'COD-%' AND revocado = 0").get(ev.id);
  const precio = precioDe(ev);
  const accesos = db.prepare('SELECT * FROM accesos WHERE evento_id = ? ORDER BY id DESC LIMIT 200').all(ev.id);
  const key = descifrar(ev.rtmps_key);
  const srt = srtCompleta(ev);
  const hace = Date.now() - 60000;
  const filas = accesos.map((a) => `<tr><td><code>${esc(a.comprador)}</code>${a.comprador === 'prueba-panel' ? ' <small>(tu prueba, no se factura)</small>' : ''}</td><td>${fechaLinda(a.creado)}</td>
      <td>${a.primera_vista ? fechaLinda(a.primera_vista) : '<span class="muted">No entró</span>'}</td><td>${a.aperturas}</td>
      <td>${a.revocado ? '<span class="pill">Anulada</span>' : a.sesion_latido > hace ? '<span class="pill vivo">Mirando</span>' : '<span class="pill ok">Válida</span>'}</td></tr>`).join('');
  const cuerpo = `
    <p><a href="/panel">← Eventos</a></p>
    <div class="fila" style="justify-content:space-between"><div><h1>${esc(ev.titulo)}</h1>
    <p class="sub">${esc(ev.cliente)}${ev.fecha ? ' · ' + fechaLinda(ev.fecha) : ''} · ${pill(est.estado)}</p>
    <details><summary class="btn sec chico">Cambiar nombre</summary>
      <form method="post" action="/panel/eventos/${ev.id}/titulo" class="fila" style="margin-top:8px">
        <input name="titulo" required maxlength="140" value="${esc(ev.titulo)}" style="min-width:260px">
        <button class="btn chico">Guardar</button>
      </form></details></div>
    <div class="fila">
      <a class="btn" href="/panel/eventos/${ev.id}/prueba" target="_blank" rel="noopener">Ver reproductor de prueba</a>
    </div></div>
    ${aviso}<div style="height:6px"></div>
    ${est.estado === 'error' ? `<div class="error">No pudimos leer el estado en Cloudflare: ${esc(est.error || '')}</div>` : ''}
    <div class="grid">
      <div class="kpi"><b>${r.emitidas}</b><span>Entradas / códigos emitidos</span></div>
      <div class="kpi"><b>${r.vistas}</b><span>Entraron a ver</span></div>
      <div class="kpi"><b>${r.ahora}</b><span>Mirando ahora</span></div>
      <div class="kpi"><b>${plata(r.vistas * precio)}</b><span>A facturar (${plata(precio)} por entrada usada)</span></div>
    </div>

    <h2>Link y códigos para la ticketera</h2>
    <div class="card">
      <p class="muted" style="margin-top:0">Pasale al cliente este link y la lista de códigos. Cada comprador recibe <b>el link y un código</b>: entra, escribe el código y mira. Un código = una pantalla a la vez.</p>
      <div class="dato"><code id="d0">${esc(baseUrl(req))}/e/${ev.id}</code><button class="btn sec chico" data-copiar="d0">Copiar link</button></div>
      <div class="fila" style="margin-top:12px">
        <form method="post" action="/panel/eventos/${ev.id}/codigos" class="fila">
          <input type="number" name="cantidad" min="1" max="2000" value="100" style="width:110px">
          <button class="btn">Generar códigos</button>
        </form>
        ${codigos.total ? `<a class="btn sec" href="/panel/eventos/${ev.id}/codigos.csv">Descargar lista (${codigos.total})</a>` : ''}
        <small>${codigos.total ? `${codigos.total} códigos · ${codigos.usados} usados` : 'Todavía no hay códigos.'}</small>
      </div>
      <p class="muted" style="margin-bottom:0">La lista se abre con Excel. Trae cada código y su <b>link directo</b> (ej. <code>${esc(baseUrl(req))}/ABCD-1234</code>): el comprador lo toca y mira, sin escribir nada.</p>
    </div>

    <h2>Datos para vMix / OBS</h2>
    <div class="card">
      <p class="muted" style="margin-top:0">Estos datos son solo tuyos: no se los pases al cliente.</p>
      <b>RTMPS</b> <small>(vMix: Stream → Destination Custom RTMP Server · OBS: Servicio Personalizado)</small>
      <div class="dato" style="margin-top:8px"><code id="d1">${esc(ev.rtmps_url || '—')}</code><button class="btn sec chico" data-copiar="d1">Copiar URL</button></div>
      <div class="dato"><code id="d2">${esc(key || '—')}</code><button class="btn sec chico" data-copiar="d2">Copiar clave</button></div>
      <b style="display:block;margin-top:14px">SRT</b> <small>(más estable en conexiones inestables; vMix lo soporta directo)</small>
      <div class="dato" style="margin-top:8px"><code id="d3">${esc(srt || '—')}</code><button class="btn sec chico" data-copiar="d3">Copiar</button></div>
      <p class="muted" style="margin-bottom:0">Recomendado: 1080p o 720p, H.264, 4.000–6.000 kbps, keyframe cada 2 segundos, audio AAC 128 kbps.</p>
    </div>

    <h2>Entradas</h2>
    <div class="fila" style="margin-bottom:10px"><a class="btn sec chico" href="/panel/eventos/${ev.id}/accesos.csv">Descargar CSV</a>
      ${r.anuladas ? `<small>${r.anuladas} anulada(s), no se facturan.</small>` : ''}</div>
    <div class="card tabla">${accesos.length ? `<table><thead><tr><th>Comprador (ID de la ticketera)</th><th>Emitida</th><th>Primera vez que entró</th><th>Aperturas</th><th>Estado</th></tr></thead><tbody>${filas}</tbody></table>
      ${accesos.length === 200 ? '<p class="muted">Se muestran las últimas 200. El CSV tiene todas.</p>' : ''}`
      : '<p class="muted" style="margin:0">Todavía no se emitieron entradas para este evento.</p>'}</div>

    ${seccionRele(ev, est)}

    ${ev.grabar ? seccionR2(ev) : ''}

    <h2>Opciones</h2>
    <div class="card fila">
      <form method="post" action="/panel/eventos/${ev.id}/activo"><button class="btn sec">${ev.activo ? 'Desactivar evento' : 'Activar evento'}</button></form>
      <form method="post" action="/panel/eventos/${ev.id}/limpiar" class="fila">
        <label class="check" style="margin:0"><input type="checkbox" name="si" value="1" required> Sí, borrar</label>
        <button class="btn peligro">Borrar todas las entradas y códigos</button>
      </form>
      ${ev.grabar ? `<form method="post" action="/panel/eventos/${ev.id}/grabaciones" class="fila">
        <label class="check" style="margin:0"><input type="checkbox" name="si" value="1" required> Sí, borrar</label>
        <button class="btn peligro">Borrar grabaciones</button>
        <small>Libera el espacio en Cloudflare. La URL y la clave de vMix no cambian.</small>
      </form>` : ''}
      <form method="post" action="/panel/eventos/${ev.id}/borrar" data-confirmar="¿Borrar el evento? Se elimina la señal y la grabación en Cloudflare. No se puede deshacer."><button class="btn peligro">Borrar evento</button></form>
      <small>ID del evento para la API: <code>${ev.id}</code> · Grabación: ${ev.grabar ? `sí, repetición ${Number(ev.repeticion_horas) ? ev.repeticion_horas + ' h' : 'sin límite'}` : 'no'}</small>
    </div>`;
  enviar(res, 200, pagina({ titulo: ev.titulo, cuerpo, nav: 'panel', activo: 'eventos' }));
}

function tamanoLindo(b) {
  const n = Number(b) || 0;
  return n >= 1073741824 ? (n / 1073741824).toFixed(2) + ' GB' : Math.round(n / 1048576) + ' MB';
}

function duracionLinda(seg) {
  const s = Math.round(Number(seg) || 0);
  if (!s) return '';
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  return h ? `${h} h ${String(m).padStart(2, '0')} min` : `${m} min`;
}

function seccionR2(ev) {
  if (!config.r2Listo()) {
    return `<h2>Backup en R2</h2><div class="card"><p class="muted" style="margin:0">Para pasar las grabaciones a R2 falta configurar <code>R2_WORKER_URL</code> y <code>R2_CLAVE</code> en Render.</p></div>`;
  }
  const t = archivo.estado(ev.id);
  const corriendo = t && t.activo;
  const lista = db.prepare('SELECT * FROM archivos WHERE evento_id = ? ORDER BY id DESC LIMIT 100').all(ev.id);
  const filas = lista.map((a) => `<tr>
      <td>${fechaLinda(a.grabado || a.creado)}</td><td>${duracionLinda(a.duracion)}</td><td>${tamanoLindo(a.tamano)}</td>
      <td>${a.estado === 'ok' && archivo.venceEl(a) ? fechaLinda(archivo.venceEl(a)) : '<span class="muted">—</span>'}</td>
      <td>${a.estado === 'ok' ? '<span class="pill ok">Guardado</span>' : a.estado === 'subiendo' ? '<span class="pill">Copiando…</span>' : `<span class="pill">Error</span> <small>${esc(a.error || '')}</small>`}</td>
      <td class="fila">${a.estado === 'ok' ? `<a class="btn sec chico" href="/panel/archivos/${a.id}/bajar">Descargar</a>` : ''}
        ${a.estado !== 'subiendo' ? `<form method="post" action="/panel/archivos/${a.id}/borrar" class="fila" style="margin:0" data-confirmar="¿Borrar este archivo de R2? No se puede recuperar.">
          <button class="btn peligro chico">Borrar</button></form>` : ''}</td></tr>`).join('');
  const total = lista.filter((a) => a.estado === 'ok').reduce((n, a) => n + (Number(a.tamano) || 0), 0);
  return `<h2>Backup en R2</h2>
    <div class="card">
      <p class="muted" style="margin-top:0">Copia las grabaciones de este evento a R2 y, cuando la copia está completa, las borra de Stream para liberar espacio. La URL y la clave de vMix no cambian.</p>
      ${corriendo ? `<meta http-equiv="refresh" content="10"><div class="okmsg">${esc(t.texto)}</div>`
        : `<form method="post" action="/panel/eventos/${ev.id}/archivar"><button class="btn">Pasar grabaciones a R2 y borrarlas de Stream</button></form>`}
      ${t && !corriendo && t.texto ? `<div class="${t.error ? 'error' : 'okmsg'}" style="margin-top:10px">${esc(t.texto)}${t.error ? ' ' + esc(t.error) : ''}</div>` : ''}
      ${lista.length ? `<div class="tabla" style="margin-top:12px"><table><thead><tr><th>Grabado</th><th>Duración</th><th>Tamaño</th><th>Se borra solo</th><th>Estado</th><th></th></tr></thead><tbody>${filas}</tbody></table></div>
        <small>Total guardado: ${tamanoLindo(total)}. Los links de descarga vencen a las 6 horas.</small>` : '<p class="muted" style="margin-bottom:0">Todavía no hay grabaciones guardadas en R2.</p>'}
      <form method="post" action="/panel/r2/dias" class="fila" style="margin-top:14px">
        <label style="margin:0">Borrar solos de R2 a los</label>
        <input type="number" name="dias" min="0" max="365" value="${archivo.dias()}" style="width:80px">
        <span>días</span><input type="hidden" name="volver" value="${ev.id}">
        <button class="btn sec chico">Guardar</button>
        <small>0 = no se borran nunca. Aplica a todos los eventos. Bajá lo que quieras guardar antes de que venza.</small>
      </form>
    </div>`;
}

function vistaClientes(res, aviso = '') {
  const clientes = q.clientes();
  const meses = db.prepare(`SELECT c.nombre, substr(a.creado, 1, 7) AS mes, COUNT(*) AS n
      FROM accesos a JOIN eventos e ON e.id = a.evento_id JOIN clientes c ON c.id = e.cliente_id
      WHERE a.revocado = 0 AND a.primera_vista IS NOT NULL AND a.comprador <> 'prueba-panel' GROUP BY c.id, mes ORDER BY mes DESC, c.nombre LIMIT 60`).all();
  const filas = clientes.map((c) => `<tr>
      <td><b>${esc(c.nombre)}</b>${c.activo ? '' : ' <span class="pill">Inactivo</span>'}</td>
      <td><code>${esc(c.api_prefijo || '')}…</code></td>
      <td>${c.precio_entrada != null ? plata(c.precio_entrada) : `<span class="muted">${plata(config.precioEntrada)} (general)</span>`}</td>
      <td>${esc(c.dominios || '') || '<span class="muted">Cualquiera</span>'}</td>
      <td>${c.n_eventos}</td>
      <td><details><summary class="btn sec chico">Editar</summary>
        <form method="post" action="/panel/clientes/${c.id}" style="margin-top:10px;min-width:260px">
          <label>Nombre</label><input name="nombre" value="${esc(c.nombre)}" required>
          <label>Precio por entrada (vacío = general)</label><input name="precio_entrada" type="number" step="0.01" min="0" value="${c.precio_entrada != null ? esc(c.precio_entrada) : ''}">
          <label>Dominios donde puede ir el reproductor</label><input name="dominios" value="${esc(c.dominios || '')}" placeholder="ticketera.com www.ticketera.com">
          <label>Página de la ticketera (botón "Volver")</label><input name="sitio" value="${esc(c.sitio || '')}" placeholder="https://www.ticketera.com">
          <label>Logo (PNG, JPG o SVG, hasta 200 KB)</label>${c.logo ? `<img src="/logo/${c.id}" alt="" style="max-height:40px;display:block;margin:4px 0 8px;background:#fff1;padding:4px;border-radius:6px">` : ''}
          <input type="file" accept="image/png,image/jpeg,image/webp,image/svg+xml" data-logo><input type="hidden" name="logo" value="">
          ${c.logo ? '<label class="check"><input type="checkbox" name="quitar_logo" value="1"> Quitar logo</label>' : ''}
          <label class="check"><input type="checkbox" name="activo" value="1" ${c.activo ? 'checked' : ''}> Activo</label>
          <div class="fila" style="margin-top:10px"><button class="btn chico">Guardar</button></div>
        </form>
        <form method="post" action="/panel/clientes/${c.id}/clave" style="margin-top:8px"><button class="btn peligro chico">Nueva clave de API</button><br><small>La anterior deja de funcionar.</small></form>
      </details></td></tr>`).join('');
  const resumenMeses = meses.length ? `<h2>Entradas por mes</h2><div class="card tabla"><table><thead><tr><th>Mes</th><th>Cliente</th><th>Entradas</th></tr></thead><tbody>
      ${meses.map((m) => `<tr><td>${esc(m.mes)}</td><td>${esc(m.nombre)}</td><td>${m.n}</td></tr>`).join('')}</tbody></table></div>` : '';
  const cuerpo = `<h1>Clientes</h1><p class="sub">Cada ticketera que usa el reproductor tiene su propia clave de API.</p>
    ${aviso}
    <div class="card tabla">${clientes.length ? `<table><thead><tr><th>Cliente</th><th>Clave</th><th>Precio por entrada</th><th>Dominios</th><th>Eventos</th><th></th></tr></thead><tbody>${filas}</tbody></table>` : '<p class="muted" style="margin:0">Todavía no hay clientes.</p>'}</div>
    <h2>Nuevo cliente</h2>
    <form method="post" action="/panel/clientes" class="card" style="max-width:620px">
      <label>Nombre</label><input name="nombre" required maxlength="80" placeholder="Ej: Ticketera de Juan">
      <label>Precio por entrada (vacío = ${plata(config.precioEntrada)})</label><input name="precio_entrada" type="number" step="0.01" min="0">
      <label>Dominios donde puede ir el reproductor (opcional, separados por espacio)</label><input name="dominios" placeholder="ticketera.com www.ticketera.com">
      <div style="margin-top:16px"><button class="btn">Crear cliente y generar clave</button></div>
    </form>${resumenMeses}`;
  enviar(res, 200, pagina({ titulo: 'Clientes', cuerpo, nav: 'panel', activo: 'clientes' }));
}

function nuevaClave() {
  const k = 'pv_' + crypto.randomBytes(24).toString('hex');
  return { k, hash: sha256(k), prefijo: k.slice(0, 9) };
}

function avisoClave(nombre, k) {
  return `<div class="okmsg"><b>Clave de API de ${esc(nombre)}</b> — copiala ahora, no se vuelve a mostrar:
    <div class="dato" style="margin-top:8px"><code id="k1">${esc(k)}</code><button class="btn sec chico" data-copiar="k1">Copiar</button></div>
    Pasásela al cliente por un canal privado junto con la <a href="/integracion">guía de integración</a>.</div>`;
}

const limpiarDominios = (s) => String(s || '').toLowerCase().split(/[\s,]+/)
  .map((d) => d.replace(/^https?:\/\//, '').replace(/\/.*$/, '').trim())
  .filter((d) => /^(\*\.)?[a-z0-9.-]+(:\d+)?$/.test(d)).slice(0, 10).join(' ');

/* ------------------------------------------------------------------ API para ticketeras */

async function api(req, res, partes) {
  const cabecera = String(req.headers.authorization || '');
  const clave = cabecera.startsWith('Bearer ') ? cabecera.slice(7).trim() : String(req.headers['x-api-key'] || '').trim();
  const cliente = clave ? q.clientePorClave(clave) : null;
  if (!cliente) return json(res, 401, { error: 'Clave de API inválida.' });

  // GET /api/v1/eventos
  if (req.method === 'GET' && partes.length === 1 && partes[0] === 'eventos') {
    const evs = db.prepare('SELECT * FROM eventos WHERE cliente_id = ? ORDER BY COALESCE(fecha, creado) DESC LIMIT 100').all(cliente.id);
    const estados = await Promise.all(evs.map((e) => (e.activo ? estadoEvento(e) : { estado: 'cerrado' })));
    return json(res, 200, { eventos: evs.map((e, i) => ({ id: e.id, titulo: e.titulo, fecha: e.fecha, estado: estados[i].estado })) });
  }

  const ev = partes[0] === 'eventos' && /^\d+$/.test(partes[1] || '') ? db.prepare('SELECT * FROM eventos WHERE id = ? AND cliente_id = ?').get(Number(partes[1]), cliente.id) : null;
  if (partes[0] === 'eventos' && partes[1] && !ev) return json(res, 404, { error: 'Evento inexistente.' });

  // GET /api/v1/eventos/:id
  if (req.method === 'GET' && ev && partes.length === 2) {
    const est = ev.activo ? await estadoEvento(ev) : { estado: 'cerrado' };
    const r = resumen(ev.id);
    return json(res, 200, { id: ev.id, titulo: ev.titulo, fecha: ev.fecha, estado: est.estado, entradas: r.emitidas, mirando_ahora: r.ahora });
  }

  // POST /api/v1/eventos/:id/accesos  { "comprador": "ID-de-tu-entrada", "horas": 24 }
  if (req.method === 'POST' && ev && partes.length === 3 && partes[2] === 'accesos') {
    const body = await leerCuerpo(req);
    const comprador = String(body.comprador || '').trim();
    if (!/^[\w.@:+\-]{1,100}$/.test(comprador)) return json(res, 422, { error: 'Falta "comprador": un identificador único de la entrada (letras, números, . _ - @ : +, hasta 100).' });
    if (!ev.activo) return json(res, 409, { error: 'El evento está desactivado.' });
    const existe = db.prepare('SELECT revocado FROM accesos WHERE evento_id = ? AND comprador = ?').get(ev.id, comprador);
    if (existe && existe.revocado) return json(res, 409, { error: 'Esa entrada fue anulada.' });
    const horas = Math.min(Math.max(Number(body.horas) || 24, 1), 168);
    const l = linkDeAcceso(req, ev, comprador, horas);
    return json(res, existe ? 200 : 201, { comprador, url: l.url, url_tv: l.url.replace('/ver/', '/tele?t='), vence: l.vence, nueva: !existe });
  }

  // DELETE /api/v1/eventos/:id/accesos/:comprador  (devolución: anula la entrada)
  if (req.method === 'DELETE' && ev && partes.length === 4 && partes[2] === 'accesos') {
    const r = db.prepare('UPDATE accesos SET revocado = 1, sesion = NULL WHERE evento_id = ? AND comprador = ?').run(ev.id, decodeURIComponent(partes[3]));
    if (!r.changes) return json(res, 404, { error: 'No existe esa entrada.' });
    return json(res, 200, { anulada: true });
  }

  return json(res, 404, { error: 'Ruta inexistente. Ver /integracion.' });
}

/* ------------------------------------------------------------------ reproductor */

function cabecerasReproductor(acceso) {
  const ev = acceso && db.prepare('SELECT c.dominios FROM eventos e JOIN clientes c ON c.id = e.cliente_id WHERE e.id = ?').get(acceso.evento_id);
  const dom = ev && ev.dominios ? ev.dominios.split(' ').map((d) => `https://${d}`).join(' ') : '*';
  return {
    'Content-Security-Policy': `frame-ancestors 'self' ${dom}`,
    'Referrer-Policy': 'no-referrer',
  };
}

function leerTicket(t) {
  const d = verificar(t);
  if (!d || typeof d.a !== 'number') return { error: 'Link inválido', detalle: 'Volvé a entrar desde la página donde compraste la entrada.' };
  if (d.vencido) return { error: 'Este link venció', detalle: 'Volvé a entrar desde la página donde compraste la entrada para obtener uno nuevo.' };
  const a = q.acceso(d.a);
  if (!a) return { error: 'Link inválido', detalle: '' };
  if (a.revocado) return { error: 'Esta entrada fue anulada', detalle: '' };
  return { acceso: a };
}

async function ver(req, res, t, accion) {
  const tk = leerTicket(t);
  if (!accion) {
    if (tk.error) return enviar(res, 403, mensaje(tk.error, tk.detalle), 'text/html; charset=utf-8', cabecerasReproductor(null));
    const hlsUrl = fs.existsSync(path.join(__dirname, 'public', 'hls.min.js')) ? '/js/r.js' : config.hlsCdn;
    const info = db.prepare(`SELECT e.titulo, c.id AS cid, c.nombre, c.sitio, (c.logo IS NOT NULL AND c.logo <> '') AS tiene_logo
        FROM eventos e JOIN clientes c ON c.id = e.cliente_id WHERE e.id = ?`).get(tk.acceso.evento_id) || {};
    const marca = info.cid ? { nombre: info.nombre, sitio: info.sitio || '', logo: info.tiene_logo ? `/logo/${info.cid}` : '' } : null;
    return enviar(res, 200, reproductor({ token: t, hlsUrl, titulo: info.titulo, marca, tvDir: config.tvDominio || `${req.headers.host}/tele` }), 'text/html; charset=utf-8', cabecerasReproductor(tk.acceso));
  }
  if (req.method !== 'POST') return json(res, 405, { error: 'Método no permitido' });
  if (tk.error) return json(res, 200, tk);
  const body = await leerCuerpo(req, 4096);
  const s = String(body.s || '').slice(0, 64);
  if (!s) return json(res, 400, { error: 'Sesión inválida' });
  const a = tk.acceso;
  const ahoraMs = Date.now();
  const LIBERA = 60 * 1000; // sin latidos durante 1 minuto, la pantalla se da por cerrada
  if (accion === 'salir') {
    if (a.sesion === s) db.prepare('UPDATE accesos SET sesion_latido = 0 WHERE id = ?').run(a.id);
    return json(res, 200, { ok: true });
  }
  if (accion === 'iniciar') {
    // La primera pantalla se queda con la entrada: otra no puede entrar mientras esa siga abierta.
    // (El acceso de prueba del panel queda libre para poder abrirlo en varios lados.)
    const otraActiva = a.sesion && a.sesion !== s && Number(a.sesion_latido) > ahoraMs - LIBERA;
    if (otraActiva && a.comprador !== 'prueba-panel') return json(res, 200, { ocupado: true });
    db.prepare(`UPDATE accesos SET sesion = ?, sesion_latido = ?, aperturas = aperturas + 1,
        primera_vista = COALESCE(primera_vista, ?), ultima_vista = ? WHERE id = ?`).run(s, ahoraMs, ahora(), ahora(), a.id);
  } else if (accion === 'latido') {
    if (a.sesion && a.sesion !== s) return json(res, 200, { expulsado: true });
    db.prepare('UPDATE accesos SET sesion = ?, sesion_latido = ?, ultima_vista = ? WHERE id = ?').run(s, ahoraMs, ahora(), a.id);
  } else {
    return json(res, 404, { error: 'Ruta inexistente' });
  }
  const ev = q.evento(a.evento_id);
  if (!ev) return json(res, 200, { error: 'Evento inexistente' });
  const est = await estadoEvento(ev);
  // Si nada cambió, en el latido no hace falta firmar URLs nuevas.
  const necesitaFuentes = accion === 'iniciar' || body.estado !== est.estado;
  let lista = [];
  try {
    lista = necesitaFuentes ? await fuentes(ev, est) : [];
  } catch (e) {
    console.error('[ver]', e.message);
    return json(res, 200, { estado: 'error' });
  }
  return json(res, 200, { estado: est.estado, titulo: ev.titulo, fuentes: necesitaFuentes ? lista : undefined });
}

/* ------------------------------------------------------------------ ingreso con código */

const LETRAS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function nuevoCodigo() {
  const b = crypto.randomBytes(8);
  let s = '';
  for (let i = 0; i < 8; i++) s += LETRAS[b[i] % LETRAS.length];
  return s;
}
const normalizarCodigo = (c) => String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12);

async function ingreso(req, res, eventoId, url) {
  const info = db.prepare(`SELECT e.id, e.titulo, e.activo, c.id AS cid, c.nombre, c.sitio, (c.logo IS NOT NULL AND c.logo <> '') AS tiene_logo
      FROM eventos e JOIN clientes c ON c.id = e.cliente_id WHERE e.id = ?`).get(eventoId);
  if (!info) return enviar(res, 404, mensaje('Evento inexistente', 'Revisá el link que te pasaron.'));
  const marca = { nombre: info.nombre, sitio: info.sitio || '', logo: info.tiene_logo ? `/logo/${info.cid}` : '' };
  let codigo = url.searchParams.get('c') || '';
  if (req.method === 'POST') codigo = (await leerCuerpo(req, 4096)).codigo || '';
  let error = '';
  if (codigo) {
    const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress).split(',')[0].trim();
    const cod = normalizarCodigo(codigo);
    if (!puedeIntentar('cod:' + ip)) error = 'Demasiados intentos. Esperá unos minutos.';
    else {
      const a = cod.length === 8 && db.prepare('SELECT * FROM accesos WHERE evento_id = ? AND comprador = ?').get(info.id, 'COD-' + cod);
      if (!a) { intentos.get('cod:' + ip).push(Date.now()); error = 'Ese código no es válido para este evento.'; }
      else if (a.revocado) error = 'Ese código fue anulado.';
      else if (!info.activo) error = 'Este evento no está disponible.';
      else {
        const t = firmar({ a: a.id, e: Math.floor(Date.now() / 1000) + 12 * 3600 });
        return redirigir(res, `/ver/${t}`);
      }
    }
  }
  return enviar(res, error ? 403 : 200, ingresoCodigo({ titulo: info.titulo, marca, error, codigo }));
}

/* ------------------------------------------------------------------ rutas */

async function rutas(req, res) {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname.replace(/\/+$/, '') || '/';
  const partes = p.split('/').filter(Boolean);

  if (p === '/salud') return json(res, 200, { ok: true });
  if (p === '/robots.txt') return enviar(res, 200, 'User-agent: *\nDisallow: /\n', 'text/plain');
  if (p === '/js/r.js') {
    const f = path.join(__dirname, 'public', 'hls.min.js');
    if (!fs.existsSync(f)) return redirigir(res, config.hlsCdn);
    res.writeHead(200, { 'Content-Type': 'application/javascript', 'Cache-Control': 'public, max-age=86400' });
    return fs.createReadStream(f).pipe(res);
  }
  if (await tv.manejar(req, res, partes, { enviar, json, redirigir, leerCuerpo })) return;
  if (p === '/') {
    if (esAdmin(req)) return redirigir(res, '/panel');
    return enviar(res, 200, pagina({ titulo: 'Inicio', cuerpo: `<h1>${esc(config.marca)}</h1><p class="sub">Transmisiones privadas para plataformas de venta de entradas.</p><p><a class="btn" href="/panel/login">Ingresar</a> <a class="btn sec" href="/integracion">Guía de integración</a></p>` }));
  }
  if (p === '/integracion') return enviar(res, 200, pagina({ titulo: 'Guía de integración', cuerpo: guia(baseUrl(req)), nav: esAdmin(req) ? 'panel' : null, activo: 'doc' }));

  if (partes[0] === 'ver' && partes[1]) return ver(req, res, partes[1], partes[2]);
  if (partes[0] === 'e' && /^\d+$/.test(partes[1] || '')) return ingreso(req, res, Number(partes[1]), url);
  // Link corto: dominio/CODIGO abre el evento directo, sin escribir nada
  if (req.method === 'GET' && partes.length === 1 && /^[A-Za-z0-9]{4}-?[A-Za-z0-9]{4}$/.test(partes[0])) {
    const cod = normalizarCodigo(partes[0]);
    const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress).split(',')[0].trim();
    if (!puedeIntentar('cod:' + ip)) return enviar(res, 429, mensaje('Demasiados intentos', 'Esperá unos minutos y volvé a probar.'));
    const a = db.prepare('SELECT evento_id FROM accesos WHERE comprador = ? ORDER BY id DESC LIMIT 1').get('COD-' + cod);
    if (!a) {
      intentos.get('cod:' + ip).push(Date.now());
      return enviar(res, 404, mensaje('Código no válido', 'Revisá el link que te pasaron con tu entrada.'));
    }
    const u = new URL(`http://x/e/${a.evento_id}`);
    u.searchParams.set('c', cod);
    return ingreso(req, res, a.evento_id, u);
  }
  if (partes[0] === 'logo' && /^\d+$/.test(partes[1] || '')) {
    const c = db.prepare('SELECT logo FROM clientes WHERE id = ?').get(Number(partes[1]));
    const m = c && c.logo && /^data:(image\/(png|jpeg|webp|svg\+xml));base64,(.+)$/.exec(c.logo);
    if (!m) return enviar(res, 404, 'No encontrado', 'text/plain');
    return enviar(res, 200, Buffer.from(m[3], 'base64'), m[1], { 'Cache-Control': 'public, max-age=300', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'" });
  }
  if (partes[0] === 'relay' && config.relayClave) {
    if (!iguales(req.headers.authorization || '', 'Bearer ' + config.relayClave)) return json(res, 401, { error: 'Clave incorrecta' });
    releEstado.visto = Date.now();
    if (partes[1] === 'version' || partes[1] === 'codigo') {
      const codigo = fs.readFileSync(path.join(__dirname, 'relay', 'relay.js'));
      if (partes[1] === 'codigo') return enviar(res, 200, codigo, 'application/javascript; charset=utf-8');
      return json(res, 200, { version: crypto.createHash('sha256').update(codigo).digest('hex') });
    }
    if (partes[1] === 'config' && req.method === 'GET') {
      const evs = db.prepare("SELECT * FROM eventos WHERE activo = 1 AND fuente IS NOT NULL AND fuente <> '' AND COALESCE(fuente_pausa, 0) = 0").all();
      return json(res, 200, { relays: evs.map((ev) => {
        const key = descifrar(ev.rtmps_key);
        const rtmps = ev.rtmps_url && key ? ev.rtmps_url.replace(/\/?$/, '/') + key : '';
        return { id: ev.id, titulo: ev.titulo, fuente: ev.fuente, destino: rtmps || srtCompleta(ev) };
      }).filter((r) => r.destino) });
    }
    if (partes[1] === 'estado' && req.method === 'POST') {
      const b = await leerCuerpo(req);
      releEstado.version = String(b.version || '');
      releEstado.eventos = new Map((b.relays || []).map((r) => [Number(r.id), { estado: String(r.estado || ''), msg: String(r.msg || '').slice(0, 300), desde: r.desde || null, stats: r.stats || {}, quieto: Number(r.quieto) || 0 }]));
      return json(res, 200, { ok: true });
    }
    return json(res, 404, { error: 'Ruta desconocida' });
  }
  if (partes[0] === 'api' && partes[1] === 'v1') return api(req, res, partes.slice(2));

  if (partes[0] !== 'panel') return enviar(res, 404, pagina({ titulo: 'No encontrado', cuerpo: '<h1>No encontrado</h1>' }));

  /* ---------- panel ---------- */
  if (p === '/panel/login') {
    let err = '';
    if (req.method === 'POST') {
      const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress).split(',')[0].trim();
      const body = await leerCuerpo(req);
      if (!config.adminPassword) err = 'Falta configurar ADMIN_PASSWORD en el servidor.';
      else if (!puedeIntentar(ip)) err = 'Demasiados intentos. Esperá unos minutos.';
      else if (iguales(body.clave || '', config.adminPassword)) {
        const c = firmar({ u: 'admin', e: Math.floor(Date.now() / 1000) + 12 * 3600 });
        return redirigir(res, '/panel', { 'Set-Cookie': `pv=${c}; Path=/; HttpOnly; SameSite=Lax; Max-Age=43200${esHttps(req) ? '; Secure' : ''}` });
      } else {
        intentos.get(ip).push(Date.now());
        err = 'Clave incorrecta.';
      }
    }
    const cuerpo = `<div class="card" style="max-width:380px;margin:40px auto"><h1>Ingresar</h1><p class="sub">Panel de administración</p>
      ${err ? `<div class="error">${esc(err)}</div>` : ''}
      <form method="post"><label>Clave</label><input type="password" name="clave" autofocus required autocomplete="current-password">
      <div style="margin-top:16px"><button class="btn">Entrar</button></div></form></div>`;
    return enviar(res, err ? 401 : 200, pagina({ titulo: 'Ingresar', cuerpo }));
  }
  if (p === '/panel/salir') return redirigir(res, '/', { 'Set-Cookie': 'pv=; Path=/; Max-Age=0' });
  if (!esAdmin(req)) return redirigir(res, '/panel/login');

  if (p === '/panel') return vistaEventos(res);

  if (p === '/panel/eventos/nuevo') {
    if (req.method !== 'POST') return vistaNuevoEvento(res);
    const b = await leerCuerpo(req);
    const cli = q.cliente(Number(b.cliente_id));
    const titulo = String(b.titulo || '').trim().slice(0, 140);
    if (!cli || !titulo) return vistaNuevoEvento(res, 'Elegí el cliente y poné un título.', b);
    const grabar = b.grabar ? 1 : 0;
    const horas = Math.min(Math.max(parseInt(b.repeticion_horas, 10) || 0, 0), 2160);
    let e;
    try {
      e = await cf.crearEntrada(`${cli.nombre} · ${titulo}`, grabar, horas);
    } catch (err) {
      return vistaNuevoEvento(res, 'No se pudo crear la señal en Cloudflare: ' + err.message, b);
    }
    const fecha = b.fecha ? new Date(b.fecha + (b.fecha.length === 16 ? ':00-03:00' : '')).toISOString() : null;
    const r = db.prepare(`INSERT INTO eventos (cliente_id, titulo, fecha, cf_uid, rtmps_url, rtmps_key, srt_url, srt_id, srt_pass, grabar, repeticion_horas, creado)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(cli.id, titulo, fecha, e.cf_uid, e.rtmps_url, cifrar(e.rtmps_key), e.srt_url, e.srt_id, cifrar(e.srt_pass), grabar, horas, ahora());
    return redirigir(res, `/panel/eventos/${r.lastInsertRowid}?creado=1`);
  }

  if (partes[1] === 'eventos' && /^\d+$/.test(partes[2] || '')) {
    const ev = q.evento(Number(partes[2]));
    if (!ev) return redirigir(res, '/panel');
    const accion = partes[3];
    if (!accion) return vistaEvento(req, res, ev, url.searchParams.get('creado') ? '<div class="okmsg">Evento creado. Cargá estos datos en vMix u OBS y probá con el reproductor de prueba.</div>' : '');
    if (accion === 'codigos.csv') {
      const filas = db.prepare("SELECT comprador, primera_vista, revocado FROM accesos WHERE evento_id = ? AND comprador LIKE 'COD-%' ORDER BY id").all(ev.id);
      const base = baseUrl(req);
      const c = (v) => `"${String(v == null ? '' : v).replace(/"/g, '""')}"`;
      const csv = ['codigo;link_directo;usado;anulado'].concat(filas.map((f) => {
        const cod = f.comprador.slice(4);
        const lindo = cod.slice(0, 4) + '-' + cod.slice(4);
        return [lindo, `${base}/${lindo}`, f.primera_vista ? 'si' : 'no', f.revocado ? 'si' : 'no'].map(c).join(';');
      })).join('\r\n');
      return enviar(res, 200, '\ufeff' + csv, 'text/csv; charset=utf-8', { 'Content-Disposition': `attachment; filename="codigos-evento-${ev.id}.csv"` });
    }
    if (accion === 'accesos.csv') {
      const filas = db.prepare('SELECT comprador, creado, primera_vista, ultima_vista, aperturas, revocado FROM accesos WHERE evento_id = ? ORDER BY id').all(ev.id);
      const c = (v) => `"${String(v == null ? '' : v).replace(/"/g, '""')}"`;
      const csv = ['comprador,emitida,primera_vista,ultima_vista,aperturas,anulada']
        .concat(filas.map((f) => [f.comprador, f.creado, f.primera_vista, f.ultima_vista, f.aperturas, f.revocado ? 'si' : 'no'].map(c).join(','))).join('\n');
      return enviar(res, 200, '﻿' + csv, 'text/csv; charset=utf-8', { 'Content-Disposition': `attachment; filename="entradas-evento-${ev.id}.csv"` });
    }
    if (accion === 'prueba') {
      const l = linkDeAcceso(req, ev, 'prueba-panel', 12);
      db.prepare('UPDATE accesos SET revocado = 0 WHERE id = ?').run(l.acceso.id);
      return redirigir(res, l.url.replace(baseUrl(req), ''));
    }
    if (req.method !== 'POST') return redirigir(res, `/panel/eventos/${ev.id}`);
    if (accion === 'codigos') {
      const b = await leerCuerpo(req);
      const n = Math.min(Math.max(parseInt(b.cantidad, 10) || 0, 1), 2000);
      const ins = db.prepare('INSERT OR IGNORE INTO accesos (evento_id, comprador, creado) VALUES (?, ?, ?)');
      let hechos = 0;
      for (let i = 0; i < n * 3 && hechos < n; i++) {
        if (ins.run(ev.id, 'COD-' + nuevoCodigo(), ahora()).changes) hechos++;
      }
      return vistaEvento(req, res, q.evento(ev.id), `<div class="okmsg">Se generaron ${hechos} códigos. Descargá la lista y pasásela al cliente.</div>`);
    }
    if (accion === 'limpiar') {
      const b = await leerCuerpo(req);
      if (!b.si) return vistaEvento(req, res, ev, '<div class="error">Tildá "Sí, borrar" para confirmar.</div>');
      const r = db.prepare('DELETE FROM accesos WHERE evento_id = ?').run(ev.id);
      return vistaEvento(req, res, q.evento(ev.id), `<div class="okmsg">Se borraron ${r.changes} entradas y códigos. El evento quedó en cero.</div>`);
    }
    if (accion === 'fuente') {
      const b = await leerCuerpo(req);
      const f = b.quitar ? '' : String(b.fuente || '').trim();
      if (f && !/^srt:\/\/[^\s]+$/i.test(f)) return vistaEvento(req, res, ev, '<div class="error">El link tiene que empezar con srt:// y no llevar espacios.</div>');
      db.prepare('UPDATE eventos SET fuente = ?, fuente_pausa = 0 WHERE id = ?').run(f || null, ev.id);
      releEstado.eventos.delete(ev.id);
      return vistaEvento(req, res, q.evento(ev.id), `<div class="okmsg">${f ? 'Guardado. En menos de un minuto el relé empieza a tomar la señal.' : 'Listo, el relé deja de tomar la señal.'}</div>`);
    }
    if (accion === 'programa' && req.method === 'POST') {
      const b = await leerCuerpo(req);
      const horas = leerHoras(b.horas);
      const m = /^(\d{1,2}):(\d{2})$/.exec(String(b.dur || '').trim());
      const dur = m ? Number(m[1]) * 60 + Number(m[2]) : 0;
      if (b.on && (!horas.length || !dur)) return vistaEvento(req, res, ev, '<div class="error">Poné al menos un horario (ej. 12:00, 15:00) y la duración (ej. 2:45).</div>');
      if (dur >= 240) return vistaEvento(req, res, ev, '<div class="error">Cada juego tiene que durar menos de 4 horas: Cloudflare no deja bajar grabaciones más largas.</div>');
      const orden = [...new Set(horas)].sort((a, c) => a - c);
      for (let i = 0; i < orden.length; i++) {
        const sig = i + 1 < orden.length ? orden[i + 1] : orden[0] + 1440;
        if (orden.length > 1 && sig - orden[i] < dur + 2) return vistaEvento(req, res, ev, `<div class="error">El juego de las ${hhmm(orden[i])} se pisa con el siguiente: dejá al menos 2 minutos entre el corte y el próximo inicio.</div>`);
      }
      db.prepare('UPDATE eventos SET prog_horas = ?, prog_dur = ?, prog_on = ? WHERE id = ?').run(orden.map(hhmm).join(', '), dur || 165, b.on ? 1 : 0, ev.id);
      deseado.delete(ev.id);
      aplicarProgramacion();
      return vistaEvento(req, res, q.evento(ev.id), `<div class="okmsg">${b.on ? 'Programación guardada y activada.' : 'Programación desactivada.'}</div>`);
    }
    if (accion === 'pausa' && req.method === 'POST') {
      if (ev.fuente_pausa && ev.fuente_pausa_desde && Date.now() - Number(ev.fuente_pausa_desde) < ESPERA_CORTE * 1000) {
        return redirigir(res, `/panel/eventos/${ev.id}`); // todavía no se cerró la grabación
      }
      db.prepare('UPDATE eventos SET fuente_pausa = 1 - COALESCE(fuente_pausa, 0), fuente_pausa_desde = ? WHERE id = ?').run(ev.fuente_pausa ? null : Date.now(), ev.id);
      releEstado.eventos.delete(ev.id);
      return redirigir(res, `/panel/eventos/${ev.id}`);
    }
    if (accion === 'titulo') {
      const b = await leerCuerpo(req);
      const titulo = String(b.titulo || '').trim().slice(0, 140);
      if (!titulo) return vistaEvento(req, res, ev, '<div class="error">El nombre no puede quedar vacío.</div>');
      db.prepare('UPDATE eventos SET titulo = ? WHERE id = ?').run(titulo, ev.id);
      return vistaEvento(req, res, q.evento(ev.id), '<div class="okmsg">Nombre cambiado. La URL y la clave de vMix siguen iguales.</div>');
    }
    if (accion === 'archivar') {
      if (!config.r2Listo()) return vistaEvento(req, res, ev, '<div class="error">Falta configurar R2 en Render.</div>');
      if (!ev.cf_uid) return vistaEvento(req, res, ev, '<div class="error">Este evento no tiene señal en Cloudflare.</div>');
      archivo.archivar(ev);
      return redirigir(res, `/panel/eventos/${ev.id}`);
    }
    if (accion === 'grabaciones') {
      const b = await leerCuerpo(req);
      if (!b.si) return vistaEvento(req, res, ev, '<div class="error">Tildá "Sí, borrar" para confirmar.</div>');
      if (!ev.cf_uid) return vistaEvento(req, res, ev, '<div class="error">Este evento no tiene señal en Cloudflare.</div>');
      let grabs;
      try { grabs = await cf.grabaciones(ev.cf_uid); } catch (e) {
        return vistaEvento(req, res, ev, `<div class="error">No se pudieron leer las grabaciones: ${esc(e.message)}</div>`);
      }
      const borrables = grabs.filter((g) => !g.enVivo);
      let ok = 0; const fallas = [];
      for (const g of borrables) {
        try { await cf.borrarVideo(g.uid); ok++; } catch (e) { if (/404/.test(e.message)) ok++; else fallas.push(e.message); }
      }
      olvidar(ev.id);
      const enCurso = grabs.length - borrables.length;
      const msg = `Se borraron ${ok} grabación(es).${enCurso ? ' La transmisión en curso no se tocó: borrala cuando termine.' : ''}`;
      return vistaEvento(req, res, q.evento(ev.id), fallas.length
        ? `<div class="error">${esc(msg)} No se pudieron borrar ${fallas.length}: ${esc(fallas[0])}</div>`
        : `<div class="okmsg">${esc(msg)}</div>`);
    }
    if (accion === 'activo') {
      db.prepare('UPDATE eventos SET activo = 1 - activo WHERE id = ?').run(ev.id);
      olvidar(ev.id);
      return redirigir(res, `/panel/eventos/${ev.id}`);
    }
    if (accion === 'borrar') {
      try { if (ev.cf_uid) await cf.borrarEntrada(ev.cf_uid); } catch (e) {
        if (!/404/.test(e.message)) return vistaEvento(req, res, ev, `<div class="error">No se pudo borrar en Cloudflare: ${esc(e.message)}</div>`);
      }
      db.prepare('DELETE FROM eventos WHERE id = ?').run(ev.id);
      olvidar(ev.id);
      return vistaEventos(res, '<div class="okmsg">Evento borrado.</div>');
    }
  }

  if (p === '/panel/r2/dias' && req.method === 'POST') {
    const b = await leerCuerpo(req);
    archivo.dias(b.dias);
    return redirigir(res, /^\d+$/.test(b.volver || '') ? `/panel/eventos/${b.volver}` : '/panel');
  }

  if (partes[1] === 'archivos' && /^\d+$/.test(partes[2] || '')) {
    const a = db.prepare('SELECT * FROM archivos WHERE id = ?').get(Number(partes[2]));
    if (!a || !config.r2Listo()) return redirigir(res, '/panel');
    if (partes[3] === 'bajar' && a.estado === 'ok') return redirigir(res, archivo.linkBajar(a));
    if (partes[3] === 'borrar' && req.method === 'POST' && a.estado !== 'subiendo') {
      const ev = q.evento(a.evento_id);
      try { await archivo.borrar(a); } catch (e) {
        return ev ? vistaEvento(req, res, ev, `<div class="error">No se pudo borrar de R2: ${esc(e.message)}</div>`) : redirigir(res, '/panel');
      }
      return ev ? vistaEvento(req, res, q.evento(ev.id), '<div class="okmsg">Archivo borrado de R2.</div>') : redirigir(res, '/panel');
    }
    return redirigir(res, `/panel/eventos/${a.evento_id}`);
  }

  if (p === '/panel/clientes') {
    if (req.method !== 'POST') return vistaClientes(res);
    const b = await leerCuerpo(req);
    const nombre = String(b.nombre || '').trim().slice(0, 80);
    if (!nombre) return vistaClientes(res, '<div class="error">Poné un nombre.</div>');
    const k = nuevaClave();
    const precio = b.precio_entrada === '' || b.precio_entrada == null ? null : Number(b.precio_entrada);
    db.prepare('INSERT INTO clientes (nombre, api_hash, api_prefijo, dominios, precio_entrada, creado) VALUES (?, ?, ?, ?, ?, ?)')
      .run(nombre, k.hash, k.prefijo, limpiarDominios(b.dominios), Number.isFinite(precio) ? precio : null, ahora());
    return vistaClientes(res, avisoClave(nombre, k.k));
  }
  if (partes[1] === 'clientes' && /^\d+$/.test(partes[2] || '') && req.method === 'POST') {
    const c = q.cliente(Number(partes[2]));
    if (!c) return redirigir(res, '/panel/clientes');
    if (partes[3] === 'clave') {
      const k = nuevaClave();
      db.prepare('UPDATE clientes SET api_hash = ?, api_prefijo = ? WHERE id = ?').run(k.hash, k.prefijo, c.id);
      return vistaClientes(res, avisoClave(c.nombre, k.k));
    }
    const b = await leerCuerpo(req, 400 * 1024);
    const precio = b.precio_entrada === '' || b.precio_entrada == null ? null : Number(b.precio_entrada);
    let logo = c.logo;
    if (b.quitar_logo) logo = null;
    else if (b.logo) {
      if (!/^data:image\/(png|jpeg|webp|svg\+xml);base64,[A-Za-z0-9+/=]+$/.test(b.logo) || b.logo.length > 280000) {
        return vistaClientes(res, '<div class="error">El logo tiene que ser PNG, JPG, WEBP o SVG de hasta 200 KB.</div>');
      }
      logo = b.logo;
    }
    const sitio = /^https?:\/\/[^\s"'<>]+$/.test(String(b.sitio || '').trim()) ? String(b.sitio).trim().slice(0, 200) : null;
    db.prepare('UPDATE clientes SET nombre = ?, precio_entrada = ?, dominios = ?, activo = ?, sitio = ?, logo = ? WHERE id = ?')
      .run(String(b.nombre || c.nombre).trim().slice(0, 80), Number.isFinite(precio) ? precio : null, limpiarDominios(b.dominios), b.activo ? 1 : 0, sitio, logo, c.id);
    return vistaClientes(res, '<div class="okmsg">Cliente actualizado.</div>');
  }

  return redirigir(res, '/panel');
}

const server = http.createServer((req, res) => {
  rutas(req, res).catch((e) => {
    console.error('[error]', req.method, req.url, e);
    if (!res.headersSent) {
      if (String(req.url).startsWith('/api/') || String(req.url).startsWith('/ver/')) json(res, 500, { error: 'Error interno' });
      else enviar(res, 500, pagina({ titulo: 'Error', cuerpo: '<h1>Algo salió mal</h1><p class="sub">Probá de nuevo en un momento.</p>' }));
    } else res.end();
  });
});

if (require.main === module) {
  server.listen(config.port, () => console.log(`${config.marca} escuchando en el puerto ${config.port}`));
}
module.exports = server;
