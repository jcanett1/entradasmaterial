-- Permite agregar locaciones a una auditoría ya iniciada desde el botón
-- "Agregar racks a esta auditoría" sin duplicarlas si dos usuarios guardan
-- al mismo tiempo.

create unique index if not exists physical_audit_locations_audit_source_location_key
  on public.physical_audit_locations (audit_id, source, location_id);
