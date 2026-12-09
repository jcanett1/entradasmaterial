-- Recontar un bloque completo (rack/locaciones) de un contador desde la
-- pestaña "Asignar contadores". Las locaciones vuelven a "pendiente" y las
-- partidas ya contadas regresan a la lista del mismo contador como recuento,
-- conservando quién contó y cuándo en last_counted_by / last_counted_at.

CREATE OR REPLACE FUNCTION public.physical_audit_request_block_recount(
  p_assignment_id bigint
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_user_id uuid := auth.uid();
  v_role text;
  v_assignment public.physical_audit_rack_assignments%ROWTYPE;
  v_audit_status text;
  v_items integer := 0;
  v_locations integer := 0;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'Debes iniciar sesión para solicitar un recuento.';
  END IF;

  SELECT rol::text
  INTO v_role
  FROM public.usuarioalmacen
  WHERE user_id::text = v_user_id::text
    AND activo = true
  LIMIT 1;

  IF v_role IS NULL OR v_role NOT IN ('admin', 'supervisor') THEN
    RAISE EXCEPTION 'Solo un administrador o supervisor puede solicitar un recuento.';
  END IF;

  SELECT assignment.*
  INTO v_assignment
  FROM public.physical_audit_rack_assignments AS assignment
  WHERE assignment.id = p_assignment_id
  FOR UPDATE OF assignment;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'El bloque de locaciones no existe.';
  END IF;

  SELECT audit.status
  INTO v_audit_status
  FROM public.physical_audits AS audit
  WHERE audit.id = v_assignment.audit_id;

  IF v_audit_status NOT IN ('programada', 'en_progreso') THEN
    RAISE EXCEPTION 'Solo puedes recontar bloques de una auditoría programada o en progreso.';
  END IF;

  -- Partidas ya contadas: se guarda el último conteo y se limpian las
  -- cantidades para que el mismo contador las vuelva a capturar.
  UPDATE public.physical_audit_items AS item
  SET recount_requested = true,
      recount_requested_by = v_user_id::text,
      recount_requested_at = now(),
      last_counted_by = item.counted_by::text,
      last_counted_at = item.counted_at,
      found_qty = NULL,
      counted_by = NULL,
      counted_at = NULL
  FROM public.physical_audit_locations AS location
  WHERE location.id = item.audit_location_id
    AND location.assignment_id = p_assignment_id
    AND location.status <> 'omitida'
    AND item.found_qty IS NOT NULL;
  GET DIAGNOSTICS v_items = ROW_COUNT;

  -- Todas las locaciones del bloque regresan a pendiente para que el contador
  -- las vea de nuevo en su lista. Las omitidas se respetan.
  UPDATE public.physical_audit_locations AS location
  SET status = 'pendiente',
      completed_at = NULL,
      updated_at = now()
  WHERE location.assignment_id = p_assignment_id
    AND location.status <> 'omitida'
    AND location.status <> 'pendiente';
  GET DIAGNOSTICS v_locations = ROW_COUNT;

  RETURN jsonb_build_object(
    'assignment_id', p_assignment_id,
    'items', v_items,
    'locations', v_locations
  );
END;
$$;

REVOKE ALL ON FUNCTION public.physical_audit_request_block_recount(bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.physical_audit_request_block_recount(bigint) TO authenticated;
