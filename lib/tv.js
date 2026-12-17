'use strict';
/**
 * Ver en la TV (navegador del televisor), con marca neutra.
 *
 * 1. La TV abre /tele (o la raíz de tv.<dominio>) y pide un número de 4 cifras (POST /tv/api/nuevo).
 * 2. En el celular, en el reproductor que ya abrió desde la ticketera, tocan 📺 y escriben ese número
 *    (POST /tv/api/vincular con su link firmado). La validación de la ticketera no cambia: la TV hereda ese acceso.
 * 3. La TV consulta (GET /tv/api/estado) y recibe un link firmado de 30 días para usar la misma API del
 *    reproductor (/ver/<t>/iniciar y /latido). La TV se queda con la pantalla: el celular se corta.
 * Con el control remoto también se puede escribir un código de acceso del Excel (POST /tv/api/codigo).
 */
const crypto = require('node:crypto');
const { db } = require('./db');
const { firmar, verificar } = require('./util');

const VIGENCIA_PAR = 15 * 60e3;
const DIAS_TV = 30;
const pares = new Map(); // número -> { id, s, creado, t, titulo }
const golpes = new Map();

function limite(clave, max, ventana) {
  const a = Date.now();
  const l = (golpes.get(clave) || []).filter((t) => a - t < ventana);
  if (l.length >= max) { golpes.set(clave, l); return false; }
  l.push(a); golpes.set(clave, l);
  if (golpes.size > 5000) for (const [k, v] of golpes) if (!v.some((t) => a - t < ventana)) golpes.delete(k);
  return true;
}
const ipDe = (req) => String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();

function limpiar() {
  const a = Date.now();
  for (const [k, v] of pares) if (a - v.creado > VIGENCIA_PAR) pares.delete(k);
}
function nuevoNumero() {
  for (let i = 0; i < 50; i++) {
    const n = String(crypto.randomInt(1000, 10000));
    if (!pares.has(n)) return n;
  }
  return null;
}
function entregar(par, a) {
  db.prepare('UPDATE accesos SET sesion = ?, sesion_latido = ? WHERE id = ?').run(par.s, Date.now(), a.id);
  par.t = firmar({ a: a.id, e: Math.floor(Date.now() / 1000) + DIAS_TV * 86400 });
  const ev = db.prepare('SELECT titulo FROM eventos WHERE id = ?').get(a.evento_id);
  par.titulo = ev ? ev.titulo : '';
}
function accesoDeLink(t) {
  const d = verificar(String(t || ''));
  if (!d || typeof d.a !== 'number' || d.vencido) return null;
  return db.prepare('SELECT * FROM accesos WHERE id = ? AND revocado = 0').get(d.a) || null;
}
const normalizarCodigo = (c) => String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12);

