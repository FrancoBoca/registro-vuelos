/* Registro de Vuelos — funciona sin conexión.
   Los registros se guardan en IndexedDB, dentro del dispositivo. */
'use strict';

// ---------- Campos ----------
const CAMPOS_FORM = ['numero_vuelo', 'cliente', 'campo', 'maleza_objetivo', 'superficie_hectareas', 'cultivo', 'dosis', 'volumen', 'dron', 'clima', 'fecha'];
const CAMPOS_NUMERO = ['superficie_hectareas', 'volumen'];
// Campos que sugieren los valores ya cargados (cada uno tiene su datalist en index.html).
const CAMPOS_SUGERIDOS = ['cliente', 'campo', 'cultivo'];

const CAMPOS_TARJETA = [
  { key: 'cliente', label: 'Cliente', ancho: true },
  { key: 'campo', label: 'Campo' },
  { key: 'maleza_objetivo', label: 'Maleza Objetivo' },
  { key: 'superficie_hectareas', label: 'Superficie (ha)' },
  { key: 'cultivo', label: 'Cultivo' },
  { key: 'dosis', label: 'Dosis' },
  { key: 'volumen', label: 'Volumen (L/ha)' },
  { key: 'dron', label: 'Dron' },
  { key: 'clima', label: 'Clima' },
];

// Mismo orden que el PDF original, con Cliente adelante: los 5 primeros van en la columna izquierda, los 4 últimos en la derecha.
const PDF_COLUMNA_IZQ = 5;
const CAMPOS_PDF = [
  { key: 'cliente', label: 'Cliente' },
  { key: 'campo', label: 'Campo' },
  { key: 'maleza_objetivo', label: 'Maleza Objetivo' },
  { key: 'superficie_hectareas', label: 'Superficie (ha)' },
  { key: 'cultivo', label: 'Cultivo' },
  { key: 'dosis', label: 'Dosis' },
  { key: 'clima', label: 'Clima' },
  { key: 'dron', label: 'Dron' },
  { key: 'volumen', label: 'Volumen (L/ha)' },
];

const PLACEHOLDER_BUSQUEDA = {
  todos: 'Buscar…',
  numero_vuelo: 'Buscar por N° de vuelo…',
  cliente: 'Buscar por cliente…',
  campo: 'Buscar por campo…',
  cultivo: 'Buscar por cultivo…',
  maleza_objetivo: 'Buscar por maleza…',
  dosis: 'Buscar por dosis o producto…',
  dron: 'Buscar por dron…',
  clima: 'Buscar por clima…',
  fecha: 'Ej: 05/10/2026 o 10/2026',
};

// ---------- Base de datos local ----------
const DB = (() => {
  const STORE = 'registros';
  let conexion;
  function abrir() {
    if (!conexion) {
      conexion = new Promise((resolve, reject) => {
        const req = indexedDB.open('registro-vuelos', 1);
        req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: 'id' });
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    }
    return conexion;
  }
  async function operar(modo, fn) {
    const db = await abrir();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, modo);
      const req = fn(tx.objectStore(STORE));
      tx.oncomplete = () => resolve(req ? req.result : undefined);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  }
  return {
    todos: () => operar('readonly', s => s.getAll()),
    guardar: r => operar('readwrite', s => s.put(r)),
    guardarVarios: lista => operar('readwrite', s => { lista.forEach(r => s.put(r)); }),
    // Marca como subidos los vuelos que no cambiaron mientras se enviaban.
    marcarSubidos: lista => operar('readwrite', s => {
      for (const r of lista) {
        const req = s.get(r.id);
        req.onsuccess = () => {
          const actual = req.result;
          if (actual && actual.updated_date === r.updated_date) s.put({ ...actual, _subido: r.updated_date });
        };
      }
    }),
    // Vuelve a dejar todos los vuelos como pendientes de subir.
    olvidarSubidas: () => operar('readwrite', s => {
      const req = s.openCursor();
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) return;
        const { _subido, ...r } = cursor.value;
        if (_subido) cursor.update(r);
        cursor.continue();
      };
    }),
    // Para cada vuelo remoto, decidir(local, remoto) devuelve lo que hay que guardar o null para no tocarlo.
    fusionar: (remotos, decidir) => {
      let cambios = 0;
      return operar('readwrite', s => {
        for (const remoto of remotos) {
          const req = s.get(remoto.id);
          req.onsuccess = () => {
            const nuevo = decidir(req.result, remoto);
            if (nuevo) { s.put(nuevo); cambios++; }
          };
        }
      }).then(() => cambios);
    },
  };
})();

