/* Sincronización con Supabase.
   La app sigue guardando todo primero en el dispositivo (IndexedDB). Este módulo sube los
   cambios pendientes y baja los de otros dispositivos cada vez que hay conexión.
   Un vuelo está pendiente mientras su updated_date no coincida con _subido (la última versión
   que el servidor confirmó). Si el mismo vuelo cambió en dos lados, gana la edición más nueva. */
'use strict';

const Sync = (() => {
  // Datos públicos del proyecto: la seguridad la dan los permisos (RLS) de la tabla.
  const URL_BASE = 'https://jwhstwalvzobdbbxeeig.supabase.co';
  const CLAVE_PUBLICA = 'sb_publishable_216iGpEm_-W2DaZCSAT-rg_55Ax5fol';

  const CLAVE_PROYECTO = 'registro-vuelos:proyecto';
  const CLAVE_SESION = 'registro-vuelos:sesion';
  const CLAVE_CURSOR = 'registro-vuelos:cursor';
  const CLAVE_ULTIMA = 'registro-vuelos:ultima-sync';
  const COLUMNAS_TEXTO = ['numero_vuelo', 'cliente', 'campo', 'maleza_objetivo', 'cultivo', 'dosis', 'dron', 'clima'];
  const COLUMNAS_NUMERO = ['superficie_hectareas', 'volumen'];
  const LOTE_SUBIDA = 200;
  const LOTE_BAJADA = 1000;
  const MARGEN_CURSOR_MS = 60 * 1000;
  const CADA_MS = 2 * 60 * 1000;

  let sesion = leer(CLAVE_SESION);
  let fase = 'inactivo'; // inactivo | sincronizando | ok | error | sin-red | vencida
  let ultimoError = '';
  let pendientes = 0;
  let enCurso = null;
  let repetir = false;
  let temporizador = null;

  // ---------- Almacenamiento local ----------
  function leer(clave) {
    try { return JSON.parse(localStorage.getItem(clave)); } catch { return null; }
  }
  function escribir(clave, valor) {
    try {
      if (valor == null) localStorage.removeItem(clave);
      else localStorage.setItem(clave, JSON.stringify(valor));
    } catch { /* sin almacenamiento disponible */ }
  }

  const pendiente = r => r._subido !== r.updated_date;
  const aISO = v => { const t = Date.parse(v); return Number.isNaN(t) ? null : new Date(t).toISOString(); };

  // ---------- Pedidos al servidor ----------
  async function pedir(ruta, opciones = {}) {
    const res = await fetch(URL_BASE + ruta, { ...opciones, headers: { apikey: CLAVE_PUBLICA, ...opciones.headers } });
    const texto = await res.text();
    let cuerpo = null;
    if (texto) { try { cuerpo = JSON.parse(texto); } catch { cuerpo = texto; } }
    if (!res.ok) {
      const err = new Error((cuerpo && (cuerpo.msg || cuerpo.message || cuerpo.error_description || cuerpo.error)) || `HTTP ${res.status}`);
      err.status = res.status;
      err.codigo = cuerpo && (cuerpo.error_code || cuerpo.code);
      throw err;
    }
    return cuerpo;
  }

  function guardarSesion(datos) {
    sesion = {
      access_token: datos.access_token,
      refresh_token: datos.refresh_token,
      expires_at: datos.expires_at || Math.floor(Date.now() / 1000) + (datos.expires_in || 3600),
      email: (datos.user && datos.user.email) || (sesion && sesion.email) || '',
      user_id: (datos.user && datos.user.id) || (sesion && sesion.user_id) || '',
    };
    escribir(CLAVE_SESION, sesion);
  }

  async function tokenVigente() {
    sesion = leer(CLAVE_SESION) || sesion; // otra pestaña pudo haberlo renovado
    if (!sesion) throw Object.assign(new Error('Sin sesión'), { status: 401 });
    if (sesion.expires_at - 60 > Date.now() / 1000) return sesion.access_token;
    try {
      const datos = await pedir('/auth/v1/token?grant_type=refresh_token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ refresh_token: sesion.refresh_token }),
      });
      guardarSesion(datos);
      return sesion.access_token;
    } catch (err) {
      if ([400, 401, 403].includes(err.status)) fase = 'vencida';
      throw err;
    }
  }

  async function rest(ruta, opciones = {}, reintentar = true) {
    const token = await tokenVigente();
    try {
      return await pedir('/rest/v1/' + ruta, {
        ...opciones,
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...opciones.headers },
      });
    } catch (err) {
      if (err.status === 401 && reintentar) {
        sesion.expires_at = 0;
        escribir(CLAVE_SESION, sesion);
        return rest(ruta, opciones, false);
      }
      throw err;
    }
  }

  // ---------- Conversión entre la base local y la tabla ----------
  function aFila(r) {
    const f = { id: String(r.id) };
    for (const c of COLUMNAS_TEXTO) f[c] = r[c] == null ? '' : String(r[c]);
    for (const c of COLUMNAS_NUMERO) f[c] = typeof r[c] === 'number' && Number.isFinite(r[c]) ? r[c] : null;
    f.fecha = /^\d{4}-\d{2}-\d{2}$/.test(r.fecha || '') ? r.fecha : null;
    f.updated_date = aISO(r.updated_date) || new Date().toISOString();
    f.created_date = aISO(r.created_date) || f.updated_date;
    f.deleted_at = r.deleted_at ? aISO(r.deleted_at) : null;
    return f;
  }

  function desdeFila(f) {
    const r = { id: f.id };
    for (const c of COLUMNAS_TEXTO) r[c] = f[c] == null ? '' : String(f[c]);
    for (const c of COLUMNAS_NUMERO) r[c] = f[c] == null ? null : Number(f[c]);
    r.fecha = f.fecha || '';
    r.created_date = aISO(f.created_date);
    r.updated_date = aISO(f.updated_date);
    r.deleted_at = f.deleted_at ? aISO(f.deleted_at) : null;
    r._subido = r.updated_date;
    return r;
  }

  // Qué hacer con un vuelo que llega del servidor: devuelve lo que se guarda, o null para no tocar el local.
  function decidir(local, remoto) {
    if (!local) return remoto;
    const tRemoto = Date.parse(remoto.updated_date);
    const tLocal = Date.parse(local.updated_date);
    if (pendiente(local)) return tRemoto > tLocal ? remoto : null;
    if (local._subido === remoto.updated_date && (local.deleted_at || null) === remoto.deleted_at) return null;
    return tRemoto >= tLocal ? remoto : null;
  }

  // ---------- Sincronización ----------
  async function subir() {
    const lista = (await DB.todos()).filter(pendiente);
    for (let i = 0; i < lista.length; i += LOTE_SUBIDA) {
      const lote = lista.slice(i, i + LOTE_SUBIDA);
      await rest('vuelos?on_conflict=id', {
        method: 'POST',
        headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
        body: JSON.stringify(lote.map(aFila)),
      });
      await DB.marcarSubidos(lote);
    }
    return lista.length;
  }

  async function bajar(completo) {
    const cursorGuardado = completo ? null : leer(CLAVE_CURSOR);
    // Se pide con un margen hacia atrás por si algún cambio se confirmó tarde en el servidor.
    let desde = cursorGuardado ? new Date(Date.parse(cursorGuardado) - MARGEN_CURSOR_MS).toISOString() : null;
    let cursor = cursorGuardado;
    let cambios = 0;
    for (;;) {
      let consulta = `vuelos?select=*&order=server_updated_at.asc&limit=${LOTE_BAJADA}`;
      if (desde) consulta += `&server_updated_at=gt.${encodeURIComponent(desde)}`;
      const filas = await rest(consulta, { method: 'GET' });
      if (!filas.length) break;
      cambios += await DB.fusionar(filas.map(desdeFila), decidir);
      const ultimo = filas[filas.length - 1].server_updated_at;
      if (!cursor || Date.parse(ultimo) >= Date.parse(cursor)) cursor = ultimo;
      escribir(CLAVE_CURSOR, cursor);
      if (filas.length < LOTE_BAJADA) break;
      desde = ultimo;
    }
    return cambios;
  }

  async function contarPendientes() {
    pendientes = sesion ? (await DB.todos()).filter(pendiente).length : 0;
    return pendientes;
  }

  function sincronizar({ completo = false } = {}) {
    if (!sesion) { actualizarUI(); return Promise.resolve(null); }
    if (enCurso) { repetir = true; return enCurso; }
    if (!navigator.onLine) { fase = fase === 'vencida' ? fase : 'sin-red'; actualizarUI(); return Promise.resolve(null); }
    clearTimeout(temporizador);
    enCurso = (async () => {
      if (fase !== 'vencida') fase = 'sincronizando';
      actualizarUI();
      let resultado = null;
      try {
        const subidos = await subir();
        const bajados = await bajar(completo);
        escribir(CLAVE_ULTIMA, new Date().toISOString());
        fase = 'ok';
        ultimoError = '';
        resultado = { subidos, bajados };
        if (subidos || bajados) await recargarDesdeDB();
      } catch (err) {
        console.warn('Sincronización:', err);
        // PGRST204: la tabla todavía no tiene una de las columnas que manda la app.
        ultimoError = err.codigo === 'PGRST204'
          ? 'A la tabla de Supabase le falta la columna Cliente. Corré supabase/01-tabla-vuelos.sql en el SQL Editor. Los vuelos siguen guardados en este dispositivo.'
          : err.message || String(err);
        if (fase !== 'vencida') fase = err.status ? 'error' : 'sin-red';
      } finally {
        enCurso = null;
        await contarPendientes();
        actualizarUI();
        if (repetir) { repetir = false; programar(300); }
      }
      return resultado;
    })();
    return enCurso;
  }

  // Después de cada cambio local: actualiza el contador ya y sincroniza en un momento.
  function programar(ms = 1500) {
    contarPendientes().then(actualizarUI);
    if (!sesion) return;
    clearTimeout(temporizador);
    temporizador = setTimeout(() => sincronizar(), ms);
  }

  // ---------- Sesión ----------
  async function iniciarSesion(email, password) {
    const datos = await pedir('/auth/v1/token?grant_type=password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    if (sesion && sesion.user_id && datos.user && sesion.user_id !== datos.user.id) escribir(CLAVE_CURSOR, null);
    guardarSesion(datos);
    fase = 'inactivo';
  }

  async function cerrarSesion() {
    const n = await contarPendientes();
    const aviso = n
      ? `Hay ${n} vuelo(s) sin subir. Quedan guardados en este dispositivo y se suben cuando vuelvas a iniciar sesión. ¿Cerrar sesión igual?`
      : '¿Cerrar sesión? Tus vuelos quedan en este dispositivo, pero dejan de sincronizarse.';
    if (!confirm(aviso)) return;
    const token = sesion && sesion.access_token;
    sesion = null;
    fase = 'inactivo';
    escribir(CLAVE_SESION, null);
    escribir(CLAVE_CURSOR, null);
    if (token && navigator.onLine) {
      pedir('/auth/v1/logout', { method: 'POST', headers: { Authorization: `Bearer ${token}` } }).catch(() => {});
    }
    $('#dlg-sync').close();
    await contarPendientes();
    actualizarUI();
    render();
    toast('Sesión cerrada');
  }

  // ---------- Interfaz ----------
  function haceCuanto(iso) {
    if (!iso) return 'Nunca';
    const seg = (Date.now() - Date.parse(iso)) / 1000;
    if (seg < 60) return 'Recién';
    if (seg < 3600) return `Hace ${Math.floor(seg / 60)} min`;
    if (seg < 86400) return `Hace ${Math.floor(seg / 3600)} h`;
    const d = new Date(iso);
    return `${d.toLocaleDateString('es-AR')} ${d.toLocaleTimeString('es-AR', { hour: '2-digit', minute: '2-digit' })}`;
  }

  function vistaActual() {
    const online = navigator.onLine;
    if (!sesion) {
      return online
        ? { icono: 'cloud-off', texto: 'Conectar', clase: '', titulo: 'Nube: iniciar sesión' }
        : { icono: 'wifi-off', texto: 'Sin conexión', clase: 'aviso', titulo: 'Sin conexión: los vuelos se guardan en este dispositivo' };
    }
    if (fase === 'vencida') return { icono: 'alert', texto: 'Reconectar', clase: 'falla', titulo: 'La sesión venció: volvé a iniciar sesión' };
    if (fase === 'sincronizando') return { icono: 'refresh', texto: 'Sincronizando…', clase: 'girando', titulo: 'Sincronizando' };
    if (!online || fase === 'sin-red') return { icono: 'wifi-off', texto: 'Sin conexión', clase: 'aviso', titulo: 'Sin conexión: se sube cuando vuelva internet' };
    if (fase === 'error') return { icono: 'alert', texto: 'Error', clase: 'falla', titulo: 'No se pudo sincronizar' };
    if (pendientes) return { icono: 'cloud-upload', texto: 'Pendientes', clase: 'aviso', titulo: `${pendientes} vuelo(s) sin subir` };
    return { icono: 'cloud-check', texto: 'Sincronizado', clase: 'ok', titulo: 'Todo sincronizado' };
  }

  function textoEstado() {
    if (fase === 'vencida') return 'La sesión venció. Volvé a iniciar sesión.';
    if (fase === 'sincronizando') return 'Sincronizando…';
    if (!navigator.onLine || fase === 'sin-red') return 'Sin conexión';
    if (fase === 'error') return 'Error al sincronizar';
    if (pendientes) return 'Hay vuelos sin subir';
    if (fase === 'ok') return 'Todo sincronizado';
    return 'Esperando sincronización';
  }

  function actualizarUI() {
    const btn = $('#btn-sync');
    if (!btn) return;
    const v = vistaActual();
    btn.className = `btn btn-outline btn-sm sync ${v.clase}`.trim();
    btn.title = v.titulo;
    btn.setAttribute('aria-label', v.titulo);
    btn.querySelector('use').setAttribute('href', `#i-${v.icono}`);
    btn.querySelector('.sync-txt').textContent = v.texto;
    const badge = btn.querySelector('.badge');
    badge.hidden = !(sesion && pendientes);
    badge.textContent = pendientes;

    if ($('#dlg-sync').open) {
      $('#sync-cuenta').textContent = sesion ? sesion.email : '-';
      $('#sync-estado').textContent = textoEstado();
      $('#sync-pendientes').textContent = pendientes;
      $('#sync-ultima').textContent = haceCuanto(leer(CLAVE_ULTIMA));
      const detalle = $('#sync-detalle');
      detalle.hidden = !(fase === 'error' && ultimoError);
      detalle.textContent = `Detalle: ${ultimoError}`;
      $('#btn-sync-ahora').disabled = fase === 'sincronizando' || !navigator.onLine;
    }
  }

  function abrirLogin() {
    const error = $('#login-error');
    error.hidden = true;
    $('#login-email').value = (sesion && sesion.email) || (leer('registro-vuelos:ultimo-email') || '');
    $('#login-pass').value = '';
    $('#dlg-login').showModal();
  }

  function conectarInterfaz() {
    $('#btn-sync').addEventListener('click', () => {
      if (!sesion || fase === 'vencida') { abrirLogin(); return; }
      $('#dlg-sync').showModal();
      actualizarUI();
    });

    $('#btn-sync-ahora').addEventListener('click', async () => {
      const r = await sincronizar({ completo: true });
      if (r) toast(`Sincronizado · ${r.subidos} subido(s) · ${r.bajados} actualizado(s)`);
      else if (fase !== 'ok') toast('No se pudo sincronizar ahora', 'error');
    });

    $('#btn-logout').addEventListener('click', cerrarSesion);

    $('#form-login').addEventListener('submit', async e => {
      e.preventDefault();
      const error = $('#login-error');
      const btn = $('#btn-login');
      error.hidden = true;
      if (!navigator.onLine) {
        error.textContent = 'Necesitás internet para iniciar sesión.';
        error.hidden = false;
        return;
      }
      const email = $('#login-email').value.trim();
      btn.disabled = true;
      btn.textContent = 'Entrando…';
      try {
        await iniciarSesion(email, $('#login-pass').value);
        escribir('registro-vuelos:ultimo-email', email);
        $('#login-pass').value = '';
        $('#dlg-login').close();
        toast('Sesión iniciada · sincronizando…');
        await contarPendientes();
        const r = await sincronizar({ completo: true });
        if (r) toast(`Listo · ${r.subidos} subido(s) · ${r.bajados} descargado(s)`);
        render();
      } catch (err) {
        if (err.codigo === 'email_not_confirmed') error.textContent = 'El mail de la cuenta no está confirmado.';
        else if (err.codigo === 'invalid_credentials' || err.status === 400) error.textContent = 'Mail o contraseña incorrectos.';
        else if (!err.status) error.textContent = 'No se pudo conectar con el servidor. Revisá tu conexión.';
        else error.textContent = `No se pudo iniciar sesión (${err.message}).`;
        error.hidden = false;
      } finally {
        btn.disabled = false;
        btn.textContent = 'Iniciar sesión';
      }
    });

    window.addEventListener('online', () => { actualizarUI(); sincronizar(); });
    window.addEventListener('offline', actualizarUI);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') sincronizar();
    });
    setInterval(() => {
      if (document.visibilityState === 'visible') sincronizar();
      else actualizarUI();
    }, CADA_MS);
  }

  // Si la app pasó a usar otra base, la sesión y lo marcado como subido eran de la anterior:
  // se olvidan para que todos los vuelos de este dispositivo se suban a la nueva.
  async function revisarProyecto() {
    if (leer(CLAVE_PROYECTO) === URL_BASE) return;
    await DB.olvidarSubidas();
    sesion = null;
    for (const clave of [CLAVE_SESION, CLAVE_CURSOR, CLAVE_ULTIMA]) escribir(clave, null);
    escribir(CLAVE_PROYECTO, URL_BASE);
    await recargarDesdeDB();
  }

  async function iniciar() {
    conectarInterfaz();
    await revisarProyecto();
    await contarPendientes();
    actualizarUI();
    if (sesion) {
      render();
      sincronizar();
    }
  }

  return {
    iniciar,
    programar,
    sincronizar,
    activo: () => !!sesion,
    pendiente,
  };
})();