/** Pantalla del televisor. Código ES5 simple para navegadores de TV viejos. */
function tele() {
  return `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>Ver en la TV</title>
<style>
html,body{margin:0;height:100%;background:#0b0c10;color:#fff;font-family:Arial,Helvetica,sans-serif;overflow:hidden}
#panel{position:absolute;left:0;top:0;width:100%;height:100%;text-align:center;background:#0b0c10}
#caja{position:absolute;left:0;right:0;top:50%;margin-top:-230px}
h1{font-size:44px;margin:0 0 6px}#tit{font-size:24px;color:#b4b9c4;margin:0 0 24px;min-height:30px}
#fila{display:inline-block}
#num{font-size:110px;font-weight:bold;color:#ffd600;letter-spacing:18px;line-height:1}
#qr{display:inline-block;vertical-align:middle;margin-left:50px;background:#fff;padding:10px}
#izq{display:inline-block;vertical-align:middle}
#info{font-size:24px;line-height:1.5;margin-top:16px}
#msg{font-size:28px;line-height:1.5;margin-top:10px}
button,input{font-size:24px;padding:14px 26px;border-radius:10px;border:3px solid #444;background:#222;color:#fff;margin:22px 8px 0}
button:focus,input:focus{border-color:#ffd600;outline:none;background:#333}
#cod{display:none}
video{position:absolute;left:0;top:0;width:100%;height:100%;background:#000}
#ctl{position:absolute;left:0;right:0;bottom:0;padding:22px 10px 30px;background:linear-gradient(transparent,rgba(0,0,0,.85));text-align:center;display:none}
#ctl button{font-size:26px;padding:14px 20px;margin:6px 7px;border-width:4px;min-width:120px}
#cpar{margin-bottom:6px}#cparte{display:inline-block;font-size:24px;color:#fff;min-width:200px;vertical-align:middle}#ctiempo{font-size:22px;color:#ddd;margin-top:6px}
#ctl button:focus,#ctl button.f{border-color:#ffd600;background:#ffd600;color:#000}
#ctl #cpp{min-width:190px}
#ctl button:hover{border-color:#ffd600}
#ctl button[disabled]{opacity:.35}
#ctl button.ok,#ctl button.ok:focus{background:#2e7d32;border-color:#66bb6a;color:#fff}
#aviso{position:absolute;left:50%;top:40px;margin-left:-160px;width:320px;text-align:center;font-size:40px;font-weight:bold;background:rgba(0,0,0,.75);border:3px solid #66bb6a;border-radius:16px;padding:16px 0;display:none}
#cnota{font-size:20px;color:#ddd;margin-top:12px;min-height:24px}
</style></head><body>
<video id="v" playsinline></video>
<div id="panel"><div id="caja">
 <h1>&#128250;</h1><p id="tit"></p>
 <div id="fila"><div id="izq"><div id="num"></div><div id="info"></div></div><div id="qr"></div></div>
 <div id="msg"></div>
 <div><button id="bcod">Tengo un código de acceso</button></div>
 <div id="cod"><input id="icod" maxlength="12" placeholder="ABCD-1234"><button id="ok">Ver</button></div>
</div></div>
<div id="aviso"></div><div id="ctl"><div id="cpar"><button id="cpant">◀ Parte anterior</button><span id="cparte"></span><button id="cpsig">Parte siguiente ▶</button></div><button id="cm60">⏪ 1 min</button><button id="cmen">⏪ 10 s</button><button id="cpp">❚❚ Pausa</button><button id="cmas">10 s ⏩</button><button id="cm60b">1 min ⏩</button><button id="csal">✕ Salir</button><div id="ctiempo"></div><div id="cnota"></div></div>
<script src="/js/r.js"></script>
<script>
(function(){
var $=function(i){return document.getElementById(i)};
var LISTA=[],PI=0,v=$('v'),panel=$('panel'),T=null,S=null,parId=null,estado='',fuente='',hls=null,tLat=null,tPar=null,mirando=false,atras=0;
function guardar(){try{localStorage.setItem('pvtv',JSON.stringify({t:T,s:S}))}catch(e){}}
try{var g=JSON.parse(localStorage.getItem('pvtv')||'{}');T=g.t||null;S=g.s||null}catch(e){}
/* Modo directo: la ticketera ya validó la entrada (ej. con su código en la tele) y abre /tele?t=<link>. */
var DIRECTO=null;(function(){var m=/[?&]t=([^&#]+)/.exec(location.search||'');if(m){try{DIRECTO=decodeURIComponent(m[1])}catch(e){DIRECTO=m[1]}}})();
if(DIRECTO){T=DIRECTO;S='tv-'+Math.random().toString(36).slice(2,14)+Math.random().toString(36).slice(2,8);guardar=function(){}}
function finDirecto(txt){parar();mirando=false;T=null;ver('',"",'',txt,null,false)}
function xhr(m,u,b,cb){var x=new XMLHttpRequest();x.open(m,u,true);x.timeout=15000;if(b)x.setRequestHeader('Content-Type','application/json');
 x.onreadystatechange=function(){if(x.readyState!==4)return;var d=null;try{d=JSON.parse(x.responseText)}catch(e){}cb(x.status,d)};
 x.ontimeout=function(){cb(0,null)};x.send(b?JSON.stringify(b):null)}
function ver(tit,num,info,msg,qr,boton){panel.style.display='block';$('tit').innerHTML=tit||'';$('num').innerHTML=num||'';$('info').innerHTML=info||'';$('msg').innerHTML=msg||'';
 $('fila').style.display=num?'inline-block':'none';$('qr').innerHTML='';$('bcod').parentNode.style.display=boton?'block':'none';
 if(qr&&window.qrcode){try{var q=qrcode(0,'M');q.addData(qr);q.make();$('qr').innerHTML=q.createImgTag(6,0)}catch(e){}}
 $('qr').style.display=($('qr').innerHTML?'inline-block':'none');if(boton)$('bcod').focus()}
function parar(){try{if(hls){hls.destroy();hls=null}v.pause();v.removeAttribute('src');v.load()}catch(e){}fuente='';ocultarCtl()}
function emparejar(){mirando=false;clearTimeout(tLat);clearTimeout(tPar);parar();ver('Ver en este televisor','','','Conectando…',null,true);
 xhr('POST','/tv/api/nuevo',{},function(st,d){if(!d||!d.numero){ver('Ver en este televisor','','','No hay conexión. Reintentando…',null,true);tPar=setTimeout(emparejar,5000);return}
  parId=d.id;S=d.s;guardar();
  ver('Ver en este televisor',d.numero,'En tu celular abrí la transmisión,<br>tocá el botón de la tele <b>&#128250;</b><br>y escribí este número.','', null,true);
  tPar=setTimeout(consultar,2000)})}
function consultar(){if(mirando||!parId)return;var id=parId;
 xhr('GET','/tv/api/estado?id='+encodeURIComponent(id),null,function(st,d){if(mirando||id!==parId)return;
  if(d&&d.listo){T=d.t;guardar();mirar()}else if(d&&d.vencido){emparejar()}else{tPar=setTimeout(consultar,2000)}})}
$('bcod').onclick=function(){$('cod').style.display='block';$('icod').focus()};
$('ok').onclick=function(){if(!S)S='tv-'+Math.random().toString(36).slice(2,14);$('msg').innerHTML='Revisando el código…';
 xhr('POST','/tv/api/codigo',{codigo:$('icod').value,s:S},function(st,d){if(d&&d.t){T=d.t;S=d.s||S;guardar();parId=null;mirar()}else{$('msg').innerHTML=(d&&d.error)||'Sin conexión'}})};
$('icod').onkeydown=function(e){if(e.keyCode===13)$('ok').onclick()};
function mirar(){mirando=true;clearTimeout(tPar);ver('','','','Cargando…',null,false);pedir('iniciar')}
function pedir(que){if(!mirando||!T)return;clearTimeout(tLat);
 xhr('POST','/ver/'+encodeURIComponent(T)+'/'+que,{s:S,estado:estado},function(st,d){aplicar(d)})}
function aplicar(d){if(!mirando)return;
 if(!d){$('msg').innerHTML='Sin conexión, reintentando…';tLat=setTimeout(function(){pedir('latido')},8000);return}
 if(DIRECTO&&(d.expulsado||d.ocupado)){finDirecto('Tu entrada se empezó a ver en otra pantalla.<br>Para verla acá, volvé a ingresar tu código.');return}
 if(DIRECTO&&d.error){finDirecto(d.error+'<br>'+(d.detalle||''));return}
 if(d.expulsado||d.ocupado){parar();ver('','','','Tu entrada se está viendo en otra pantalla.<br>Para verla acá, vinculá este televisor de nuevo.',null,false);T=null;guardar();mirando=false;setTimeout(emparejar,6000);return}
 if(d.error){parar();ver('','','',d.error+'<br>'+(d.detalle||''),null,false);T=null;guardar();mirando=false;setTimeout(emparejar,6000);return}
 estado=d.estado;var hay=(d.estado==='vivo'||d.estado==='repeticion');
 if(hay){if(d.fuentes&&d.fuentes.length){var cambio=(LISTA.length!==d.fuentes.length);LISTA=d.fuentes;if(d.estado==='vivo'||PI>=LISTA.length)PI=0;reproducir(LISTA[PI].url,LISTA[PI].id);if(cambio)pintarPartes()}if(fuente)panel.style.display='none'}
 else{parar();var m={espera:'Todavía no empezó la transmisión.<br>Arranca sola cuando llegue la señal.',procesando:'Terminó la transmisión.<br>Estamos preparando la repetición…',terminado:'Este evento ya finalizó.',cerrado:'Este evento no está disponible.',error:'No pudimos conectar.<br>Reintentamos en unos segundos…'};
  ver(d.titulo||'','','',m[d.estado]||'No disponible por ahora.',null,false)}
 tLat=setTimeout(function(){pedir('latido')},20000)}
function reproducir(url,id){if(fuente===id)return;parar();fuente=id;
 var nativo=v.canPlayType&&v.canPlayType('application/vnd.apple.mpegurl');
 if(window.Hls&&Hls.isSupported()){hls=new Hls({lowLatencyMode:false,liveSyncDurationCount:4,liveMaxLatencyDurationCount:12,maxBufferLength:30,maxMaxBufferLength:60,backBufferLength:30,abrEwmaDefaultEstimate:2500000,abrBandWidthFactor:0.8,abrBandWidthUpFactor:0.6,capLevelToPlayerSize:true,fragLoadingMaxRetry:6,manifestLoadingMaxRetry:6,levelLoadingMaxRetry:6});hls.loadSource(url);hls.attachMedia(v);
  hls.on(Hls.Events.MANIFEST_PARSED,function(){var p=v.play();if(p&&p.catch)p.catch(function(){v.muted=true;v.play()})});
  hls.on(Hls.Events.ERROR,function(e,x){if(x.fatal){fuente='';setTimeout(function(){pedir('iniciar')},3000)}})}
 else if(nativo){v.src=url;var p=v.play();if(p&&p.catch)p.catch(function(){v.muted=true;v.play()})}
 else{fuente='';ver('','','','Este televisor no puede reproducir el video.<br>Probá con un Chromecast o un stick Android.',null,false);return}
 panel.style.display='none';mostrarCtl()}
v.onerror=function(){if(mirando){fuente='';setTimeout(function(){pedir('iniciar')},3000)}};
var ctl=$('ctl'),bots=[],foco=0,tCtl=null,salir=0;
function pintarPartes(){var n=LISTA.length,hay=(n>1&&estado==='repeticion');$('cpar').style.display=hay?'block':'none';
 $('cparte').innerHTML=hay?('Parte <b>'+(PI+1)+'</b> de '+n):'';
 bots=hay?[$('cpant'),$('cpsig'),$('cm60'),$('cmen'),$('cpp'),$('cmas'),$('cm60b'),$('csal')]:[$('cm60'),$('cmen'),$('cpp'),$('cmas'),$('cm60b'),$('csal')];
 $('cpant').disabled=(PI<=0);$('cpsig').disabled=(PI>=n-1);if(foco>=bots.length)foco=0}
function irParte(i){if(i<0||i>=LISTA.length||i===PI)return false;var f=foco,ab=(ctl.style.display==='block');PI=i;fuente='';reproducir(LISTA[PI].url,LISTA[PI].id);pintarPartes();if(ab){ctl.style.display='block';enfocar(f)}return true}
function fmt(x){x=Math.max(0,Math.floor(x||0));var h=Math.floor(x/3600),m=Math.floor(x%3600/60),s=x%60;return (h?h+':'+(m<10?'0':''):'')+m+':'+(s<10?'0':'')+s}
function pintarTiempo(){var t='';try{if(estado==='repeticion'&&v.duration&&isFinite(v.duration))t=fmt(v.currentTime)+' / '+fmt(v.duration);else if(estado==='vivo')t='● EN VIVO'}catch(e){}$('ctiempo').innerHTML=t}
setInterval(function(){if(ctl.style.display==='block')pintarTiempo()},1000);
v.onended=function(){if(estado==='repeticion'&&PI<LISTA.length-1){irParte(PI+1);var a=$('aviso');a.innerHTML='Parte '+(PI+1);a.style.display='block';setTimeout(function(){a.style.display='none'},1500)}};
function posPausa(){for(var i=0;i<bots.length;i++)if(bots[i]===$('cpp'))return i;return 0}
function pintarPP(){$('cpp').innerHTML=v.paused?'▶ Seguir':'❚❚ Pausa'}
function enfocar(i){if(!bots.length)pintarPartes();foco=(i+bots.length)%bots.length;for(var j=0;j<bots.length;j++)bots[j].className=(j===foco?'f':'');try{bots[foco].focus()}catch(e){}}
function mostrarCtl(){if(!mirando||panel.style.display!=='none')return;pintarPP();pintarTiempo();var ab=(ctl.style.display!=='block');if(ab){pintarPartes();foco=posPausa()}ctl.style.display='block';enfocar(foco);clearTimeout(tCtl);tCtl=setTimeout(ocultarCtl,7000)}
function ocultarCtl(){ctl.style.display='none';$('cnota').innerHTML='';salir=0}
function saltar(x){try{var d=v.currentTime+x;if(v.seekable&&v.seekable.length){d=Math.max(v.seekable.start(0),Math.min(d,v.seekable.end(v.seekable.length-1)-1))}v.currentTime=Math.max(0,d)}catch(e){}mostrarCtl()}
function pp(){try{if(v.paused){var p=v.play();if(p&&p.catch)p.catch(function(){})}else v.pause()}catch(e){}setTimeout(pintarPP,100);mostrarCtl()}
function desvincular(){if(DIRECTO){var a0=Date.now();if(a0-salir<5000){xhr('POST','/ver/'+encodeURIComponent(T)+'/salir',{s:S},function(){});finDirecto('Listo. Cerraste la transmisión en este televisor.');if(history.length>1)setTimeout(function(){history.back()},1500)}else{salir=a0;$('cnota').innerHTML='Apretá <b>Salir</b> otra vez para cerrar';mostrarCtl()}return}
 var a=Date.now();if(a-salir<5000){xhr('POST','/ver/'+encodeURIComponent(T)+'/salir',{s:S},function(){});T=null;guardar();ocultarCtl();emparejar()}
 else{salir=a;$('cnota').innerHTML='Apretá <b>Salir</b> otra vez para desvincular este televisor';mostrarCtl()}}
var tAv=null;function avisar(b,txt){b.className='ok';setTimeout(function(){b.className=(bots[foco]===b?'f':'')},450);if(txt){var a=$('aviso');a.innerHTML=txt;a.style.display='block';clearTimeout(tAv);tAv=setTimeout(function(){a.style.display='none'},900)}}
$('cmen').onclick=function(){avisar(this,'−10 s');saltar(-10)};$('cmas').onclick=function(){avisar(this,'+10 s');saltar(10)};
$('cm60').onclick=function(){avisar(this,'−1 min');saltar(-60)};$('cm60b').onclick=function(){avisar(this,'+1 min');saltar(60)};
$('cpant').onclick=function(){if(irParte(PI-1))avisar(this,'Parte '+(PI+1));mostrarCtl()};$('cpsig').onclick=function(){if(irParte(PI+1))avisar(this,'Parte '+(PI+1));mostrarCtl()};$('cpp').onclick=function(){avisar(this,v.paused?'▶ Sigue':'❚❚ Pausa');pp()};$('csal').onclick=function(){avisar(this,'');desvincular()};
v.onplay=pintarPP;v.onpause=pintarPP;
v.onclick=mostrarCtl;document.onmousemove=function(){if(ctl.style.display!=='block')mostrarCtl()};
function tecla(e){var k=e.keyCode||e.which;
 if(!mirando||panel.style.display!=='none')return; /* en la pantalla del número, que el navegador maneje el foco */
 if(k===415||k===19||k===10252||k===179||k===463){pp();e.preventDefault();return}
 if(k===412||k===227){saltar(-10);e.preventDefault();return}
 if(k===417||k===228){saltar(10);e.preventDefault();return}
 if(k===8||k===461||k===10009||k===27||k===166){if(ctl.style.display==='block'){ocultarCtl()}else{mostrarCtl()}e.preventDefault();return}
 if(ctl.style.display!=='block'){mostrarCtl();e.preventDefault();return}
 if(k===427||k===33){$('cpsig').onclick();e.preventDefault();return}
 if(k===428||k===34){$('cpant').onclick();e.preventDefault();return}
 if(k===38){if(bots[0]===$('cpant')&&foco>1)enfocar(PI<LISTA.length-1?1:0);mostrarCtl();e.preventDefault();return}
 if(k===40){if(foco<2&&bots[0]===$('cpant'))enfocar(posPausa());mostrarCtl();e.preventDefault();return}
 if(k===37){enfocar(foco-1);mostrarCtl();e.preventDefault();return}
 if(k===39){enfocar(foco+1);mostrarCtl();e.preventDefault();return}
 if(k===13||k===32){bots[foco].onclick();e.preventDefault();return}
 mostrarCtl()}
if(document.addEventListener){document.addEventListener('keydown',tecla,true)}else{document.onkeydown=tecla}
if(DIRECTO){ver('','','','Conectando…',null,false);
 xhr('POST','/tv/api/tomar',{t:T,s:S},function(st,d){if(d&&d.ok){mirar()}else{finDirecto((d&&d.error)||'No pudimos conectar. Volvé a intentar.')}})}
else if(T&&S)mirar();else emparejar();
})();
</script></body></html>`;
}