// ---------- Utilidades ----------
const $ = sel => document.querySelector(sel);
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const norm = s => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
const vacio = v => v == null || v === '';
const icono = (id, cls = 'ic') => `<svg class="${cls}" aria-hidden="true"><use href="#i-${id}"/></svg>`;
const esIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const esStandalone = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;

function hoyISO() {
  const d = new Date();
  d.setMinutes(d.getMinutes() - d.getTimezoneOffset());
  return d.toISOString().slice(0, 10);
}

function fechaAR(iso) {
  if (!iso) return '-';
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso);
  return m ? `${m[3]}/${m[2]}/${m[1]}` : String(iso);
}

function nuevoId() {
  if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
}

// Acepta coma o punto decimal. Devuelve null si está vacío y NaN si no es un número válido.
function parseDecimal(v) {
  const t = String(v ?? '').trim().replace(',', '.');
  if (t === '') return null;
  const n = Number(t);
  return Number.isFinite(n) && n >= 0 ? n : NaN;
}

function nombreArchivo(s) {
  return String(s).replace(/[\\/:*?"<>|\s]+/g, '-');
}

// Suma las hectáreas de una lista de vuelos y cuenta los que no tienen la superficie cargada.
function sumarHectareas(lista) {
  let suma = 0;
  let sinDato = 0;
  for (const r of lista) {
    const n = parseDecimal(r.superficie_hectareas);
    if (n == null || Number.isNaN(n)) sinDato++;
    else suma += n;
  }
  return { total: Math.round(suma * 100) / 100, sinDato };
}

let toastTimer;
function toast(msg, tipo) {
  const t = $('#toast');
  t.textContent = msg;
  t.className = 'toast visible' + (tipo === 'error' ? ' error' : '');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.className = 'toast'; }, 3500);
}

// ---------- Estado ----------
const estado = { registros: [], cargando: true, editando: null, filtro: 'todos', q: '' };

function ordenar() {
  const clave = r => r.created_date || r.fecha || '';
  estado.registros.sort((a, b) => clave(b).localeCompare(clave(a)));
}

// Los vuelos eliminados quedan en la base marcados con deleted_at para que el borrado
// llegue a los otros dispositivos; en pantalla no se muestran.
async function recargarDesdeDB() {
  estado.registros = (await DB.todos()).filter(r => !r.deleted_at);
  ordenar();
  actualizarSugerencias();
  render();
}

// Avisa a la sincronización que hay cambios locales para subir.
function avisarCambio() {
  if (typeof Sync !== 'undefined') Sync.programar();
}

// ---------- Búsqueda ----------
function terminos() {
  return norm(estado.q).split(/\s+/).filter(Boolean);
}

function camposActivos() {
  return estado.filtro === 'todos' ? CAMPOS_FORM : [estado.filtro];
}

function valorBuscable(r, key) {
  if (key === 'fecha') return `${fechaAR(r.fecha)} ${r.fecha || ''}`;
  return vacio(r[key]) ? '' : String(r[key]);
}

function filtrados() {
  const ts = terminos();
  if (!ts.length) return estado.registros;
  const campos = camposActivos();
  return estado.registros.filter(r => {
    const textos = campos.map(k => norm(valorBuscable(r, k)));
    return ts.every(t => textos.some(x => x.includes(t)));
  });
}

