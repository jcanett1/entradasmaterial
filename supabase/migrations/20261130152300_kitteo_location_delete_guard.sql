-- Permitir borrar locaciones KITTEO solo si están disponibles y completamente vacías.
-- La tabla hija tenía ON DELETE CASCADE; se cambia a RESTRICT para que ninguna
-- eliminación de una locación borre números de parte asignados en cascada.
ALTER TABLE public.kitteo_location_items
  DROP CONSTRAINT IF EXISTS kitteo_location_items_location_fkey;

ALTER TABLE public.kitteo_location_items
  ADD CONSTRAINT kitteo_location_items_location_fkey
  FOREIGN KEY (location_id)
  REFERENCES public.kitteo_locations (id)
  ON DELETE RESTRICT;

CREATE OR REPLACE FUNCTION public.prevent_unsafe_kitteo_location_delete()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $function$
BEGIN
  IF OLD.status IS DISTINCT FROM 'disponible' THEN
    RAISE EXCEPTION 'Solo se puede eliminar la locación % cuando está disponible.', OLD.location_code
      USING ERRCODE = '23514';
  END IF;

  IF NULLIF(BTRIM(COALESCE(OLD.part_number, '')), '') IS NOT NULL THEN
    RAISE EXCEPTION 'No se puede eliminar la locación % porque tiene un número de parte asignado.', OLD.location_code
      USING ERRCODE = '23514';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.kitteo_location_items AS item
    WHERE item.location_id = OLD.id
  ) THEN
    RAISE EXCEPTION 'No se puede eliminar la locación % porque conserva números de parte asignados.', OLD.location_code
      USING ERRCODE = '23514';
  END IF;

  RETURN OLD;
END;
$function$;

DROP TRIGGER IF EXISTS trg_prevent_unsafe_kitteo_location_delete ON public.kitteo_locations;

CREATE TRIGGER trg_prevent_unsafe_kitteo_location_delete
  BEFORE DELETE ON public.kitteo_locations
  FOR EACH ROW
  EXECUTE FUNCTION public.prevent_unsafe_kitteo_location_delete();

-- La interfaz reserva la eliminación a administradores; mantener esa regla en RLS.
DROP POLICY IF EXISTS "Allow delete for authenticated users" ON public.kitteo_locations;

CREATE POLICY kitteo_locations_delete_admin_only
  ON public.kitteo_locations
  FOR DELETE
  TO authenticated
  USING (
    EXISTS (
      SELECT 1
      FROM public.usuarioalmacen AS ua
      WHERE ua.user_id = (SELECT auth.uid())
        AND ua.activo IS TRUE
        AND ua.rol = 'admin'
    )
  );
