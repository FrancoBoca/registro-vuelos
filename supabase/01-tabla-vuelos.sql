-- Registro de Vuelos · tabla y permisos para Supabase
-- Pegar completo en SQL Editor y tocar Run. Se puede volver a correr sin romper nada.

create table if not exists public.vuelos (
  id                   text primary key,
  user_id              uuid not null default auth.uid() references auth.users (id) on delete cascade,
  numero_vuelo         text not null default '',
  cliente              text not null default '',
  campo                text not null default '',
  maleza_objetivo      text not null default '',
  superficie_hectareas numeric,
  cultivo              text not null default '',
  dosis                text not null default '',
  volumen              numeric,
  dron                 text not null default '',
  clima                text not null default '',
  fecha                date,
  created_date         timestamptz not null default now(),
  updated_date         timestamptz not null default now(),
  deleted_at           timestamptz,
  server_updated_at    timestamptz not null default now()
);

-- Para tablas creadas antes de que existiera Cliente.
alter table public.vuelos add column if not exists cliente text not null default '';

create index if not exists vuelos_sync_idx on public.vuelos (user_id, server_updated_at);

-- Marca cada cambio con la hora del servidor (para saber qué bajar a los otros dispositivos)
-- y evita que una versión vieja de un vuelo pise una más nueva.
create or replace function public.vuelos_antes_de_guardar()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if tg_op = 'UPDATE' and new.updated_date < old.updated_date then
    return null;
  end if;
  new.server_updated_at := clock_timestamp();
  return new;
end;
$$;

drop trigger if exists vuelos_antes_de_guardar on public.vuelos;
create trigger vuelos_antes_de_guardar
  before insert or update on public.vuelos
  for each row execute function public.vuelos_antes_de_guardar();

-- Seguridad: cada usuario solo ve y modifica sus propios vuelos.
alter table public.vuelos enable row level security;

drop policy if exists "Ver mis vuelos" on public.vuelos;
create policy "Ver mis vuelos" on public.vuelos
  for select to authenticated
  using ((select auth.uid()) = user_id);

drop policy if exists "Crear mis vuelos" on public.vuelos;
create policy "Crear mis vuelos" on public.vuelos
  for insert to authenticated
  with check ((select auth.uid()) = user_id);

drop policy if exists "Editar mis vuelos" on public.vuelos;
create policy "Editar mis vuelos" on public.vuelos
  for update to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

-- Desde la app no se puede borrar nada de la nube: los borrados se marcan con deleted_at.
revoke all on public.vuelos from anon;
revoke delete, truncate on public.vuelos from authenticated;
grant select, insert, update on public.vuelos to authenticated;

-- Avisa a la API que la tabla cambió, para que la reconozca enseguida.
notify pgrst, 'reload schema';