// Resalta los términos buscados ignorando mayúsculas y acentos.
function resaltar(texto, ts) {
  texto = String(texto);
  if (!ts.length) return esc(texto);
  let normalizado = '';
  const mapa = [];
  for (let i = 0; i < texto.length; i++) {
    const c = norm(texto[i]);
    for (let k = 0; k < c.length; k++) { normalizado += c[k]; mapa.push(i); }
  }
  const marcado = new Array(texto.length).fill(false);
  for (const t of ts) {
    let p = 0;
    while ((p = normalizado.indexOf(t, p)) !== -1) {
      for (let k = p; k < p + t.length; k++) marcado[mapa[k]] = true;
      p += t.length;
    }
  }
  let out = '';
  let abierto = false;
  for (let i = 0; i < texto.length; i++) {
    if (marcado[i] !== abierto) { out += marcado[i] ? '<mark>' : '</mark>'; abierto = marcado[i]; }
    out += esc(texto[i]);
  }
  return abierto ? out + '</mark>' : out;
}

function marcar(texto, key) {
  return camposActivos().includes(key) ? resaltar(texto, terminos()) : esc(texto);
}

// ---------- Historial ----------
function tarjeta(r) {
  const editando = estado.editando && estado.editando.id === r.id;
  const items = CAMPOS_TARJETA.map(c =>
    `<div${c.ancho ? ' class="ancho"' : ''}><dt>${c.label}</dt><dd>${vacio(r[c.key]) ? '-' : marcar(r[c.key], c.key)}</dd></div>`).join('');
  const pendiente = typeof Sync !== 'undefined' && Sync.activo() && Sync.pendiente(r)
    ? `<span class="pend" title="Todavía no se subió a la nube">${icono('cloud-upload')}Pendiente</span>` : '';
  return `<article class="reg${editando ? ' reg-editando' : ''}" data-id="${esc(r.id)}">
    <div class="reg-head">
      <div class="reg-titulo">
        <h3>Vuelo N° ${marcar(r.numero_vuelo || '-', 'numero_vuelo')}</h3>
        <p class="reg-fecha">${icono('calendar')}<span>${marcar(fechaAR(r.fecha), 'fecha')}</span>${pendiente}</p>
      </div>
      <div class="reg-acciones">
        <button type="button" class="btn btn-outline btn-sm" data-accion="editar">${icono('pencil')}Editar</button>
        <button type="button" class="btn btn-outline btn-sm" data-accion="pdf">${icono('file-down')}PDF</button>
        <button type="button" class="btn btn-ghost btn-sm btn-borrar" data-accion="eliminar" title="Eliminar" aria-label="Eliminar vuelo ${esc(r.numero_vuelo || '')}">${icono('trash')}</button>
      </div>
    </div>
    <dl>${items}</dl>
  </article>`;
}

function render() {
  const lista = filtrados();
  const total = estado.registros.length;
  const hayFiltro = terminos().length > 0;

  $('#hist-count').textContent = hayFiltro
    ? `${lista.length} de ${total} registro(s)`
    : `${total} registro(s) guardado(s)`;
  $('#btn-pdf-todos').disabled = estado.cargando || lista.length === 0;
  $('#pdf-todos-label').textContent = hayFiltro && lista.length ? `Descargar PDF (${lista.length})` : 'Descargar PDF';

  const { total: hectareas, sinDato } = sumarHectareas(lista);
  $('#total-ha').hidden = estado.cargando || !lista.length;
  $('#total-ha-label').textContent = hayFiltro ? `Superficie de estos ${lista.length} vuelo(s)` : 'Superficie total';
  $('#total-ha-valor').textContent = `${hectareas} ha`;
  $('#total-ha-nota').textContent = sinDato ? `${sinDato} vuelo(s) sin superficie cargada` : '';

  const cont = $('#lista');
  if (estado.cargando) {
    cont.innerHTML = '<div class="vacio"><div class="spinner"></div></div>';
  } else if (!total) {
    cont.innerHTML = `<div class="vacio">${icono('clipboard', 'ic ic-xl')}<p>Aún no hay registros guardados.</p></div>`;
  } else if (!lista.length) {
    cont.innerHTML = `<div class="vacio">${icono('search', 'ic ic-xl')}<p>No hay resultados para “${esc(estado.q.trim())}”.</p>
      <button type="button" class="btn btn-outline btn-sm" data-accion="limpiar">Limpiar búsqueda</button></div>`;
  } else {
    cont.innerHTML = `<div class="grid-reg">${lista.map(tarjeta).join('')}</div>`;
  }
}

