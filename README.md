# Registro de Vuelos

Carga, historial con buscador y exportación a PDF de vuelos. Funciona sin internet y se instala en el celular.

**App:** https://francoboca.github.io/registro-vuelos/

## Instalar en el celular

- **Android (Chrome):** abrí el link → botón **Instalar** (o menú ⋮ → *Instalar app*).
- **iPhone (Safari):** abrí el link → **Compartir** → *Agregar a pantalla de inicio*. Usá la app siempre desde el ícono.

Abrila una vez con internet; después funciona sin conexión.

## Datos

Los vuelos se guardan primero en el dispositivo donde los cargás. Si iniciás sesión en la nube, además se sincronizan con Supabase; si la nube no anda, la app sigue funcionando igual.

Para tener una copia o pasarlos a otro dispositivo sin depender de la nube, usá **Historial → Exportar / Importar** (también están en **Respaldo**). Exportar genera un archivo `.json` con todos los vuelos. Al importar, los vuelos se suman a los que ya tenés, y si alguno se editó después de hacer el respaldo la app pregunta antes de reemplazarlo.

## Base de datos (Supabase)

Para usar una base nueva:

1. Crear el proyecto en Supabase y correr `supabase/01-tabla-vuelos.sql` en el SQL Editor (se puede volver a correr sin romper nada).
2. En **Authentication → Users**, crear el usuario con mail y contraseña.
3. Poner la URL y la clave pública (`sb_publishable_…`) del proyecto en `URL_BASE` y `CLAVE_PUBLICA`, en `sync.js`.

Al detectar que cambió la base, cada dispositivo cierra la sesión anterior y vuelve a subir todos sus vuelos.

## Actualizar la app

Al modificar archivos, subí `VERSION` en `sw.js` para que los celulares descarguen la versión nueva.