const ES_TV = /smart-?tv|smarttv|tizen|web0s|webos|netcast|nettv|philips|saphi|hbbtv|bravia|vidaa|hisense|viera|aquos|roku|crkey|googletv|android ?tv|\baft[a-z]|appletv|tv safari|large screen|; tv\b|\btv;|opera tv|toshibatp|vewd/i;
const esTv = (req) => ES_TV.test(String(req.headers['user-agent'] || ''));
const hostTv = (req) => /^tv\./i.test(String(req.headers.host || ''));

/** Devuelve true si atendió el pedido. */
async function manejar(req, res, partes, h) {
  const { enviar, json, redirigir, leerCuerpo } = h;
  // En el televisor: la raíz (y cualquier raíz de tv.<dominio>) lleva a la pantalla del número
  if (req.method === 'GET' && partes.length === 0 && (hostTv(req) || esTv(req))) return redirigir(res, '/tele'), true;
  // PRUEBA TEMPORAL: simula la página de tele de la ticketera (valida y redirige a /tele?t=). Link de prueba de 12 h; borrar después.
  if (req.method === 'GET' && partes[0] === 'tvprueba' && partes.length === 1) {
    return redirigir(res, '/tele?t=eyJhIjo0NDIsImUiOjE3OTc1ODQwNzZ9.1VL_W0CZnKsPhPPISxBrK0Nb9UhFPKLKR_vxnfLY9rg'), true;
  }
  if (partes[0] === 'tele' && partes.length === 1) {
    console.log('[tele] navegador:', String(req.headers['user-agent'] || '').slice(0, 300));
    return enviar(res, 200, tele(), 'text/html; charset=utf-8', { 'Cache-Control': 'no-store' }), true;
  }
  if (partes[0] !== 'tv' || partes[1] !== 'api') return false;
  limpiar();
  if (partes[2] === 'nuevo' && req.method === 'POST') {
    if (!limite('tvnuevo:' + ipDe(req), 30, 10 * 60e3)) return json(res, 429, { error: 'Demasiados intentos' }), true;
    const numero = nuevoNumero();
    if (!numero) return json(res, 503, { error: 'Probá de nuevo' }), true;
    const par = { id: crypto.randomBytes(16).toString('hex'), s: 'tv-' + crypto.randomBytes(12).toString('hex'), creado: Date.now(), t: null };
    pares.set(numero, par);
    return json(res, 200, { numero, id: par.id, s: par.s, vence: VIGENCIA_PAR / 1000 }), true;
  }
  if (partes[2] === 'estado' && req.method === 'GET') {
    const id = String(new URL(req.url, 'http://x').searchParams.get('id') || '');
    for (const par of pares.values()) {
      if (par.id === id) return json(res, 200, par.t ? { listo: true, t: par.t, titulo: par.titulo } : { listo: false }), true;
    }
    return json(res, 404, { vencido: true }), true;
  }
  if (partes[2] === 'vincular' && req.method === 'POST') {
    const b = await leerCuerpo(req, 4096);
    if (!limite('tvvinc:' + ipDe(req), 20, 10 * 60e3)) return json(res, 429, { error: 'Demasiados intentos. Esperá unos minutos.' }), true;
    const par = pares.get(String(b.numero || '').replace(/\D/g, ''));
    if (!par) return json(res, 200, { error: 'Ese número no está activo. Fijate el que aparece ahora en la TV.' }), true;
    const a = accesoDeLink(b.t);
    if (!a) return json(res, 200, { error: 'Tu acceso venció. Volvé a entrar desde la página donde compraste.' }), true;
    entregar(par, a);
    return json(res, 200, { ok: true }), true;
  }
  // Modo directo: la ticketera abre /tele?t=<link>; la tele se queda con la pantalla de esa entrada.
  if (partes[2] === 'tomar' && req.method === 'POST') {
    const b = await leerCuerpo(req, 4096);
    if (!limite('tvtomar:' + ipDe(req), 30, 10 * 60e3)) return json(res, 429, { error: 'Demasiados intentos. Esperá unos minutos.' }), true;
    const a = accesoDeLink(b.t);
    const s = String(b.s || '').slice(0, 64);
    if (!a || !/^tv-[a-z0-9]{6,}$/.test(s)) return json(res, 200, { error: 'Tu acceso venció. Volvé a ingresar tu código.' }), true;
    db.prepare('UPDATE accesos SET sesion = ?, sesion_latido = ? WHERE id = ?').run(s, Date.now(), a.id);
    return json(res, 200, { ok: true }), true;
  }
  if (partes[2] === 'codigo' && req.method === 'POST') {
    const b = await leerCuerpo(req, 4096);
    if (!limite('tvcod:' + ipDe(req), 15, 10 * 60e3)) return json(res, 429, { error: 'Demasiados intentos. Esperá unos minutos.' }), true;
    const cod = normalizarCodigo(b.codigo);
    const a = cod.length === 8 && db.prepare('SELECT * FROM accesos WHERE comprador = ? AND revocado = 0 ORDER BY id DESC LIMIT 1').get('COD-' + cod);
    if (!a) return json(res, 200, { error: 'Código no válido. Revisalo.' }), true;
    const par = { s: String(b.s || '').slice(0, 64) || 'tv-' + crypto.randomBytes(12).toString('hex') };
    entregar(par, a);
    return json(res, 200, { t: par.t, s: par.s, titulo: par.titulo }), true;
  }
  return json(res, 404, { error: 'Ruta inexistente' }), true;
}

module.exports = { manejar };