function actualizarSugerencias() {
  for (const k of CAMPOS_SUGERIDOS) {
    const valores = [...new Set(estado.registros.map(r => String(r[k] || '').trim()).filter(Boolean))]
      .sort((a, b) => a.localeCompare(b, 'es'));
    $(`#dl-${k}`).innerHTML = valores.map(v => `<option value="${esc(v)}"></option>`).join('');
  }
}

function limpiarBusqueda() {
  const q = $('#q');
  q.value = '';
  estado.q = '';
  $('#btn-limpiar').hidden = true;
  render();
  q.focus();
}

// ---------- Formulario ----------
const form = $('#form');
const CLAVE_BORRADOR = 'registro-vuelos:borrador';

function llenarForm(r) {
  for (const k of CAMPOS_FORM) {
    const el = form.elements[k];
    el.value = vacio(r[k]) ? '' : String(r[k]);
    el.setCustomValidity('');
  }
  if (!form.elements.fecha.value) form.elements.fecha.value = hoyISO();
}

function leerBorrador() {
  try { return JSON.parse(localStorage.getItem(CLAVE_BORRADOR)); } catch { return null; }
}

function guardarBorrador() {
  if (estado.editando) return;
  const datos = {};
  let conDatos = false;
  for (const k of CAMPOS_FORM) {
    datos[k] = form.elements[k].value;
    if (k !== 'fecha' && datos[k].trim()) conDatos = true;
  }
  try {
    if (conDatos) localStorage.setItem(CLAVE_BORRADOR, JSON.stringify(datos));
    else localStorage.removeItem(CLAVE_BORRADOR);
  } catch { /* sin almacenamiento disponible */ }
}

function borrarBorrador() {
  try { localStorage.removeItem(CLAVE_BORRADOR); } catch { /* nada */ }
}

function entrarEdicion(r) {
  estado.editando = r;
  llenarForm(r);
  $('#form-titulo').textContent = `Editando vuelo N° ${r.numero_vuelo || '-'}`;
  $('#form-sub').textContent = 'Modificá los datos y guardá los cambios.';
  $('#btn-cancelar').hidden = false;
  $('#btn-guardar span').textContent = 'Guardar cambios';
  $('#card-form').classList.add('editando');
  render();
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

function salirEdicion() {
  estado.editando = null;
  llenarForm(leerBorrador() || {});
  $('#form-titulo').textContent = 'Nuevo registro de vuelo';
  $('#form-sub').textContent = 'Cargá los datos del vuelo y guardalos en el historial.';
  $('#btn-cancelar').hidden = true;
  $('#btn-guardar span').textContent = 'Guardar registro';
  $('#card-form').classList.remove('editando');
}

form.querySelectorAll('[data-decimal]').forEach(el => {
  el.addEventListener('input', () => {
    el.setCustomValidity(Number.isNaN(parseDecimal(el.value)) ? 'Ingresá un número (ej: 2,5)' : '');
  });
});

form.addEventListener('input', guardarBorrador);

form.addEventListener('submit', async e => {
  e.preventDefault();
  if (!form.reportValidity()) return;
  const datos = {};
  for (const k of CAMPOS_FORM) {
    const v = form.elements[k].value;
    datos[k] = CAMPOS_NUMERO.includes(k) ? parseDecimal(v) : v.trim();
  }
  const btn = $('#btn-guardar');
  btn.disabled = true;
  try {
    const ahora = new Date().toISOString();
    if (estado.editando) {
      const r = { ...estado.editando, ...datos, updated_date: ahora };
      await DB.guardar(r);
      estado.registros = estado.registros.map(x => (x.id === r.id ? r : x));
      toast(`Vuelo N° ${r.numero_vuelo} actualizado`);
    } else {
      const r = { id: nuevoId(), ...datos, created_date: ahora, updated_date: ahora };
      await DB.guardar(r);
      estado.registros.unshift(r);
      toast('Registro guardado en este dispositivo');
      pedirPersistencia();
    }
    borrarBorrador();
    salirEdicion();
    actualizarSugerencias();
    render();
    avisarCambio();
  } catch (err) {
    console.error(err);
    toast('No se pudo guardar el registro', 'error');
  } finally {
    btn.disabled = false;
  }
});

$('#btn-cancelar').addEventListener('click', () => { salirEdicion(); render(); });

// ---------- PDF (mismo formato que la app original) ----------
function texto(v) {
  return vacio(v) ? '-' : String(v);
}

function crearPdf(registros, titulo, detalle) {
  const { jsPDF } = window.jspdf;
  const doc = new jsPDF();
  const anchoPag = doc.internal.pageSize.getWidth();
  const altoPag = doc.internal.pageSize.getHeight();
  const ancho = anchoPag - 28;
  const columna = (ancho - 8) / 2;
  const anchoValor = columna - 34 - 4;
  let y = 20;

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(16);
  doc.setTextColor(20);
  doc.text(titulo, 14, y);
  y += 7;
  doc.setFontSize(10);
  doc.setFont('helvetica', 'normal');
  doc.setTextColor(100);
  const resumen = `Total de registros: ${registros.length}`;
  doc.text(registros.length > 1 ? `${resumen}  ·  Superficie total: ${sumarHectareas(registros).total} ha` : resumen, 14, y);
  if (detalle) {
    y += 5;
    doc.text(doc.splitTextToSize(detalle, ancho)[0], 14, y);
  }
  y += 9;

  registros.forEach(r => {
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(8.5);
    const lineas = CAMPOS_PDF.map(c => doc.splitTextToSize(texto(r[c.key]), anchoValor));
    const altos = lineas.map(l => l.length * 4.5 + 2.5);
    const sumar = lista => lista.reduce((s, a) => s + a, 0);
    const alto = 20 + Math.max(sumar(altos.slice(0, PDF_COLUMNA_IZQ)), sumar(altos.slice(PDF_COLUMNA_IZQ))) + 4;
    if (y + alto > altoPag - 14) { doc.addPage(); y = 14; }

    doc.setDrawColor(210);
    doc.setFillColor(248, 248, 248);
    doc.roundedRect(14, y, ancho, alto, 2, 2, 'FD');
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(12);
    doc.setTextColor(30);
    doc.text(`Vuelo N° ${r.numero_vuelo || '-'}`, 18, y + 7);
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(9);
    doc.setTextColor(110);
    doc.text(`Fecha: ${fechaAR(r.fecha)}`, 18, y + 13);
    doc.setDrawColor(225);
    doc.line(18, y + 16, 14 + ancho - 4, y + 16);

    let yIzq = y + 23;
    let yDer = y + 23;
    CAMPOS_PDF.forEach((c, i) => {
      const esIzq = i < PDF_COLUMNA_IZQ;
      const x = esIzq ? 18 : 14 + columna + 8 + 4;
      const yy = esIzq ? yIzq : yDer;
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(8.5);
      doc.setTextColor(90);
      doc.text(`${c.label}:`, x, yy);
      doc.setFont('helvetica', 'normal');
      doc.setTextColor(30);
      doc.text(lineas[i], x + 34, yy);
      if (esIzq) yIzq += altos[i]; else yDer += altos[i];
    });
    y += alto + 5;
  });
  return doc;
}

// En iPhone se abre el menú Compartir (Guardar en Archivos, WhatsApp, Mail…); en el resto se descarga.
async function entregarArchivo(blob, nombre) {
  if (esIOS && navigator.canShare) {
    const archivo = new File([blob], nombre, { type: blob.type });
    if (navigator.canShare({ files: [archivo] })) {
      try {
        await navigator.share({ files: [archivo], title: nombre });
        return;
      } catch (err) {
        if (err.name === 'AbortError') return;
      }
    }
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = nombre;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

function descargarPdf(registros, titulo, nombre, detalle) {
  if (!window.jspdf) {
    toast('Falta el generador de PDF: abrí la app una vez con internet.', 'error');
    return;
  }
  try {
    const doc = crearPdf(registros, titulo, detalle);
    entregarArchivo(doc.output('blob'), nombre);
  } catch (err) {
    console.error(err);
    toast('No se pudo generar el PDF', 'error');
  }
}

$('#btn-pdf-todos').addEventListener('click', () => {
  const lista = filtrados();
  let detalle = null;
  if (terminos().length) {
    const etiqueta = $('#filtro').selectedOptions[0].textContent;
    detalle = `Filtro: ${etiqueta} contiene "${estado.q.trim()}"`;
  }
  descargarPdf(lista, 'Historial de Registros de Vuelo', 'historial-registros-vuelo.pdf', detalle);
});

// ---------- Acciones de cada tarjeta ----------
async function eliminar(r) {
  if (!confirm(`¿Eliminar el vuelo N° ${r.numero_vuelo || '-'}? Esta acción no se puede deshacer.`)) return;
  try {
    const ahora = new Date().toISOString();
    await DB.guardar({ ...r, deleted_at: ahora, updated_date: ahora });
    estado.registros = estado.registros.filter(x => x.id !== r.id);
    if (estado.editando && estado.editando.id === r.id) salirEdicion();
    actualizarSugerencias();
    render();
    toast('Registro eliminado');
    avisarCambio();
  } catch (err) {
    console.error(err);
    toast('No se pudo eliminar el registro', 'error');
  }
}

$('#lista').addEventListener('click', e => {
  const btn = e.target.closest('[data-accion]');
  if (!btn) return;
  if (btn.dataset.accion === 'limpiar') { limpiarBusqueda(); return; }
  const id = btn.closest('.reg')?.dataset.id;
  const r = estado.registros.find(x => x.id === id);
  if (!r) return;
  if (btn.dataset.accion === 'editar') entrarEdicion(r);
  else if (btn.dataset.accion === 'pdf') descargarPdf([r], 'Registro de Vuelo', `registro-vuelo-${nombreArchivo(r.numero_vuelo || r.id)}.pdf`);
  else if (btn.dataset.accion === 'eliminar') eliminar(r);
});

// ---------- Buscador ----------
$('#q').addEventListener('input', e => {
  estado.q = e.target.value;
  $('#btn-limpiar').hidden = !estado.q;
  render();
});

$('#filtro').addEventListener('change', e => {
  estado.filtro = e.target.value;
  const q = $('#q');
  q.placeholder = PLACEHOLDER_BUSQUEDA[estado.filtro];
  if (CAMPOS_SUGERIDOS.includes(estado.filtro)) q.setAttribute('list', `dl-${estado.filtro}`);
  else q.removeAttribute('list');
  render();
});

$('#btn-limpiar').addEventListener('click', limpiarBusqueda);

// ---------- Respaldo ----------
function limpiarRegistro(x) {
  const r = { id: vacio(x.id) ? nuevoId() : String(x.id) };
  for (const k of CAMPOS_FORM) {
    if (CAMPOS_NUMERO.includes(k)) {
      const n = parseDecimal(x[k]);
      r[k] = Number.isNaN(n) ? null : n;
    } else {
      r[k] = vacio(x[k]) ? '' : String(x[k]);
    }
  }
  r.created_date = x.created_date || x.updated_date || new Date().toISOString();
  r.updated_date = x.updated_date || r.created_date;
  return r;
}

function exportar() {
  if (!estado.registros.length) { toast('No hay registros para exportar', 'error'); return; }
  const registros = estado.registros.map(({ _subido, ...r }) => r);
  const datos = { app: 'registro-vuelos', version: 1, exportado: new Date().toISOString(), registros };
  const blob = new Blob([JSON.stringify(datos, null, 2)], { type: 'application/json' });
  entregarArchivo(blob, `respaldo-vuelos-${hoyISO()}.json`);
}

// Vuelos de este dispositivo que se editaron después de hacer el respaldo y quedaron distintos.
function editadosDespues(importados) {
  const locales = new Map(estado.registros.map(r => [r.id, r]));
  return importados.filter(r => {
    const local = locales.get(r.id);
    return local && Date.parse(local.updated_date) > Date.parse(r.updated_date)
      && CAMPOS_FORM.some(k => (local[k] ?? '') !== (r[k] ?? ''));
  });
}

for (const id of ['#btn-exportar', '#btn-exportar-hist']) $(id).addEventListener('click', exportar);
for (const id of ['#btn-importar', '#btn-importar-hist']) $(id).addEventListener('click', () => $('#archivo-importar').click());

$('#archivo-importar').addEventListener('change', async e => {
  const archivo = e.target.files[0];
  e.target.value = '';
  if (!archivo) return;
  let json;
  try { json = JSON.parse(await archivo.text()); } catch {
    toast('El archivo no es un respaldo válido', 'error');
    return;
  }
  const lista = Array.isArray(json) ? json : Array.isArray(json && json.registros) ? json.registros : [];
  // Los respaldos anteriores a la v4 no traen Cliente: se conserva el que ya esté cargado acá.
  const clientes = new Map(estado.registros.map(r => [r.id, r.cliente]));
  let limpios = lista
    .filter(x => x && typeof x === 'object' && (x.numero_vuelo || x.campo))
    .map(x => limpiarRegistro('cliente' in x ? x : { ...x, cliente: clientes.get(String(x.id)) }));
  if (!limpios.length) { toast('No se encontraron registros en el archivo', 'error'); return; }
  const conflictos = editadosDespues(limpios);
  if (conflictos.length && !confirm(`${conflictos.length} vuelo(s) de este dispositivo se editaron después de hacer el respaldo.\n\n`
    + 'Aceptar: reemplazarlos por los del archivo.\nCancelar: conservar los de este dispositivo. El resto se importa igual.')) {
    limpios = limpios.filter(r => !conflictos.includes(r));
    if (!limpios.length) { toast('No se cambió nada: se conservaron los de este dispositivo'); return; }
  }
  // Lo importado pasa a ser la versión más nueva, así también reemplaza a la de la nube.
  const ahora = new Date().toISOString();
  limpios.forEach(r => { r.updated_date = ahora; });
  try {
    const existentes = new Set(estado.registros.map(r => r.id));
    const nuevos = limpios.filter(r => !existentes.has(r.id)).length;
    await DB.guardarVarios(limpios);
    await recargarDesdeDB();
    $('#dlg-respaldo').close();
    toast(`${limpios.length} registro(s) importado(s) · ${nuevos} nuevo(s)`);
    pedirPersistencia();
    avisarCambio();
  } catch (err) {
    console.error(err);
    toast('No se pudo importar el respaldo', 'error');
  }
});

// ---------- Diálogos ----------
document.querySelectorAll('dialog').forEach(dlg => {
  dlg.addEventListener('click', e => {
    if (e.target === dlg || e.target.closest('[data-cerrar]')) dlg.close();
  });
});

$('#btn-respaldo').addEventListener('click', () => {
  const n = estado.registros.length;
  $('#respaldo-count').textContent = `${n} registro${n === 1 ? '' : 's'}`;
  $('#dlg-respaldo').showModal();
});

// ---------- Instalación y modo sin conexión ----------
let promptInstalacion = null;
const btnInstalar = $('#btn-instalar');
btnInstalar.hidden = esStandalone();
$('#instalar-ios').hidden = !esIOS;
$('#instalar-otros').hidden = esIOS;

window.addEventListener('beforeinstallprompt', e => {
  e.preventDefault();
  promptInstalacion = e;
  btnInstalar.hidden = false;
});

window.addEventListener('appinstalled', () => {
  btnInstalar.hidden = true;
  toast('App instalada');
});

btnInstalar.addEventListener('click', async () => {
  if (promptInstalacion) {
    promptInstalacion.prompt();
    const { outcome } = await promptInstalacion.userChoice;
    promptInstalacion = null;
    if (outcome === 'accepted') btnInstalar.hidden = true;
    return;
  }
  $('#dlg-instalar').showModal();
});

// Pide al navegador que no borre los datos si el dispositivo se queda sin espacio.
function pedirPersistencia() {
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
}

// ---------- Inicio ----------
async function iniciar() {
  llenarForm(leerBorrador() || {});
  render();
  estado.cargando = false;
  try {
    await recargarDesdeDB();
  } catch (err) {
    console.error(err);
    render();
    toast('No se pudo abrir la base de datos del dispositivo', 'error');
  }
  if (typeof Sync !== 'undefined') Sync.iniciar();
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('sw.js').catch(err => console.warn('Service worker:', err));
  }
}

iniciar();
