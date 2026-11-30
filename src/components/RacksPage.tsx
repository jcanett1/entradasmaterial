import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { supabase } from '@/lib/supabase';
import { useAuth } from '@/contexts/AuthContext';
import { fetchTerminalExits } from '@/services/terminalExitService';
import { isBlockedByTerminalExit } from '@/lib/terminalExitState';
import { allowsFinalExit, allowsKitteoTransfer, getStoreLabel } from '@/lib/locationFlowPolicy';
import { downloadMasterPalletListPdf } from '@/lib/masterPalletListPdf';
import {
  MapPin, Package, CheckCircle2, Search, Loader2, X, Save,
  RefreshCw, LogOut, Unlock, Hash, Boxes, ClipboardList, Calendar,
  AlertTriangle, Plus, Layers, Archive, CheckSquare, Square, Printer,
} from 'lucide-react';

// Umbral visual de advertencia; no limita la selección ni el guardado.
const PART_NUMBER_WARNING_THRESHOLD = 8;

/* ── Tipos ── */
interface LocationItem {
  id: number;
  location_id: number;
  location_code: string;
  entry_id: number | null;
  part_number: string;
  po: string | null;
  qty: number;
  boxes: number;
  fifo_number: number | null;
  assigned_at: string;
}

/* Fila tal como se guarda en location_items; boxes es derivado y no es columna. */
type AssignmentRow = {
  id: number;
  location_id: number;
  location_code: string;
  entry_id: number | null;
  part_number: string;
  po: string | null;
  qty: number;
  fifo_number: number | null;
  assigned_at: string;
};

type SupabaseLocationItemRow = Omit<LocationItem, 'boxes'> & {
  entry?: { total_boxes: unknown } | null;
};

type RawLocationItem = Omit<LocationItem, 'boxes'> & {
  embedded_boxes: number | null;
};

interface Location {
  id: number;
  rack: string;
  location_code: string;
  description: string | null;
  status: 'disponible' | 'ocupado';
  entry_id: number | null;
  part_number: string | null;
  qty: number | null;
  po: string | null;
  assigned_at: string | null;
  items?: LocationItem[];
}

interface PartNumberGroup {
  key: string;
  partNumber: string;
  items: LocationItem[];
  count: number;
  totalQty: number;
  totalBoxes: number;
}

interface EntryOption {
  id: number;
  part_number: string;
  description: string | null;
  registered_at: string;
  total_units: number;
  total_boxes: number;
  po: string | null;
  fifo_number: number | null;
  selection_key: string;
  assigned_location: string | null;
}

/* El mismo número de parte ignora espacios y diferencias de mayúsculas/minúsculas. */
const normalizePartNumber = (partNumber: string | null | undefined) =>
  (partNumber ?? '')
    .normalize('NFKC')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/[‐‑‒–—−]/g, '-')
    .replace(/\s+/g, '')
    .toUpperCase();

const normalizeLocationCode = (locationCode: string | null | undefined) =>
  (locationCode ?? '').trim().toUpperCase();

const getEntrySelectionKey = (entryId: unknown, fifoNumber: unknown) => {
  const normalizedId = toNumberOrNull(entryId);
  const normalizedFifo = toNumberOrNull(fifoNumber);
  return `${normalizedId ?? entryId}:${normalizedFifo ?? 'none'}`;
};

const getPartPoFifoKey = (
  partNumber: string | null | undefined,
  po: string | null | undefined,
  fifoNumber: unknown,
) => `${normalizePartNumber(partNumber)}|${normalizePo(po)}|${toNumberOrNull(fifoNumber) ?? 'none'}`;

const isSameAssignment = (left: Pick<LocationItem, 'part_number' | 'po' | 'fifo_number'>, right: Pick<LocationItem, 'part_number' | 'po' | 'fifo_number'>) =>
  getPartPoFifoKey(left.part_number, left.po, left.fifo_number) === getPartPoFifoKey(right.part_number, right.po, right.fifo_number);

const normalizePo = (po: string | null | undefined) =>
  (po ?? '').normalize('NFKC').replace(/[\u200B-\u200D\uFEFF]/g, '').trim().toUpperCase();

const toNumberOrNull = (value: unknown): number | null => {
  if (value === null || value === undefined || value === '') return null;
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};

const ENTRY_QUERY_CHUNK_SIZE = 500;
type EntryBoxRow = { id: unknown; total_boxes: unknown };
type FifoLabelRow = { entry_id: unknown; fifo_number: unknown };

async function fetchEntryBoxesByIds(entryIds: number[]) {
  const uniqueEntryIds = [...new Set(entryIds)];
  const entriesData: EntryBoxRow[] = [];

  for (let index = 0; index < uniqueEntryIds.length; index += ENTRY_QUERY_CHUNK_SIZE) {
    const chunk = uniqueEntryIds.slice(index, index + ENTRY_QUERY_CHUNK_SIZE);
    const { data, error } = await supabase
      .from('entries')
      .select('id, total_boxes')
      .in('id', chunk);

    if (error) return { data: entriesData, error };
    entriesData.push(...((data ?? []) as EntryBoxRow[]));
  }

  return { data: entriesData, error: null };
}

async function fetchFifoLabelsByEntryIds(entryIds: number[]) {
  const uniqueEntryIds = [...new Set(entryIds)];
  const fifoData: FifoLabelRow[] = [];

  for (let index = 0; index < uniqueEntryIds.length; index += ENTRY_QUERY_CHUNK_SIZE) {
    const chunk = uniqueEntryIds.slice(index, index + ENTRY_QUERY_CHUNK_SIZE);
    const { data, error } = await supabase
      .from('fifo_labels')
      .select('entry_id, fifo_number')
      .in('entry_id', chunk)
      .order('fifo_number', { ascending: true });

    if (error) return { data: fifoData, error };
    fifoData.push(...((data ?? []) as FifoLabelRow[]));
  }

  return { data: fifoData, error: null };
}

const getUniquePartNumberSet = (partNumbers: string[]) =>
  new Set(partNumbers.map(normalizePartNumber).filter(Boolean));

const countUniquePartNumbers = (items: Array<Pick<LocationItem, 'part_number'>>) =>
  getUniquePartNumberSet(items.map(item => item.part_number)).size;

const groupLocationItems = (items: LocationItem[]): PartNumberGroup[] => {
  const groups = new Map<string, PartNumberGroup>();

  items.forEach(item => {
    const key = normalizePartNumber(item.part_number) || item.part_number.trim();
    const current = groups.get(key);

    if (current) {
      current.items.push(item);
      current.count += 1;
      current.totalQty += item.qty;
      current.totalBoxes += item.boxes;
      return;
    }

    groups.set(key, {
      key,
      partNumber: item.part_number,
      items: [item],
      count: 1,
      totalQty: item.qty,
      totalBoxes: item.boxes,
    });
  });

  return Array.from(groups.values());
};

const filterLocationGroups = (groups: PartNumberGroup[], searchTerm: string): PartNumberGroup[] => {
  const trimmedTerm = searchTerm.trim();
  if (!trimmedTerm) return groups;

  const normalizedPartTerm = normalizePartNumber(trimmedTerm);
  const normalizedFifoTerm = trimmedTerm
    .replace(/^(?:FIFO|F)\s*#?/i, '')
    .replace(/^#/, '')
    .trim();

  return groups.flatMap(group => {
    if (normalizePartNumber(group.partNumber).includes(normalizedPartTerm)) {
      return [group];
    }

    const matchingItems = normalizedFifoTerm
      ? group.items.filter(item => String(item.fifo_number ?? '').includes(normalizedFifoTerm))
      : [];
    if (matchingItems.length === 0) return [];

    return [{
      ...group,
      items: matchingItems,
      count: matchingItems.length,
      totalQty: matchingItems.reduce((sum, item) => sum + item.qty, 0),
      totalBoxes: matchingItems.reduce((sum, item) => sum + item.boxes, 0),
    }];
  });
};

// Orden histórico de los racks principales. Cualquier rack que exista además en
// la tabla locations (por ejemplo TIENDAS) se anexa automáticamente a la lista.
const MAIN_RACK_ORDER = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J', 'K', 'L'];

// Color de respaldo para racks definidos en base de datos sin estilo propio.
const DEFAULT_RACK_COLOR = { bg: 'bg-gray-50', border: 'border-gray-200', text: 'text-gray-700', badge: 'bg-gray-600' };

const RACK_COLORS: Record<string, { bg: string; border: string; text: string; badge: string }> = {
  A: { bg: 'bg-blue-50',    border: 'border-blue-200',    text: 'text-blue-700',    badge: 'bg-blue-600' },
  B: { bg: 'bg-indigo-50',  border: 'border-indigo-200',  text: 'text-indigo-700',  badge: 'bg-indigo-600' },
  C: { bg: 'bg-violet-50',  border: 'border-violet-200',  text: 'text-violet-700',  badge: 'bg-violet-600' },
  D: { bg: 'bg-emerald-50', border: 'border-emerald-200', text: 'text-emerald-700', badge: 'bg-emerald-600' },
  E: { bg: 'bg-teal-50',    border: 'border-teal-200',    text: 'text-teal-700',    badge: 'bg-teal-600' },
  F: { bg: 'bg-amber-50',   border: 'border-amber-200',   text: 'text-amber-700',   badge: 'bg-amber-500' },
  G: { bg: 'bg-rose-50',    border: 'border-rose-200',    text: 'text-rose-700',    badge: 'bg-rose-600' },
  H: { bg: 'bg-cyan-50',    border: 'border-cyan-200',    text: 'text-cyan-700',    badge: 'bg-cyan-600' },
  I: { bg: 'bg-fuchsia-50', border: 'border-fuchsia-200', text: 'text-fuchsia-700', badge: 'bg-fuchsia-600' },
  J: { bg: 'bg-lime-50',     border: 'border-lime-200',    text: 'text-lime-700',    badge: 'bg-lime-600' },
  K: { bg: 'bg-orange-50',  border: 'border-orange-200',  text: 'text-orange-700',  badge: 'bg-orange-600' },
  L: { bg: 'bg-sky-50',     border: 'border-sky-200',     text: 'text-sky-700',     badge: 'bg-sky-600' },
  TIENDAS: { bg: 'bg-pink-50', border: 'border-pink-200', text: 'text-pink-700', badge: 'bg-pink-600' },
};

/* ════════════════════════════════════════════════════
   COMPONENTE PRINCIPAL
════════════════════════════════════════════════════ */
interface RacksPageProps {
  onAssignmentsChange?: () => void | Promise<void>;
  onLocationsChange?: () => void;
}

export function RacksPage({ onAssignmentsChange, onLocationsChange }: RacksPageProps) {
  const { userProfile, loading: authLoading } = useAuth();
  const userDisplayName = userProfile?.nombre_completo || userProfile?.email || '';
  const [locations, setLocations] = useState<Location[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [selectedRack, setSelectedRack] = useState<string>('ALL');
  const [searchTerm, setSearchTerm] = useState('');
  const [createLocationOpen, setCreateLocationOpen] = useState(false);
  const [newLocationRack, setNewLocationRack] = useState('');
  const [newLocationCode, setNewLocationCode] = useState('');
  const [newLocationDescription, setNewLocationDescription] = useState('');
  const [createLocationError, setCreateLocationError] = useState<string | null>(null);
  const [savingNewLocation, setSavingNewLocation] = useState(false);

  // Modal asignar / agregar item
  const [assignModal, setAssignModal] = useState<Location | null>(null);
  const [entries, setEntries] = useState<EntryOption[]>([]);
  // La selección debe sobrevivir a cada actualización de la búsqueda.
  const [selectedEntryIds, setSelectedEntryIds] = useState<Set<string>>(new Set());
  const [selectedEntries, setSelectedEntries] = useState<EntryOption[]>([]);
  const [entrySearch, setEntrySearch] = useState('');
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [entriesLoadError, setEntriesLoadError] = useState<string | null>(null);
  const [locationsLoadError, setLocationsLoadError] = useState<string | null>(null);
  const fetchEntriesRequest = useRef(0);
  const fetchLocationsRequest = useRef(0);
  const entryBoxesCache = useRef(new Map<number, number>());

  // Modal detalle
  const [detailModal, setDetailModal] = useState<Location | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailLoadError, setDetailLoadError] = useState<string | null>(null);
  const [actionSaving, setActionSaving] = useState(false);
  const [selectedDetailItemIds, setSelectedDetailItemIds] = useState<Set<number>>(new Set());
  const [detailSearchTerm, setDetailSearchTerm] = useState('');
  const [masterPalletListGenerating, setMasterPalletListGenerating] = useState(false);
  const [masterPalletListError, setMasterPalletListError] = useState<string | null>(null);
  const [masterPalletListSelectionOpen, setMasterPalletListSelectionOpen] = useState(false);
  const [selectedMasterPalletPartKeys, setSelectedMasterPalletPartKeys] = useState<Set<string>>(new Set());

  // Racks disponibles: conserva el orden histórico A-L y agrega los que existan
  // en base de datos, para no volver a hardcodear una locación nueva.
  const racks = useMemo(() => {
    const fromData = Array.from(new Set(locations.map(loc => (loc.rack ?? '').trim()).filter(Boolean)));
    const extras = fromData
      .filter(rack => !MAIN_RACK_ORDER.includes(rack))
      .sort((a, b) => a.localeCompare(b, 'es', { numeric: true }));
    return ['ALL', ...MAIN_RACK_ORDER, ...extras];
  }, [locations]);

  /* ── Fetch ── */
  const hydrateLocationBoxes = useCallback(async (sourceLocations: Location[]) => {
    const entryIds = [...new Set(sourceLocations.flatMap(location => [
      toNumberOrNull(location.entry_id),
      ...(location.items ?? []).map(item => toNumberOrNull(item.entry_id)),
    ]).filter((id): id is number => id !== null))];
    if (entryIds.length === 0) return;

    const { data: entriesData, error: entriesError } = await fetchEntryBoxesByIds(entryIds);

    if (entriesError) {
      console.error('Error hidratando cajas para las tarjetas:', entriesError);
      setLocationsLoadError(`No se pudieron actualizar las cajas de las tarjetas: ${entriesError.message}`);
      return;
    }

    const boxesByEntryId: Record<number, number> = {};
    (entriesData ?? []).forEach((entry: { id: unknown; total_boxes: unknown }) => {
      const entryId = toNumberOrNull(entry.id);
      const totalBoxes = toNumberOrNull(entry.total_boxes);
      if (entryId !== null && totalBoxes !== null) boxesByEntryId[entryId] = totalBoxes;
    });

    setLocations(previousLocations => previousLocations.map(location => ({
      ...location,
      items: (location.items ?? []).map(item => {
        const entryId = toNumberOrNull(item.entry_id);
        return {
          ...item,
          entry_id: entryId,
          boxes: entryId !== null ? (boxesByEntryId[entryId] ?? item.boxes) : item.boxes,
        };
      }),
    })));
  }, []);

  const fetchLocations = useCallback(async () => {
    const requestId = ++fetchLocationsRequest.current;
    setRefreshing(true);
    setLocationsLoadError(null);

    try {
      const { data: locsData, error: locationsError } = await supabase
        .from('locations')
        .select('*')
        .order('rack', { ascending: true })
        .order('location_code', { ascending: true });

      if (locationsError) {
        throw new Error(`No se pudieron cargar las locaciones: ${locationsError.message}`);
      }

      const locs: Location[] = ((locsData as Location[]) ?? []).map(loc => ({
        ...loc,
        id: toNumberOrNull(loc.id) ?? loc.id,
        entry_id: toNumberOrNull(loc.entry_id),
      }));

      const pageSize = 1000;
      let itemsData: unknown[] = [];
      let itemsError: { message: string } | null = null;

      for (let from = 0; ; from += pageSize) {
        const page = await supabase
          .from('location_items')
          .select('*, entry:entries!location_items_entry_id_fkey(total_boxes)')
          .order('assigned_at', { ascending: true })
          .range(from, from + pageSize - 1);
        if (page.error) {
          itemsError = page.error;
          break;
        }
        itemsData.push(...(page.data ?? []));
        if ((page.data ?? []).length < pageSize) break;
      }

      if (itemsError) {
        console.warn('No se pudo cargar la relación entries junto con location_items; se usará la lectura básica:', itemsError);
        itemsData = [];
        itemsError = null;
        for (let from = 0; ; from += pageSize) {
          const page = await supabase
            .from('location_items')
            .select('*')
            .order('assigned_at', { ascending: true })
            .range(from, from + pageSize - 1);
          if (page.error) {
            itemsError = page.error;
            break;
          }
          itemsData.push(...(page.data ?? []));
          if ((page.data ?? []).length < pageSize) break;
        }
      }

      if (itemsError) {
        console.error('Error cargando location_items:', itemsError);
        setLocationsLoadError(`Las asignaciones se guardan, pero no se pueden leer desde location_items: ${itemsError.message}`);
      }

      const rawItems: RawLocationItem[] = itemsError
        ? []
        : ((itemsData as SupabaseLocationItemRow[]) ?? []).map(item => {
            const { entry, ...itemFields } = item;
            return {
              ...itemFields,
              id: toNumberOrNull(item.id) ?? item.id,
              location_id: toNumberOrNull(item.location_id) ?? item.location_id,
              entry_id: toNumberOrNull(item.entry_id),
              embedded_boxes: toNumberOrNull(entry?.total_boxes),
            };
          });

      const entryIds = [...new Set([
        ...rawItems.map(item => item.entry_id),
        ...locs.map(location => toNumberOrNull(location.entry_id)),
      ].filter((id): id is number => id !== null))];
      const boxesMap: Record<number, number> = Object.fromEntries(entryBoxesCache.current.entries());
      const rawItemsMissingBoxes = rawItems.filter(item => item.embedded_boxes === null);
      rawItems.forEach(item => {
        if (item.entry_id !== null && item.embedded_boxes !== null) {
          boxesMap[item.entry_id] = item.embedded_boxes;
        }
      });

      const missingEntryIds = [...new Set([
        ...entryIds,
        ...rawItemsMissingBoxes
          .map(item => item.entry_id)
          .filter((id): id is number => id !== null),
      ])];
      if (missingEntryIds.length > 0) {
        const { data: entriesData, error: entriesError } = await fetchEntryBoxesByIds(missingEntryIds);

        if (entriesError) {
          console.warn('No se pudieron cargar las cajas de registros sin relación embebida:', entriesError);
          setLocationsLoadError(prev => prev
            ? `${prev} No se pudieron cargar las cajas desde entries: ${entriesError.message}`
            : `Las asignaciones se cargaron, pero no se pudieron cargar las cajas desde entries: ${entriesError.message}`);
        }

        (entriesData ?? []).forEach((entry: { id: unknown; total_boxes: unknown }) => {
          const entryId = toNumberOrNull(entry.id);
          const totalBoxes = toNumberOrNull(entry.total_boxes);
          if (entryId !== null && totalBoxes !== null) boxesMap[entryId] = totalBoxes;
        });
      }

      const items: LocationItem[] = rawItems.map(({ embedded_boxes: _embeddedBoxes, ...item }) => ({
        ...item,
        boxes: item.entry_id !== null ? (boxesMap[item.entry_id] ?? 0) : 0,
      }));

      const itemsByLocationId = new Map<number, LocationItem[]>();
      const itemsByLocationCode = new Map<string, LocationItem[]>();
      items.forEach(item => {
        const byId = itemsByLocationId.get(item.location_id) ?? [];
        byId.push(item);
        itemsByLocationId.set(item.location_id, byId);

        const code = normalizeLocationCode(item.location_code);
        if (code) {
          const byCode = itemsByLocationCode.get(code) ?? [];
          byCode.push(item);
          itemsByLocationCode.set(code, byCode);
        }
      });

      const locsWithItems = locs.map(loc => {
        const normalizedLocId = toNumberOrNull(loc.id);
        const code = normalizeLocationCode(loc.location_code);
        const relatedItems = normalizedLocId !== null
          ? (itemsByLocationId.get(normalizedLocId) ?? itemsByLocationCode.get(code) ?? [])
          : (itemsByLocationCode.get(code) ?? []);

        if (relatedItems.length > 0 || !loc.part_number) {
          return { ...loc, items: relatedItems };
        }

        // Respaldo para bases donde locations sí se actualiza pero location_items no es legible.
        const legacyEntryId = toNumberOrNull(loc.entry_id);
        return {
          ...loc,
          items: [{
            id: -(normalizedLocId ?? 0),
            location_id: normalizedLocId ?? 0,
            location_code: loc.location_code,
            entry_id: legacyEntryId,
            part_number: loc.part_number,
            po: loc.po,
            qty: loc.qty ?? 0,
            boxes: legacyEntryId !== null ? (boxesMap[legacyEntryId] ?? 0) : 0,
            fifo_number: null,
            assigned_at: loc.assigned_at ?? new Date(0).toISOString(),
          }],
        };
      });

      if (requestId === fetchLocationsRequest.current) {
        setLocations(locsWithItems);
      }
    } catch (error) {
      if (requestId === fetchLocationsRequest.current) {
        console.error('Error cargando racks y locaciones:', error);
        setLocationsLoadError(error instanceof Error ? error.message : 'No se pudieron cargar los racks.');
      }
    } finally {
      if (requestId === fetchLocationsRequest.current) {
        setLoading(false);
        setTimeout(() => setRefreshing(false), 500);
      }
    }
  }, []);

  const boxHydrationSignature = locations
    .map(location => `${location.id}:${(location.items ?? []).map(item => item.entry_id ?? '').join(',')}`)
    .join('|');
  const lastHydratedSignature = useRef('');

  useEffect(() => {
    if (authLoading || !userProfile || loading || !boxHydrationSignature) return;
    if (lastHydratedSignature.current === boxHydrationSignature) return;
    lastHydratedSignature.current = boxHydrationSignature;
    void hydrateLocationBoxes(locations);
  }, [authLoading, userProfile, loading, boxHydrationSignature, hydrateLocationBoxes, locations]);

  useEffect(() => {
    if (!authLoading && userProfile) fetchLocations();
  }, [authLoading, userProfile, fetchLocations]);

  const openLocationDetail = async (location: Location) => {
    setDetailLoadError(null);
    setDetailLoading(true);
    setSelectedDetailItemIds(new Set());
    setDetailSearchTerm('');
    setDetailModal(location);

    const items = location.items ?? [];
    const entryIds = [...new Set(
      items
        .map(item => toNumberOrNull(item.entry_id))
        .filter((id): id is number => id !== null),
    )];

    if (entryIds.length === 0) {
      setDetailLoading(false);
      return;
    }

    const [{ data: entriesData, error: entriesError }, { data: fifoData, error: fifoError }] = await Promise.all([
      fetchEntryBoxesByIds(entryIds),
      fetchFifoLabelsByEntryIds(entryIds),
    ]);

    if (entriesError) {
      console.error('Error actualizando cajas del detalle:', entriesError);
      setDetailLoadError(`No se pudieron actualizar las cajas desde entries: ${entriesError.message}`);
      setDetailLoading(false);
      return;
    }

    const boxesByEntryId: Record<number, number> = {};
    (entriesData ?? []).forEach((entry: { id: unknown; total_boxes: unknown }) => {
      const entryId = toNumberOrNull(entry.id);
      const totalBoxes = toNumberOrNull(entry.total_boxes);
      if (entryId !== null && totalBoxes !== null) boxesByEntryId[entryId] = totalBoxes;
    });

    if (fifoError) {
      console.warn('No se pudo actualizar el FIFO del detalle:', fifoError);
    }
    const fifoByEntryId = new Map<number, number>();
    (fifoData ?? []).forEach((label: { entry_id: unknown; fifo_number: unknown }) => {
      const entryId = toNumberOrNull(label.entry_id);
      const fifoNumber = toNumberOrNull(label.fifo_number);
      if (entryId !== null && fifoNumber !== null && !fifoByEntryId.has(entryId)) {
        fifoByEntryId.set(entryId, fifoNumber);
      }
    });

    const hydratedItems = items.map(item => {
      const entryId = toNumberOrNull(item.entry_id);
      return {
        ...item,
        entry_id: entryId,
        fifo_number: item.fifo_number ?? (entryId !== null ? (fifoByEntryId.get(entryId) ?? null) : null),
        boxes: entryId !== null ? (boxesByEntryId[entryId] ?? item.boxes) : item.boxes,
      };
    });

    const hydratedLocation = { ...location, items: hydratedItems };
    setLocations(previousLocations => previousLocations.map(previousLocation => (
      previousLocation.id === location.id ? hydratedLocation : previousLocation
    )));
    setDetailModal(hydratedLocation);
    setDetailLoading(false);
  };

  /* ── Fetch entries para el modal (oculta los bloqueados en cualquier locación) ── */
  const fetchEntries = useCallback(async (term: string) => {
    const requestId = ++fetchEntriesRequest.current;
    setEntriesLoadError(null);

    const pageSize = 1000;
    const loadAllPages = async <T,>(loadPage: (from: number, to: number) => Promise<{ data: T[] | null; error: { message: string } | null }>) => {
      const rows: T[] = [];
      let error: { message: string } | null = null;
      for (let from = 0; ; from += pageSize) {
        const result = await loadPage(from, from + pageSize - 1);
        if (result.error) {
          error = result.error;
          break;
        }
        rows.push(...(result.data ?? []));
        if ((result.data ?? []).length < pageSize) break;
      }
      return { data: rows, error };
    };
    const itemAssignmentRows: { entry_id: unknown; fifo_number: unknown; part_number: string | null; po: string | null; location_code?: string | null }[] = [];
    const legacyAssignmentRows: { entry_id: unknown; location_code?: string | null }[] = [];
    let itemsAssignmentError: { message: string } | null = null;
    let legacyAssignmentError: { message: string } | null = null;

    for (let from = 0; ; from += pageSize) {
      const { data, error } = await supabase
        .from('location_items')
        .select('entry_id, fifo_number, part_number, po, location_code')
        .range(from, from + pageSize - 1);
      if (error) {
        itemsAssignmentError = error;
        break;
      }
      itemAssignmentRows.push(...((data ?? []) as typeof itemAssignmentRows));
      if ((data ?? []).length < pageSize) break;
    }

    for (let from = 0; ; from += pageSize) {
      const { data, error } = await supabase
        .from('locations')
        .select('entry_id, location_code, part_number, po')
        .range(from, from + pageSize - 1);
      if (error) {
        legacyAssignmentError = error;
        break;
      }
      legacyAssignmentRows.push(...((data ?? []) as typeof legacyAssignmentRows));
      if ((data ?? []).length < pageSize) break;
    }

    const itemsAssignments = { data: itemAssignmentRows, error: itemsAssignmentError };
    const legacyAssignments = { data: legacyAssignmentRows, error: legacyAssignmentError };

    const [terminalExitsResult, transferesResult, kitteoItemsResult, kitteoLocationsResult] = await Promise.all([
      fetchTerminalExits(),
      loadAllPages<{ entry_id: unknown; location_code: string | null }>(async (from, to) => supabase
        .from('transferes')
        .select('entry_id, location_code')
        .range(from, to)),
      loadAllPages<{ entry_id: unknown; location_code: string | null }>(async (from, to) => supabase
        .from('kitteo_location_items')
        .select('entry_id, location_code')
        .range(from, to)),
      loadAllPages<{ entry_id: unknown; location_code: string | null }>(async (from, to) => supabase
        .from('kitteo_locations')
        .select('entry_id, location_code')
        .eq('status', 'ocupado')
        .not('entry_id', 'is', null)
        .range(from, to)),
    ]);

    const requiredErrors = [
      itemsAssignments.error && `location_items: ${itemsAssignments.error.message}`,
      legacyAssignments.error && `locations: ${legacyAssignments.error.message}`,
      terminalExitsResult.error && `salidas definitivas: ${terminalExitsResult.error.message}`,
      transferesResult.error && `transferencias: ${transferesResult.error.message}`,
      kitteoItemsResult.error && `artículos KITTEO: ${kitteoItemsResult.error.message}`,
      kitteoLocationsResult.error && `locaciones KITTEO: ${kitteoLocationsResult.error.message}`,
    ].filter((error): error is string => Boolean(error));
    if (requiredErrors.length > 0) {
      if (requestId !== fetchEntriesRequest.current) return;
      const message = requiredErrors.join(' | ');
      console.error('Error consultando fuentes requeridas para disponibilidad/asignaciones:', message);
      setEntries([]);
      setEntriesLoadError(`No se pudo verificar la disponibilidad: ${message}`);
      return;
    }

    // Inventario considera bloqueada toda la entrada cuando alguna de sus
    // asignaciones aparece en una locación, sin importar el FIFO seleccionado.
    // El modal debe aplicar el mismo criterio y no mostrar otros FIFO de esa entrada.
    const blockedEntryIds = new Set<number>();
    const unavailableEntryIds = new Set<number>();
    const assignedSelectionLocations = new Map<string, string>();
    const assignedPartPoFifoLocations = new Map<string, string>();
    ((itemsAssignments.data ?? []) as { entry_id: unknown; fifo_number: unknown; part_number: string | null; po: string | null; location_code?: string | null }[]).forEach(row => {
      const location = row.location_code || 'otra locación';
      const entryId = toNumberOrNull(row.entry_id);
      if (entryId !== null) {
        blockedEntryIds.add(entryId);
        assignedSelectionLocations.set(getEntrySelectionKey(entryId, row.fifo_number), location);
      }
      if (row.part_number && row.fifo_number !== null && row.fifo_number !== undefined) {
        assignedPartPoFifoLocations.set(getPartPoFifoKey(row.part_number, row.po, row.fifo_number), location);
      }
    });
    ((legacyAssignments.data ?? []) as { entry_id: unknown; location_code?: string | null; part_number?: string | null; po?: string | null }[]).forEach(row => {
      const entryId = toNumberOrNull(row.entry_id);
      if (entryId !== null) {
        blockedEntryIds.add(entryId);
        assignedSelectionLocations.set(getEntrySelectionKey(entryId, null), row.location_code || 'otra locación');
      }
    });
    const addUnavailableEntry = (entryId: unknown) => {
      const normalizedId = toNumberOrNull(entryId);
      if (normalizedId !== null) unavailableEntryIds.add(normalizedId);
    };
    transferesResult.data.forEach(row => addUnavailableEntry(row.entry_id));
    kitteoItemsResult.data.forEach(row => addUnavailableEntry(row.entry_id));
    kitteoLocationsResult.data.forEach(row => addUnavailableEntry(row.entry_id));

    const entriesData: Omit<EntryOption, 'fifo_number' | 'selection_key'>[] = [];
    let entriesError: { message: string } | null = null;

    for (let from = 0; ; from += pageSize) {
      let query = supabase
        .from('entries')
        .select('id, part_number, description, registered_at, total_units, total_boxes, po')
        .order('registered_at', { ascending: false });
      if (term.trim() && !/^\d+$/.test(term.trim())) {
        query = query.or(`part_number.ilike.%${term}%,description.ilike.%${term}%,po.ilike.%${term}%`);
      }

      const { data, error } = await query.range(from, from + pageSize - 1);
      if (error) {
        entriesError = error;
        break;
      }

      entriesData.push(...((data ?? []) as Omit<EntryOption, 'fifo_number' | 'selection_key'>[]));
      if ((data ?? []).length < pageSize) break;
    }

    if (entriesError) {
      if (requestId !== fetchEntriesRequest.current) return;
      console.error('Error consultando registros de inventario:', entriesError);
      setEntries([]);
      setEntriesLoadError(`No se pudieron cargar los números de parte: ${entriesError.message}`);
      return;
    }

    if (requestId !== fetchEntriesRequest.current) return;

    const normalizedEntries = entriesData
      .map(entry => ({ ...entry, id: toNumberOrNull(entry.id) ?? entry.id }));
    normalizedEntries.forEach(entry => {
      const totalBoxes = toNumberOrNull(entry.total_boxes);
      if (totalBoxes !== null) entryBoxesCache.current.set(entry.id, totalBoxes);
    });

    const entryIds = normalizedEntries.map(entry => entry.id);
    const { data: fifoData, error: fifoError } = entryIds.length > 0
      ? await fetchFifoLabelsByEntryIds(entryIds)
      : { data: [], error: null };
    if (fifoError) {
      console.warn('No se pudieron cargar los FIFO para el modal:', fifoError);
      setEntriesLoadError(`Los registros se cargaron, pero no se pudieron consultar los FIFO: ${fifoError.message}`);
    }

    const fifoByEntryId = new Map<number, Array<number | null>>();
    ((fifoData ?? []) as { entry_id: unknown; fifo_number: unknown }[]).forEach(row => {
      const entryId = toNumberOrNull(row.entry_id);
      if (entryId === null) return;
      const fifoNumber = toNumberOrNull(row.fifo_number);
      const current = fifoByEntryId.get(entryId) ?? [];
      current.push(fifoNumber);
      fifoByEntryId.set(entryId, current);
    });

    const options = normalizedEntries.flatMap(entry => {
      const fifoNumbers = fifoByEntryId.get(entry.id) ?? [null];
      return fifoNumbers.map(fifoNumber => {
        const selectionKey = getEntrySelectionKey(entry.id, fifoNumber);
        const assignedLocation = (entry.part_number && fifoNumber !== null
          ? assignedPartPoFifoLocations.get(getPartPoFifoKey(entry.part_number, entry.po, fifoNumber))
          : undefined)
          ?? assignedSelectionLocations.get(selectionKey)
          ?? null;
        return {
          ...entry,
          fifo_number: fifoNumber,
          selection_key: selectionKey,
          assigned_location: assignedLocation,
        };
      });
    });
    const terminalExitRows = terminalExitsResult.data;
    const searchValue = term.trim().toLowerCase();
    const availableEntries = options.filter(entry => {
      const matchesSearch = !searchValue
        || entry.part_number.toLowerCase().includes(searchValue)
        || (entry.description ?? '').toLowerCase().includes(searchValue)
        || (entry.po ?? '').toLowerCase().includes(searchValue)
        || String(entry.fifo_number ?? '').includes(searchValue);
      const hasHistoricalExit = terminalExitRows.some(exit => isBlockedByTerminalExit(entry, exit));
      // También cubre entradas asignadas con una fila heredada o con un FIFO
      // distinto al que se está mostrando en esta opción.
      return matchesSearch
        && !blockedEntryIds.has(entry.id)
        && !unavailableEntryIds.has(entry.id)
        && !hasHistoricalExit
        && !entry.assigned_location;
    });
    setEntries(availableEntries);
  }, []);

  useEffect(() => {
    if (assignModal) {
      setSaveError(null);
      setEntriesLoadError(null);
      fetchEntries('');
      setSelectedEntryIds(new Set());
      setSelectedEntries([]);
    }
  }, [assignModal, fetchEntries]);

  useEffect(() => {
    const t = setTimeout(() => { if (assignModal) fetchEntries(entrySearch); }, 250);
    return () => clearTimeout(t);
  }, [entrySearch, assignModal, fetchEntries]);

  const openCreateLocation = () => {
    setNewLocationRack(selectedRack === 'ALL' ? '' : selectedRack);
    setNewLocationCode('');
    setNewLocationDescription('');
    setCreateLocationError(null);
    setCreateLocationOpen(true);
  };

  const handleCreateLocation = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const rack = newLocationRack.trim().toUpperCase();
    const locationCode = normalizeLocationCode(newLocationCode);

    if (!rack || !locationCode) {
      setCreateLocationError('Indica el rack y el código de la locación.');
      return;
    }

    if (locations.some(location => normalizeLocationCode(location.location_code) === locationCode)) {
      setCreateLocationError(`El código ${locationCode} ya existe. Ingresa otro código de locación.`);
      return;
    }

    setSavingNewLocation(true);
    setCreateLocationError(null);

    try {
      const { data, error } = await supabase
        .from('locations')
        .insert({
          rack,
          location_code: locationCode,
          description: newLocationDescription.trim() || null,
        })
        .select('*')
        .single();

      if (error) {
        if (error.code === '23505') {
          setCreateLocationError(`El código ${locationCode} ya existe. Ingresa otro código de locación.`);
          return;
        }
        throw new Error(`No se pudo guardar la locación: ${error.message}`);
      }
      if (!data) throw new Error('No se recibió la locación creada desde la base de datos.');

      const createdLocation = { ...(data as Location), items: [] };
      setLocations(current => [...current, createdLocation].sort((left, right) => (
        left.rack.localeCompare(right.rack, 'es', { numeric: true })
        || left.location_code.localeCompare(right.location_code, 'es', { numeric: true })
      )));
      setSelectedRack(rack);
      setSearchTerm('');
      setCreateLocationOpen(false);
      onLocationsChange?.();
    } catch (error) {
      console.error('Error creando locación:', error);
      setCreateLocationError(error instanceof Error ? error.message : 'No se pudo guardar la locación.');
    } finally {
      setSavingNewLocation(false);
    }
  };

  /* ── Filtrar ── */
  const filtered = locations.filter((loc) => {
    const matchRack = selectedRack === 'ALL' || loc.rack === selectedRack;
    const term = searchTerm.toLowerCase();
    const itemsMatch = (loc.items ?? []).some(it =>
      it.part_number.toLowerCase().includes(term) ||
      (it.po ?? '').toLowerCase().includes(term)
    );
    const matchSearch = !term ||
      loc.location_code.toLowerCase().includes(term) ||
      (loc.part_number ?? '').toLowerCase().includes(term) ||
      (loc.po ?? '').toLowerCase().includes(term) ||
      itemsMatch;
    return matchRack && matchSearch;
  });

  const stats = {
    total: locations.length,
    disponible: locations.filter(l => (l.items?.length ?? 0) === 0).length,
    ocupado: locations.filter(l => (l.items?.length ?? 0) > 0).length,
  };

  /* ── Toggle selección de un entry ── */
  const toggleEntrySelection = (selectionKey: string) => {
    const selectedEntry = entries.find(entry => entry.selection_key === selectionKey)
      ?? selectedEntries.find(entry => entry.selection_key === selectionKey);
    if (!selectedEntry || selectedEntry.assigned_location) return;

    if (selectedEntryIds.has(selectionKey)) {
      setSelectedEntryIds(prev => {
        const next = new Set(prev);
        next.delete(selectionKey);
        return next;
      });
      setSelectedEntries(prev => prev.filter(entry => entry.selection_key !== selectionKey));
      return;
    }

    setSelectedEntryIds(prev => new Set([...prev, selectionKey]));
    setSelectedEntries(prev => [...prev.filter(entry => entry.selection_key !== selectionKey), selectedEntry]);
  };

  /* ── Asignar múltiples entries ── */
  const handleAssign = async () => {
    if (!assignModal || selectedEntries.length === 0) return;

    const currentItems = assignModal.items ?? [];
    const selectedEntriesList = selectedEntries;

    setSaving(true);
    setSaveError(null);

    try {
      const selectedEntryKeys = new Set(selectedEntriesList.map(entry => entry.selection_key));
      const selectedEntryIdSet = new Set(
        selectedEntriesList
          .map(entry => toNumberOrNull(entry.id))
          .filter((id): id is number => id !== null),
      );
      const [latestItemsAssignments, latestLegacyAssignments] = await Promise.all([
        supabase.from('location_items').select('entry_id, fifo_number, location_code, part_number, po'),
        supabase.from('locations').select('entry_id, location_code, part_number, po'),
      ]);

      if (latestItemsAssignments.error || latestLegacyAssignments.error) {
        const errors = [latestItemsAssignments.error, latestLegacyAssignments.error]
          .filter(Boolean)
          .map(error => error!.message)
          .join(' | ');
        throw new Error(`No se pudo validar si el material ya estaba asignado: ${errors}`);
      }

      const latestAssignments = [
        ...((latestItemsAssignments.data ?? []) as { entry_id: unknown; fifo_number: unknown; location_code: string | null; part_number?: string | null; po?: string | null }[]),
        ...((latestLegacyAssignments.data ?? []).map(item => ({ ...item, fifo_number: null })) as { entry_id: unknown; fifo_number: unknown; location_code: string | null; part_number?: string | null; po?: string | null }[]),
      ];
      const conflict = latestAssignments.find(item => {
        const entryId = toNumberOrNull(item.entry_id);
        const selectedEntry = selectedEntriesList.find(entry => {
          const hasCompleteAssignmentKey = Boolean(item.part_number && item.fifo_number !== null);
          const partPoFifoMatch = hasCompleteAssignmentKey
            && getPartPoFifoKey(item.part_number, item.po, item.fifo_number)
              === getPartPoFifoKey(entry.part_number, entry.po, entry.fifo_number);
          const exactKeyMatch = !hasCompleteAssignmentKey
            && selectedEntryKeys.has(getEntrySelectionKey(entry.id, item.fifo_number));
          const legacyMatch = item.fifo_number === null
            && entry.fifo_number === null
            && entryId !== null
            && toNumberOrNull(entry.id) === entryId;
          return partPoFifoMatch || exactKeyMatch || legacyMatch;
        });
        return Boolean(selectedEntry);
      });
      if (conflict) {
        throw new Error(
          `Uno de los registros seleccionados ya está asignado${conflict.location_code ? ` a ${conflict.location_code}` : ''}. Actualiza la lista e inténtalo nuevamente.`,
        );
      }

      selectedEntriesList.forEach(entry => {
        const entryId = toNumberOrNull(entry.id);
        const totalBoxes = toNumberOrNull(entry.total_boxes);
        if (entryId !== null && totalBoxes !== null) entryBoxesCache.current.set(entryId, totalBoxes);
      });

      const assignedAt = new Date().toISOString();
      const locationItems = [];

      for (const entry of selectedEntriesList) {
        locationItems.push({
          location_id: assignModal.id,
          location_code: assignModal.location_code,
          entry_id: entry.id,
          part_number: entry.part_number,
          po: entry.po,
          qty: entry.total_units,
          fifo_number: entry.fifo_number,
          assigned_at: assignedAt,
        });
      }

      // Insertar en lote evita dejar la locación a medias si se seleccionan varios registros.
      let { error: itemsError } = await supabase
        .from('location_items')
        .insert(locationItems);

      // Algunas bases antiguas fueron creadas antes de agregar fifo_number.
      // Como el FIFO es opcional, reintentamos sin esa columna si Supabase la desconoce.
      if (itemsError && /fifo_number|column .* does not exist/i.test(itemsError.message)) {
        const legacyItems = locationItems.map(({ fifo_number: _fifoNumber, ...item }) => item);
        const retry = await supabase.from('location_items').insert(legacyItems);
        itemsError = retry.error;
      }

      if (itemsError) {
        throw new Error(`No se pudo guardar la asignación: ${itemsError.message}`);
      }

      // Mantener los campos heredados de locations sincronizados con el primer item.
      if (currentItems.length === 0) {
        const firstEntry = selectedEntriesList[0];
        const { error: locationError } = await supabase
          .from('locations')
          .update({
            status: 'ocupado',
            entry_id: firstEntry.id,
            part_number: firstEntry.part_number,
            qty: firstEntry.total_units,
            po: firstEntry.po,
            assigned_at: assignedAt,
          })
          .eq('id', assignModal.id);

        if (locationError) {
          // Revertir solo los items creados en este intento para no duplicarlos al reintentar.
          await supabase
            .from('location_items')
            .delete()
            .eq('location_id', assignModal.id)
            .eq('assigned_at', assignedAt);
          throw new Error(`No se pudo actualizar la locación: ${locationError.message}`);
        }
      }

      setAssignModal(null);
      setSelectedEntryIds(new Set());
      setSelectedEntries([]);
      setEntrySearch('');
      await fetchLocations();
      await onAssignmentsChange?.();
    } catch (error) {
      console.error('Error asignando números de parte a la locación:', error);
      setSaveError(error instanceof Error ? error.message : 'No se pudo guardar la asignación. Intenta nuevamente.');
    } finally {
      setSaving(false);
    }
  };

  const deleteAssignmentRows = async (loc: Location, item: LocationItem) => {
    let query = supabase
      .from('location_items')
      .delete()
      .eq('location_id', loc.id)
      .eq('part_number', item.part_number);

    query = item.po === null ? query.is('po', null) : query.eq('po', item.po);
    query = item.fifo_number === null ? query.is('fifo_number', null) : query.eq('fifo_number', item.fifo_number);

    // Las filas antiguas pueden repetir la misma combinación con entry_id NULL.
    // La liberación debe quitar toda esa combinación solo dentro de esta locación,
    // pero conservarla intacta en cualquier otra locación.
    const { error } = await query;
    if (error) throw new Error(`No se pudo liberar la asignación: ${error.message}`);
  };

  const updateLocationAfterItemsChange = async (loc: Location, remaining: LocationItem[]) => {
    const updates = remaining.length === 0
      ? {
          status: 'disponible' as const,
          entry_id: null,
          part_number: null,
          qty: null,
          po: null,
          assigned_at: null,
        }
      : {
          status: 'ocupado' as const,
          entry_id: remaining[0].entry_id,
          part_number: remaining[0].part_number,
          qty: remaining[0].qty,
          po: remaining[0].po,
          assigned_at: remaining[0].assigned_at,
        };
    const { error } = await supabase.from('locations').update(updates).eq('id', loc.id);
    if (error) throw new Error(`No se pudo actualizar la locación: ${error.message}`);
  };

  const toggleDetailItemSelection = (itemId: number) => {
    setSelectedDetailItemIds(current => {
      const next = new Set(current);
      if (next.has(itemId)) next.delete(itemId);
      else next.add(itemId);
      return next;
    });
  };

  const getSelectedDetailItems = (loc: Location) =>
    (loc.items ?? []).filter(item => selectedDetailItemIds.has(item.id));

  const getUniqueSelectedAssignments = (items: LocationItem[]) =>
    items.filter((item, index) => items.findIndex(candidate => isSameAssignment(candidate, item)) === index);

  /* ── Liberar item individual ── */
  const handleReleaseItem = async (loc: Location, item: LocationItem) => {
    setActionSaving(true);
    try {
      await deleteAssignmentRows(loc, item);

      const remaining = (loc.items ?? []).filter(i => !isSameAssignment(i, item));
      if (remaining.length === 0) {
        const { error } = await supabase.from('locations').update({
          status: 'disponible',
          entry_id: null,
          part_number: null,
          qty: null,
          po: null,
          assigned_at: null,
        }).eq('id', loc.id);
        if (error) throw new Error(`No se pudo liberar la locación: ${error.message}`);
      } else {
        const first = remaining[0];
        const { error } = await supabase.from('locations').update({
          entry_id: first.entry_id,
          part_number: first.part_number,
          qty: first.qty,
          po: first.po,
        }).eq('id', loc.id);
        if (error) throw new Error(`No se pudo actualizar la locación: ${error.message}`);
      }

      setDetailModal(null);
      await fetchLocations();
      await onAssignmentsChange?.();
    } catch (error) {
      console.error('Error liberando asignación:', error);
      setLocationsLoadError(error instanceof Error ? error.message : 'No se pudo liberar la asignación.');
    } finally {
      setActionSaving(false);
    }
  };

  /* ── Salida KITTEO item individual ── */
  const handleExitItem = async (loc: Location, item: LocationItem) => {
    setActionSaving(true);
    try {
      const { error: transferError } = await supabase.from('transferes').insert([{
        part_number: item.part_number,
        description: null,
        qty: item.qty,
        boxes: item.boxes,
        po: item.po,
        location_code: loc.location_code,
        location_id: loc.id,
        entry_id: item.entry_id,
        destination: 'KITTEO',
        registered_by: userDisplayName || null,
      }]);
      if (transferError) throw new Error(`No se pudo registrar la salida: ${transferError.message}`);

      await deleteAssignmentRows(loc, item);

      const remaining = (loc.items ?? []).filter(i => !isSameAssignment(i, item));
      if (remaining.length === 0) {
        const { error } = await supabase.from('locations').update({
          status: 'disponible',
          entry_id: null,
          part_number: null,
          qty: null,
          po: null,
          assigned_at: null,
        }).eq('id', loc.id);
        if (error) throw new Error(`No se pudo liberar la locación: ${error.message}`);
      } else {
        const first = remaining[0];
        const { error } = await supabase.from('locations').update({
          entry_id: first.entry_id,
          part_number: first.part_number,
          qty: first.qty,
          po: first.po,
        }).eq('id', loc.id);
        if (error) throw new Error(`No se pudo actualizar la locación: ${error.message}`);
      }

      setDetailModal(null);
      await fetchLocations();
      await onAssignmentsChange?.();
    } catch (error) {
      console.error('Error registrando salida KITTEO:', error);
      setLocationsLoadError(error instanceof Error ? error.message : 'No se pudo registrar la salida.');
    } finally {
      setActionSaving(false);
    }
  };

  /* ── Salida definitiva (racks de tienda) ──
     Retira la partida de la locación y la registra directo en shipping_direct,
     sin crear fila en transferes: esas locaciones nunca van a transferencia ni
     a KITTEO. Si el alta de la salida falla, se restauran las filas retiradas,
     porque el historial registrado no se puede borrar (trigger de integridad). */
  const selectAssignmentRows = async (loc: Location, item: LocationItem): Promise<AssignmentRow[]> => {
    let query = supabase
      .from('location_items')
      .select('id, location_id, location_code, entry_id, part_number, po, qty, fifo_number, assigned_at')
      .eq('location_id', loc.id)
      .eq('part_number', item.part_number);

    query = item.po === null ? query.is('po', null) : query.eq('po', item.po);
    query = item.fifo_number === null ? query.is('fifo_number', null) : query.eq('fifo_number', item.fifo_number);

    const { data, error } = await query;
    if (error) throw new Error(`No se pudo leer la asignación: ${error.message}`);
    return (data as AssignmentRow[] | null) ?? [];
  };

  const handleFinalExitItems = async (loc: Location, items: LocationItem[]) => {
    if (items.length === 0) return;
    const storeLabel = getStoreLabel(loc.location_code);
    const storeSuffix = storeLabel ? ` (${storeLabel})` : '';
    if (!confirm(
      `¿Registrar SALIDA DEFINITIVA de ${items.length} registro(s) de ${loc.location_code}${storeSuffix}? `
      + 'El material sale del almacén y queda en el historial de Shipping Direct. '
      + 'Si fue un error, usa "Liberar" para devolverlo al inventario.',
    )) return;

    setActionSaving(true);
    try {
      const rowsById = new Map<number, AssignmentRow>();
      for (const item of items) {
        const rows = await selectAssignmentRows(loc, item);
        rows.forEach(row => rowsById.set(row.id, row));
      }
      const rowsToRemove = [...rowsById.values()];
      if (rowsToRemove.length === 0) {
        throw new Error('La asignación ya no existe en la locación. Actualiza la pantalla e intenta de nuevo.');
      }

      for (const item of items) {
        await deleteAssignmentRows(loc, item);
      }

      const boxesById = new Map((loc.items ?? []).map(i => [i.id, i.boxes]));
      const remaining = (loc.items ?? []).filter(i => !rowsById.has(i.id));
      await updateLocationAfterItemsChange(loc, remaining);

      const { error: exitError } = await supabase.from('shipping_direct').insert(
        rowsToRemove.map(row => ({
          source_transfer_id: null,
          part_number: row.part_number,
          description: null,
          qty: row.qty,
          boxes: boxesById.get(row.id) ?? null,
          fifo_number: row.fifo_number,
          po: row.po,
          location_code: loc.location_code,
          location_id: loc.id,
          entry_id: row.entry_id,
          destination: 'SHIPPING DIRECT',
          registered_by: userDisplayName || null,
          exited_at: new Date().toISOString(),
        })),
      );

      if (exitError) {
        const restored = rowsToRemove.map(row => ({ ...row, boxes: boxesById.get(row.id) ?? 0 }));
        const { error: restoreError } = await supabase
          .from('location_items')
          .insert(rowsToRemove.map(({ id: _id, ...row }) => row));
        if (!restoreError) {
          await updateLocationAfterItemsChange(loc, [...remaining, ...restored]);
        }
        throw new Error(`No se pudo registrar la salida definitiva: ${exitError.message}`);
      }

      setSelectedDetailItemIds(new Set());
      setDetailModal(null);
      await fetchLocations();
      await onAssignmentsChange?.();
    } catch (error) {
      console.error('Error registrando salida definitiva:', error);
      setLocationsLoadError(error instanceof Error ? error.message : 'No se pudo registrar la salida definitiva.');
    } finally {
      setActionSaving(false);
    }
  };

  const handleFinalExitSelected = () => {
    if (!detailModal) return;
    void handleFinalExitItems(detailModal, getUniqueSelectedAssignments(getSelectedDetailItems(detailModal)));
  };

  const handleReleaseSelected = async () => {
    if (!detailModal) return;
    const selectedItems = getSelectedDetailItems(detailModal);
    const selectedAssignments = getUniqueSelectedAssignments(selectedItems);
    if (selectedAssignments.length === 0) return;
    if (!confirm(`¿Liberar ${selectedItems.length} número(s) de parte seleccionado(s) de ${detailModal.location_code}?`)) return;

    setActionSaving(true);
    try {
      for (const item of selectedAssignments) {
        await deleteAssignmentRows(detailModal, item);
      }

      const remaining = (detailModal.items ?? []).filter(item =>
        !selectedItems.some(selected => isSameAssignment(item, selected)),
      );
      await updateLocationAfterItemsChange(detailModal, remaining);
      setSelectedDetailItemIds(new Set());
      setDetailModal(null);
      await fetchLocations();
      await onAssignmentsChange?.();
    } catch (error) {
      console.error('Error liberando artículos seleccionados:', error);
      setLocationsLoadError(error instanceof Error ? error.message : 'No se pudieron liberar los artículos seleccionados.');
    } finally {
      setActionSaving(false);
    }
  };

  const handleExitSelected = async () => {
    if (!detailModal) return;
    const selectedItems = getSelectedDetailItems(detailModal);
    const selectedAssignments = getUniqueSelectedAssignments(selectedItems);
    if (selectedAssignments.length === 0) return;
    if (!confirm(`¿Enviar ${selectedItems.length} número(s) de parte seleccionado(s) a Transferencia KITTEO?`)) return;

    setActionSaving(true);
    try {
      const { error: transferError } = await supabase.from('transferes').insert(
        selectedAssignments.map(item => ({
          part_number: item.part_number,
          description: null,
          qty: item.qty,
          boxes: item.boxes,
          po: item.po,
          location_code: detailModal.location_code,
          location_id: detailModal.id,
          entry_id: item.entry_id,
          destination: 'KITTEO',
          registered_by: userDisplayName || null,
        })),
      );
      if (transferError) throw new Error(`No se pudo registrar la transferencia: ${transferError.message}`);

      for (const item of selectedAssignments) {
        await deleteAssignmentRows(detailModal, item);
      }

      const remaining = (detailModal.items ?? []).filter(item =>
        !selectedItems.some(selected => isSameAssignment(item, selected)),
      );
      await updateLocationAfterItemsChange(detailModal, remaining);
      setSelectedDetailItemIds(new Set());
      setDetailModal(null);
      await fetchLocations();
      await onAssignmentsChange?.();
    } catch (error) {
      console.error('Error transfiriendo artículos seleccionados a KITTEO:', error);
      setLocationsLoadError(error instanceof Error ? error.message : 'No se pudieron transferir los artículos seleccionados.');
    } finally {
      setActionSaving(false);
    }
  };

  /* ── Liberar toda la locación ── */
  const handleReleaseAll = async (loc: Location) => {
    if (!confirm(`¿Liberar toda la locación ${loc.location_code}? Se eliminarán todos los ${loc.items?.length ?? 0} números de parte asignados.`)) return;
    setActionSaving(true);
    await supabase.from('location_items').delete().eq('location_id', loc.id);
    await supabase.from('locations').update({
      status: 'disponible',
      entry_id: null,
      part_number: null,
      qty: null,
      po: null,
      assigned_at: null,
    }).eq('id', loc.id);
    setActionSaving(false);
    setSelectedDetailItemIds(new Set());
    setDetailModal(null);
    await fetchLocations();
    await onAssignmentsChange?.();
  };

  const handleGenerateMasterPalletList = async (selectedGroups: PartNumberGroup[]) => {
    if (!detailModal) return;
    setMasterPalletListGenerating(true);
    setMasterPalletListError(null);
    try {
      const rows = selectedGroups.map(group => ({
        partNumber: group.partNumber,
        quantity: group.totalQty,
      }));
      await downloadMasterPalletListPdf({
        rack: detailModal.rack,
        locationCode: detailModal.location_code,
        rows,
      });
      setMasterPalletListSelectionOpen(false);
    } catch (error) {
      console.error('Error generando Master Pallet List:', error);
      setMasterPalletListError(error instanceof Error ? error.message : 'No se pudo generar la hoja.');
    } finally {
      setMasterPalletListGenerating(false);
    }
  };

  const detailSelectedCount = detailModal
    ? (detailModal.items ?? []).filter(item => selectedDetailItemIds.has(item.id)).length
    : 0;
  const detailGroups = detailModal ? groupLocationItems(detailModal.items ?? []) : [];
  const visibleDetailGroups = filterLocationGroups(detailGroups, detailSearchTerm);
  const selectedMasterPalletPartCount = detailGroups.filter(group => selectedMasterPalletPartKeys.has(group.key)).length;
  const allMasterPalletPartsSelected = detailGroups.length > 0 && selectedMasterPalletPartCount === detailGroups.length;

  const openMasterPalletListSelection = () => {
    setMasterPalletListError(null);
    setSelectedMasterPalletPartKeys(new Set(detailGroups.map(group => group.key)));
    setMasterPalletListSelectionOpen(true);
  };

  const toggleMasterPalletPart = (partKey: string) => {
    setSelectedMasterPalletPartKeys(current => {
      const next = new Set(current);
      if (next.has(partKey)) next.delete(partKey);
      else next.add(partKey);
      return next;
    });
  };

  const toggleAllMasterPalletParts = () => {
    setSelectedMasterPalletPartKeys(allMasterPalletPartsSelected
      ? new Set()
      : new Set(detailGroups.map(group => group.key)));
  };

  if (loading) {
    return (
      <div className="flex flex-col items-center justify-center py-20">
        <Loader2 className="h-12 w-12 text-indigo-500 animate-spin" />
        <p className="text-gray-500 mt-4 font-medium">Cargando locaciones...</p>
      </div>
    );
  }

  return (
    <div className="space-y-5">
      {locationsLoadError && (
        <div role="alert" className="flex items-start gap-3 rounded-xl border border-amber-300 bg-amber-50 px-4 py-3">
          <AlertTriangle className="h-5 w-5 flex-shrink-0 text-amber-600 mt-0.5" />
          <div className="min-w-0">
            <p className="text-sm font-bold text-amber-800">Problema al leer las asignaciones de los racks</p>
            <p className="mt-1 break-words text-xs text-amber-700">{locationsLoadError}</p>
            <button
              type="button"
              onClick={fetchLocations}
              className="mt-2 inline-flex items-center gap-1.5 rounded-lg border border-amber-300 bg-white px-3 py-1.5 text-xs font-bold text-amber-700 hover:bg-amber-100"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              Reintentar lectura
            </button>
          </div>
        </div>
      )}

      {/* Stats globales */}
      <div className="grid grid-cols-3 gap-4">
        {[
          { label: 'Total Locaciones', value: stats.total,      color: 'text-gray-700',    bg: 'bg-gray-50',    border: 'border-gray-200' },
          { label: 'Disponibles',      value: stats.disponible, color: 'text-emerald-700', bg: 'bg-emerald-50', border: 'border-emerald-200' },
          { label: 'Ocupadas',         value: stats.ocupado,    color: 'text-red-600',     bg: 'bg-red-50',     border: 'border-red-200' },
        ].map(s => (
          <div key={s.label} className={`${s.bg} ${s.border} border rounded-2xl px-5 py-4 flex flex-col gap-1`}>
            <p className="text-xs font-semibold text-gray-500 uppercase tracking-wide">{s.label}</p>
            <p className={`text-3xl font-black ${s.color}`}>{s.value}</p>
          </div>
        ))}
      </div>

      {/* Filtros */}
      <div className="flex flex-wrap gap-3 items-center">
        <div className="flex gap-1 flex-wrap">
          {racks.map(r => {
            const c = r !== 'ALL' ? (RACK_COLORS[r] ?? DEFAULT_RACK_COLOR) : null;
            const isActive = selectedRack === r;
            return (
              <button key={r} onClick={() => setSelectedRack(r)}
                className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-all border ${
                  isActive
                    ? r === 'ALL' ? 'bg-indigo-600 text-white border-indigo-600 shadow-sm' : `${c!.badge} text-white border-transparent shadow-sm`
                    : r === 'ALL' ? 'bg-white text-gray-600 border-gray-200 hover:border-indigo-300' : `${c!.bg} ${c!.text} ${c!.border} hover:opacity-80`
                }`}>
                {r === 'ALL' ? 'Todos' : `Rack ${r}`}
                {r !== 'ALL' && (
                  <span className={`ml-1.5 text-xs ${isActive ? 'text-white/80' : 'text-gray-400'}`}>
                    ({locations.filter(l => l.rack === r).length})
                  </span>
                )}
              </button>
            );
          })}
        </div>
        <div className="ml-auto flex w-full flex-wrap items-center justify-end gap-2 sm:w-auto">
          <div className="relative">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-gray-400 pointer-events-none" />
            <input id="rack-location-search" name="rack_location_search" type="text" value={searchTerm} onChange={e => setSearchTerm(e.target.value)}
              aria-label="Buscar locación, número de parte o PO" placeholder="Buscar locación, part number, PO..."
              className="pl-9 pr-4 py-2 border border-gray-200 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-indigo-400 bg-gray-50 w-64 max-w-full" />
          </div>
          <button type="button" onClick={openCreateLocation}
            className="inline-flex items-center justify-center gap-2 rounded-xl bg-indigo-600 px-3.5 py-2 text-sm font-bold text-white shadow-sm transition hover:bg-indigo-700 focus:outline-none focus:ring-2 focus:ring-indigo-400 focus:ring-offset-2">
            <Plus className="h-4 w-4" />
            Nueva locación
          </button>
          <button type="button" onClick={fetchLocations} aria-label="Actualizar locaciones"
            className="p-2 rounded-xl border border-gray-200 text-gray-500 hover:text-indigo-600 hover:bg-indigo-50 transition-all">
            <RefreshCw className={`h-4 w-4 ${refreshing ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      {/* Grid de locaciones */}
      {selectedRack === 'ALL' ? (
        <div className="space-y-6">
          {racks.filter(r => r !== 'ALL').map(rack => {
            const rackLocs = filtered.filter(l => l.rack === rack);
            if (rackLocs.length === 0) return null;
            const c = RACK_COLORS[rack] ?? DEFAULT_RACK_COLOR;
            const occ = rackLocs.filter(l => (l.items?.length ?? 0) > 0).length;
            const allItems = rackLocs.flatMap(l => l.items ?? []);
            const totalQty = allItems.reduce((s, i) => s + i.qty, 0);
            const totalBoxes = allItems.reduce((s, i) => s + i.boxes, 0);
            return (
              <div key={rack} className={`${c.bg} ${c.border} border rounded-2xl p-4`}>
                <div className="flex flex-wrap items-center gap-3 mb-3">
                  <span className={`${c.badge} text-white text-sm font-black px-3 py-1 rounded-lg`}>RACK {rack}</span>
                  <span className="text-xs text-gray-500">{rackLocs.length} locaciones · {occ} ocupadas · {rackLocs.length - occ} disponibles</span>
                  {totalQty > 0 && (
                    <div className="flex items-center gap-2 ml-auto flex-wrap">
                      <div className="flex items-center gap-1.5 bg-blue-100 border border-blue-200 rounded-lg px-3 py-1">
                        <Boxes className="h-3.5 w-3.5 text-blue-600" />
                        <span className="text-xs font-bold text-blue-700">QTY: {totalQty.toLocaleString()}</span>
                      </div>
                      <div className="flex items-center gap-1.5 bg-purple-100 border border-purple-200 rounded-lg px-3 py-1">
                        <Archive className="h-3.5 w-3.5 text-purple-600" />
                        <span className="text-xs font-bold text-purple-700">Cajas: {totalBoxes.toLocaleString()}</span>
                      </div>
                    </div>
                  )}
                </div>
                <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6 gap-2">
                  {rackLocs.map(loc => (
                    <LocationCell key={loc.id} loc={loc} colors={c}
                      onAssign={() => setAssignModal(loc)}
                      onDetail={() => openLocationDetail(loc)} />
                  ))}
                </div>
              </div>
            );
          })}
        </div>
      ) : (
        (() => {
          const rackLocs = filtered;
          const c = RACK_COLORS[selectedRack] ?? DEFAULT_RACK_COLOR;
          const allItems = rackLocs.flatMap(l => l.items ?? []);
          const totalQty = allItems.reduce((s, i) => s + i.qty, 0);
          const totalBoxes = allItems.reduce((s, i) => s + i.boxes, 0);
          return (
            <div className={`${c.bg} ${c.border} border rounded-2xl p-4`}>
              <div className="flex flex-wrap items-center gap-3 mb-3">
                <span className={`${c.badge} text-white text-sm font-black px-3 py-1 rounded-lg`}>RACK {selectedRack}</span>
                <span className="text-xs text-gray-500">
                  {filtered.length} locaciones · {filtered.filter(l => (l.items?.length ?? 0) > 0).length} ocupadas
                </span>
                {totalQty > 0 && (
                  <div className="flex items-center gap-2 ml-auto flex-wrap">
                    <div className="flex items-center gap-1.5 bg-blue-100 border border-blue-200 rounded-lg px-3 py-1">
                      <Boxes className="h-3.5 w-3.5 text-blue-600" />
                      <span className="text-xs font-bold text-blue-700">QTY Total: {totalQty.toLocaleString()}</span>
                    </div>
                    <div className="flex items-center gap-1.5 bg-purple-100 border border-purple-200 rounded-lg px-3 py-1">
                      <Archive className="h-3.5 w-3.5 text-purple-600" />
                      <span className="text-xs font-bold text-purple-700">Cajas Total: {totalBoxes.toLocaleString()}</span>
                    </div>
                  </div>
                )}
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6 gap-2">
                {filtered.map(loc => (
                  <LocationCell key={loc.id} loc={loc} colors={c}
                    onAssign={() => setAssignModal(loc)}
                    onDetail={() => { setDetailSearchTerm(''); setDetailModal(loc); }} />
                ))}
              </div>
            </div>
          );
        })()
      )}

      {/* ══════════════════════════════════════════════
          MODAL DETALLE
      ══════════════════════════════════════════════ */}
      {detailModal && (
        <div className="fixed inset-0 bg-black/50 backdrop-blur-sm flex items-center justify-center z-50 p-4">
          <div className="bg-white rounded-2xl w-full max-w-lg shadow-2xl border border-gray-100 flex flex-col max-h-[90vh]">
            {/* Header */}
            <div className="flex justify-between items-center px-6 py-4 border-b border-gray-100 flex-shrink-0">
              <div className="flex items-center gap-3">
                <div className={`p-2 rounded-xl ${(detailModal.items?.length ?? 0) > 0 ? 'bg-red-100' : 'bg-emerald-100'}`}>
                  <MapPin className={`h-4 w-4 ${(detailModal.items?.length ?? 0) > 0 ? 'text-red-600' : 'text-emerald-600'}`} />
                </div>
                <div>
                  <h2 className="text-base font-bold text-gray-900">{detailModal.location_code}</h2>
                  <div className="flex items-center gap-2">
                    {(detailModal.items?.length ?? 0) > 0 ? (
                      <span className="inline-flex items-center gap-1 text-xs font-semibold text-red-600 bg-red-50 border border-red-200 px-2 py-0.5 rounded-full">
                        <span className="h-1.5 w-1.5 rounded-full bg-red-500 inline-block" />
                        Ocupado
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1 text-xs font-semibold text-emerald-600 bg-emerald-50 border border-emerald-200 px-2 py-0.5 rounded-full">
                        <span className="h-1.5 w-1.5 rounded-full bg-emerald-500 inline-block" />
                        Disponible
                      </span>
                    )}
                    <span className="text-xs text-gray-400 font-medium">
                      {countUniquePartNumbers(detailModal.items ?? [])} números de parte distintos
                    </span>
                  </div>
                </div>
              </div>
              <button onClick={() => { setDetailModal(null); setDetailLoadError(null); setDetailSearchTerm(''); }}
                className="p-2 text-gray-400 hover:text-gray-600 hover:bg-gray-100 rounded-xl transition-all">
                <X className="h-5 w-5" />
              </button>
            </div>

            {(detailModal.items?.length ?? 0) > 0 && (
              <div className="px-6 pt-3 flex-shrink-0">
                <div className="relative">
                  <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-indigo-400" />
                  <input
                    id="rack-detail-search"
                    name="rack_detail_search"
                    type="search"
                    value={detailSearchTerm}
                    onChange={event => setDetailSearchTerm(event.target.value)}
                    aria-label={`Buscar en la locación ${detailModal.location_code} por número de parte o FIFO`}
                    placeholder="Buscar número de parte o FIFO..."
                    className="w-full rounded-xl border border-indigo-200 bg-indigo-50/50 py-2.5 pl-9 pr-10 text-sm text-gray-700 outline-none transition-all placeholder:text-gray-400 focus:border-indigo-400 focus:bg-white focus:ring-2 focus:ring-indigo-200"
                  />
                  {detailSearchTerm && (
                    <button
                      type="button"
                      onClick={() => setDetailSearchTerm('')}
                      aria-label="Limpiar búsqueda de la locación"
                      className="absolute right-2 top-1/2 -translate-y-1/2 rounded-lg p-1 text-gray-400 hover:bg-white hover:text-gray-600"
                    >
                      <X className="h-4 w-4" />
                    </button>
                  )}
                </div>
                {detailSearchTerm.trim() && (
                  <p className="mt-1.5 px-1 text-[10px] font-semibold text-gray-500">
                    {visibleDetailGroups.length > 0
                      ? `${visibleDetailGroups.length} número${visibleDetailGroups.length === 1 ? '' : 's'} de parte encontrado${visibleDetailGroups.length === 1 ? '' : 's'}`
                      : 'No hay coincidencias en esta locación'}
                  </p>
                )}
              </div>
            )}

            {detailLoading && (
              <div className="mx-6 mt-3 flex items-center gap-2 rounded-lg border border-indigo-200 bg-indigo-50 px-3 py-2 text-xs font-semibold text-indigo-700">
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                Actualizando cajas desde Inventario...
              </div>
            )}
            {detailLoadError && (
              <div role="alert" className="mx-6 mt-3 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-700">
                <span className="font-bold">No se pudieron actualizar las cajas:</span> {detailLoadError}
              </div>
            )}

            {/* Resumen de inventario de la locación — QTY TOTAL, CAJAS TOTAL y lista de part numbers */}
            {(detailModal.items?.length ?? 0) > 0 && (() => {
              const locItems = detailModal.items ?? [];
              const locQty = locItems.reduce((s, i) => s + i.qty, 0);
              const locBoxes = locItems.reduce((s, i) => s + i.boxes, 0);
              return (
                <div className="px-6 pt-4 flex-shrink-0 space-y-3">
                  {/* Totales */}
                  <div className="grid grid-cols-2 gap-3">
                    <div className="flex items-center gap-2 bg-blue-50 border border-blue-200 rounded-xl px-4 py-2.5">
                      <Boxes className="h-4 w-4 text-blue-500 flex-shrink-0" />
                      <div>
                        <p className="text-[10px] font-semibold text-gray-500 uppercase tracking-wide">QTY Total</p>
                        <p className="text-lg font-black text-blue-700">{locQty.toLocaleString()}</p>
                      </div>
                    </div>
                    <div className="flex items-center gap-2 bg-purple-50 border border-purple-200 rounded-xl px-4 py-2.5">
                      <Archive className="h-4 w-4 text-purple-500 flex-shrink-0" />
                      <div>
                        <p className="text-[10px] font-semibold text-gray-500 uppercase tracking-wide">Cajas Total</p>
                        <p className="text-lg font-black text-purple-700">{locBoxes.toLocaleString()}</p>
                      </div>
                    </div>
                  </div>

                  {/* Lista agrupada de números de parte asignados */}
                  <div className="bg-gray-50 border border-gray-200 rounded-xl px-4 py-3">
                    <p className="text-[10px] font-bold text-gray-500 uppercase tracking-wide mb-2 flex items-center gap-1.5">
                      <Hash className="h-3 w-3 text-indigo-400" />
                      Números de parte en esta locación ({detailGroups.length} distintos)
                      {detailSearchTerm.trim() ? ` · ${visibleDetailGroups.length} encontrados` : ''}
                    </p>
                    <div className="flex flex-wrap gap-1.5">
                      {(detailSearchTerm.trim() ? visibleDetailGroups : detailGroups).map((group, idx) => {
                        const tagColors = [
                          'bg-indigo-100 text-indigo-700 border-indigo-200',
                          'bg-purple-100 text-purple-700 border-purple-200',
                          'bg-blue-100 text-blue-700 border-blue-200',
                          'bg-teal-100 text-teal-700 border-teal-200',
                          'bg-emerald-100 text-emerald-700 border-emerald-200',
                          'bg-amber-100 text-amber-700 border-amber-200',
                          'bg-rose-100 text-rose-700 border-rose-200',
                          'bg-cyan-100 text-cyan-700 border-cyan-200',
                        ];
                        return (
                          <span
                            key={group.key}
                            className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border text-xs font-mono font-bold ${tagColors[idx % tagColors.length]}`}
                            title={`Ingresado ${group.count} ${group.count === 1 ? 'vez' : 'veces'} · QTY total: ${group.totalQty} · Cajas totales: ${group.totalBoxes}`}
                          >
                            <span className="text-[9px] font-black opacity-60">#{idx + 1}</span>
                            <span className="truncate max-w-[180px]">{group.partNumber}</span>
                            <span className="rounded-md bg-white/70 px-1.5 py-0.5 text-[10px] font-black whitespace-nowrap">
                              {group.count} {group.count === 1 ? 'vez' : 'veces'}
                            </span>
                          </span>
                        );
                      })}
                    </div>
                  </div>
                </div>
              );
            })()}

            {/* Indicador informativo de cantidad de números de parte */}
            <div className="px-6 pt-3 flex-shrink-0">
              <div className="flex items-center justify-between mb-1">
                <span className="text-xs font-semibold text-gray-500 uppercase tracking-wide">Números de parte</span>
                <span className={`text-xs font-bold ${countUniquePartNumbers(detailModal.items ?? []) >= PART_NUMBER_WARNING_THRESHOLD ? 'text-amber-600' : 'text-gray-600'}`}>
                  {countUniquePartNumbers(detailModal.items ?? [])}
                </span>
              </div>
              <div className="w-full bg-gray-100 rounded-full h-2">
                <div
                  className={`h-2 rounded-full transition-all ${
                    countUniquePartNumbers(detailModal.items ?? []) >= PART_NUMBER_WARNING_THRESHOLD ? 'bg-amber-500' :
                    countUniquePartNumbers(detailModal.items ?? []) >= 6 ? 'bg-amber-400' : 'bg-emerald-500'
                  }`}
                  style={{ width: `${Math.min((countUniquePartNumbers(detailModal.items ?? []) / PART_NUMBER_WARNING_THRESHOLD) * 100, 100)}%` }}
                />
              </div>
              {countUniquePartNumbers(detailModal.items ?? []) >= PART_NUMBER_WARNING_THRESHOLD && (
                <div className="flex items-center gap-1.5 mt-2 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
                  <AlertTriangle className="h-3.5 w-3.5 text-amber-500 flex-shrink-0" />
                  <p className="text-xs font-semibold text-amber-700">
                    Esta locación ya tiene muchos números de parte ({countUniquePartNumbers(detailModal.items ?? [])}). Puedes continuar agregando.
                  </p>
                </div>
              )}
            </div>

            {/* Lista de items */}
            <div className="flex-1 overflow-y-auto px-6 py-4 space-y-3">
              {(detailModal.items?.length ?? 0) === 0 ? (
                <div className="text-center py-8 text-gray-400">
                  <CheckCircle2 className="h-10 w-10 mx-auto mb-2 text-emerald-300" />
                  <p className="text-sm font-medium">Locación disponible</p>
                </div>
              ) : visibleDetailGroups.length === 0 ? (
                <div className="text-center py-8 text-gray-400">
                  <Search className="h-10 w-10 mx-auto mb-2 text-indigo-200" />
                  <p className="text-sm font-medium">No se encontraron registros</p>
                  <p className="mt-1 text-xs">Prueba con otro número de parte o FIFO.</p>
                </div>
              ) : (
                visibleDetailGroups.map((group, groupIndex) => (
                  <PartNumberGroupCard
                    key={group.key}
                    group={group}
                    groupIndex={groupIndex}
                    loc={detailModal}
                    actionSaving={actionSaving}
                    selectedItemIds={selectedDetailItemIds}
                    onToggleItem={toggleDetailItemSelection}
                    onRelease={item => handleReleaseItem(detailModal, item)}
                    onExit={item => handleExitItem(detailModal, item)}
                    onFinalExit={item => handleFinalExitItems(detailModal, [item])}
                  />
                ))
              )}
            </div>

            {/* Footer acciones */}
            <div className="px-6 py-4 border-t border-gray-100 flex-shrink-0 space-y-2">
              {masterPalletListError && (
                <div role="alert" className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs font-medium text-red-700">
                  No se pudo generar la Master Pallet List: {masterPalletListError}
                </div>
              )}
              <button
                type="button"
                onClick={openMasterPalletListSelection}
                disabled={masterPalletListGenerating}
                className="w-full inline-flex items-center justify-center gap-2 rounded-xl border border-indigo-200 bg-indigo-50 px-4 py-2.5 text-sm font-bold text-indigo-700 transition hover:bg-indigo-100 disabled:cursor-wait disabled:opacity-60"
              >
                {masterPalletListGenerating ? <Loader2 className="h-4 w-4 animate-spin" /> : <Printer className="h-4 w-4" />}
                {masterPalletListGenerating ? 'Generando hoja...' : 'Generar Master Pallet List (PDF)'}
              </button>
              {detailSelectedCount > 0 && (
                <>
                  <div className="flex items-center justify-between rounded-xl border border-indigo-200 bg-indigo-50 px-3 py-2">
                    <div className="flex items-center gap-2 text-xs font-bold text-indigo-700">
                      <CheckSquare className="h-4 w-4" />
                      {detailSelectedCount} seleccionado{detailSelectedCount === 1 ? '' : 's'}
                    </div>
                    <button
                      type="button"
                      onClick={() => setSelectedDetailItemIds(new Set())}
                      className="text-xs font-semibold text-indigo-600 underline hover:text-indigo-800"
                    >
                      Limpiar selección
                    </button>
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    <button
                      type="button"
                      onClick={handleReleaseSelected}
                      disabled={actionSaving}
                      className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-gray-200 bg-white px-3 py-2.5 text-xs font-bold text-gray-700 hover:bg-gray-50 transition-all disabled:opacity-50"
                    >
                      {actionSaving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Unlock className="h-3.5 w-3.5" />}
                      Liberar seleccionados
                    </button>
                    <button
                      type="button"
                      onClick={allowsFinalExit(detailModal.rack, detailModal.location_code) ? handleFinalExitSelected : handleExitSelected}
                      disabled={actionSaving}
                      className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-red-200 bg-red-50 px-3 py-2.5 text-xs font-bold text-red-600 hover:bg-red-100 transition-all disabled:opacity-50"
                    >
                      {actionSaving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <LogOut className="h-3.5 w-3.5" />}
                      {allowsFinalExit(detailModal.rack, detailModal.location_code) ? 'Salida definitiva' : 'Transferencia KITTEO'}
                    </button>
                  </div>
                </>
              )}
              {!allowsKitteoTransfer(detailModal.rack, detailModal.location_code) && (
                <p className="text-center text-[10px] font-semibold text-amber-600">
                  Locación de tienda: no genera transferencia ni KITTEO. «Liberar» devuelve el material al inventario y
                  «Salida definitiva» lo registra en el historial de Shipping Direct.
                </p>
              )}
              <button
                onClick={() => { setAssignModal(detailModal); setDetailModal(null); }}
                className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl text-sm font-semibold text-white transition-all active:scale-95"
                style={{ background: 'linear-gradient(135deg, #4f46e5, #6366f1)' }}>
                <Plus className="h-4 w-4" />
                Agregar número de parte ({countUniquePartNumbers(detailModal.items ?? [])})
              </button>
              {(detailModal.items?.length ?? 0) > 0 && (
                <button
                  onClick={() => handleReleaseAll(detailModal)}
                  disabled={actionSaving}
                  className="w-full inline-flex items-center justify-center gap-2 px-4 py-2 rounded-xl text-xs font-semibold border border-gray-200 bg-gray-50 text-gray-500 hover:bg-gray-100 transition-all disabled:opacity-50">
                  {actionSaving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Unlock className="h-3.5 w-3.5" />}
                  Liberar toda la locación
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {masterPalletListSelectionOpen && detailModal && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/50 p-4 backdrop-blur-sm">
          <section
            role="dialog"
            aria-modal="true"
            aria-labelledby="master-pallet-list-selection-title"
            className="flex max-h-[90vh] w-full max-w-4xl flex-col overflow-hidden rounded-2xl border border-gray-100 bg-white shadow-2xl"
          >
            <div className="flex items-start justify-between border-b border-gray-100 px-6 py-4">
              <div>
                <h2 id="master-pallet-list-selection-title" className="text-base font-bold text-gray-900">
                  Seleccionar números de parte
                </h2>
                <p className="mt-1 text-xs font-medium text-gray-500">
                  Rack {detailModal.rack} · Locación {detailModal.location_code}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setMasterPalletListSelectionOpen(false)}
                aria-label="Cerrar selección de números de parte"
                className="rounded-xl p-2 text-gray-400 transition hover:bg-gray-100 hover:text-gray-600"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <div className="space-y-3 overflow-y-auto px-6 py-4">
              <p className="text-sm text-gray-600">
                Por defecto se incluyen todos. Puedes quitar o agregar números de parte; las cantidades de asignaciones del mismo número se mantienen sumadas.
              </p>

              {detailGroups.length === 0 ? (
                <div className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800">
                  Esta locación no tiene números de parte asignados. Puedes generar una hoja vacía para llenarla a mano.
                </div>
              ) : (
                <>
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-indigo-100 bg-indigo-50 px-4 py-3">
                    <span className="text-sm font-bold text-indigo-800">
                      {selectedMasterPalletPartCount} de {detailGroups.length} números seleccionados
                    </span>
                    <button
                      type="button"
                      onClick={toggleAllMasterPalletParts}
                      className="text-xs font-bold text-indigo-700 underline hover:text-indigo-900"
                    >
                      {allMasterPalletPartsSelected ? 'Quitar todos' : 'Seleccionar todos'}
                    </button>
                  </div>
                  <div className="grid max-h-[50vh] grid-cols-1 gap-2 overflow-y-auto pr-1 sm:grid-cols-2 xl:grid-cols-3">
                    {detailGroups.map(group => (
                      <label
                        key={group.key}
                        className={`flex min-w-0 cursor-pointer items-start gap-3 rounded-xl border p-3 transition ${selectedMasterPalletPartKeys.has(group.key) ? 'border-indigo-300 bg-indigo-50' : 'border-gray-200 bg-white hover:border-indigo-200 hover:bg-gray-50'}`}
                      >
                        <input
                          type="checkbox"
                          checked={selectedMasterPalletPartKeys.has(group.key)}
                          onChange={() => toggleMasterPalletPart(group.key)}
                          className="mt-0.5 h-4 w-4 shrink-0 rounded border-gray-300 text-indigo-600 focus:ring-indigo-500"
                        />
                        <span className="min-w-0 flex-1">
                          <span className="block break-all font-mono text-xs font-bold text-gray-800">
                            {group.partNumber}
                          </span>
                          <span className="mt-1 block text-[11px] text-gray-500">
                            QTY {group.totalQty.toLocaleString()} · {group.count} {group.count === 1 ? 'asignación' : 'asignaciones'}
                          </span>
                        </span>
                      </label>
                    ))}
                  </div>
                </>
              )}

              {masterPalletListError && (
                <div role="alert" className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs font-medium text-red-700">
                  No se pudo generar la Master Pallet List: {masterPalletListError}
                </div>
              )}
            </div>

            <div className="flex flex-col gap-3 border-t border-gray-100 px-6 py-4 sm:flex-row sm:items-center sm:justify-between">
              <p className="text-xs font-medium text-gray-500">
                {detailGroups.length === 0
                  ? 'Se generará una hoja vacía.'
                  : `${selectedMasterPalletPartCount} ${selectedMasterPalletPartCount === 1 ? 'parte seleccionada' : 'partes seleccionadas'}`}
              </p>
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setMasterPalletListSelectionOpen(false)}
                  className="rounded-xl border border-gray-200 bg-white px-4 py-2.5 text-sm font-bold text-gray-700 transition hover:bg-gray-50"
                >
                  Cancelar
                </button>
                <button
                  type="button"
                  disabled={masterPalletListGenerating || (detailGroups.length > 0 && selectedMasterPalletPartCount === 0)}
                  onClick={() => void handleGenerateMasterPalletList(detailGroups.filter(group => selectedMasterPalletPartKeys.has(group.key)))}
                  className="inline-flex items-center justify-center gap-2 rounded-xl bg-indigo-600 px-4 py-2.5 text-sm font-bold text-white transition hover:bg-indigo-700 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {masterPalletListGenerating ? <Loader2 className="h-4 w-4 animate-spin" /> : <Printer className="h-4 w-4" />}
                  {masterPalletListGenerating ? 'Generando hoja...' : detailGroups.length === 0 ? 'Generar hoja vacía' : 'Generar PDF'}
                </button>
              </div>
            </div>
          </section>
        </div>
      )}

      {/* ══════════════════════════════════════════════
          MODAL ASIGNAR — con selección múltiple
      ══════════════════════════════════════════════ */}
      {assignModal && (() => {
        const currentItems = assignModal.items ?? [];
        const currentPartNumberCount = getUniquePartNumberSet(currentItems.map(item => item.part_number)).size;
        const hasManyPartNumbers = currentPartNumberCount >= PART_NUMBER_WARNING_THRESHOLD;
        const visibleEntries = entries;
        const selectedList = selectedEntries;
        const selectedPartNumbers = getUniquePartNumberSet(selectedList.map(entry => entry.part_number));
        const selectedUniquePartCount = selectedPartNumbers.size;
        const totalSelectedQty = selectedList.reduce((s, e) => s + e.total_units, 0);
        const totalSelectedBoxes = selectedList.reduce((s, e) => s + e.total_boxes, 0);

        return (
          <div className="fixed inset-0 bg-black/50 backdrop-blur-sm flex items-center justify-center z-50 p-4">
            <div className="bg-white rounded-2xl w-full max-w-lg shadow-2xl border border-gray-100 flex flex-col max-h-[90vh]">
              {/* Header */}
              <div className="flex justify-between items-center px-6 py-4 border-b border-gray-100 flex-shrink-0">
                <div className="flex items-center gap-3">
                  <div className="p-2 rounded-xl bg-indigo-100">
                    <MapPin className="h-4 w-4 text-indigo-600" />
                  </div>
                  <div>
                    <h2 className="text-base font-bold text-gray-900">
                      {currentItems.length === 0 ? 'Asignar a' : 'Agregar a'} {assignModal.location_code}
                    </h2>
                    <p className="text-xs text-gray-400">
                      {currentPartNumberCount} números de parte distintos
                    </p>
                  </div>
                </div>
                <button
                  onClick={() => { setAssignModal(null); setSelectedEntryIds(new Set()); setSelectedEntries([]); setEntrySearch(''); setSaveError(null); }}
                  className="p-2 text-gray-400 hover:text-gray-600 hover:bg-gray-100 rounded-xl transition-all">
                  <X className="h-5 w-5" />
                </button>
              </div>

              <div className="flex-1 overflow-y-auto p-6 space-y-4">
                {hasManyPartNumbers && (
                  <div className="flex items-start gap-2 bg-amber-50 border border-amber-200 rounded-xl px-3 py-2">
                    <AlertTriangle className="h-4 w-4 text-amber-500 flex-shrink-0 mt-0.5" />
                    <p className="text-xs font-semibold text-amber-700">
                      Esta locación ya tiene muchos números de parte ({currentPartNumberCount}). Puedes continuar agregando registros.
                    </p>
                  </div>
                )}

                {/* Instrucción de selección múltiple */}
                <div className="flex items-center gap-2 bg-indigo-50 border border-indigo-200 rounded-xl px-3 py-2">
                  <CheckSquare className="h-4 w-4 text-indigo-500 flex-shrink-0" />
                  <p className="text-xs font-semibold text-indigo-700">
                    Puedes seleccionar varios registros de inventario y continuar agregándolos a esta locación
                  </p>
                </div>

                    {entriesLoadError && (
                      <div role="alert" className="flex items-start gap-2.5 bg-red-50 border border-red-200 rounded-xl px-3 py-3">
                        <AlertTriangle className="h-4 w-4 text-red-500 flex-shrink-0 mt-0.5" />
                        <div>
                          <p className="text-xs font-bold text-red-700">No se pudieron cargar los registros</p>
                          <p className="text-xs text-red-600 mt-1 break-words">{entriesLoadError}</p>
                        </div>
                      </div>
                    )}

                    {saveError && (
                      <div role="alert" className="flex items-start gap-2.5 bg-red-50 border border-red-200 rounded-xl px-3 py-3">
                        <AlertTriangle className="h-4 w-4 text-red-500 flex-shrink-0 mt-0.5" />
                        <div>
                          <p className="text-xs font-bold text-red-700">No se pudo guardar la asignación</p>
                          <p className="text-xs text-red-600 mt-1 break-words">{saveError}</p>
                        </div>
                      </div>
                    )}

                    {/* Búsqueda */}
                    <div>
                      <label htmlFor="rack-entry-search" className="text-xs font-semibold text-gray-600 uppercase tracking-wide mb-2 block">
                        Buscar registro de inventario
                      </label>
                      <div className="relative">
                        <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-gray-400 pointer-events-none" />
                        <input id="rack-entry-search" name="rack_entry_search" type="text" value={entrySearch} onChange={e => setEntrySearch(e.target.value)}
                          placeholder="Part Number o descripción..."
                          className="w-full pl-9 pr-4 py-2.5 border border-gray-200 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-indigo-400 bg-gray-50" />
                      </div>
                    </div>

                    {/* Lista de entries con checkboxes */}
                    <div className="rounded-xl border border-gray-200 p-2 overflow-y-auto max-h-[42vh]">
                      {visibleEntries.length === 0 ? (
                        <p className="text-center text-gray-400 text-sm py-6">Sin resultados disponibles</p>
                      ) : (
                        <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                          {visibleEntries.map(entry => {
                          const isSelected = selectedEntryIds.has(entry.selection_key);
                          const isAssigned = Boolean(entry.assigned_location);
                          const isDisabled = isAssigned;
                        return (
                          <button key={entry.selection_key} type="button"
                            onClick={() => !isDisabled && toggleEntrySelection(entry.selection_key)}
                            disabled={isDisabled}
                            className={`w-full text-left px-4 py-3 rounded-xl border transition-colors flex items-start gap-3 ${
                              isSelected
                                ? 'bg-indigo-50 border-indigo-300'
                                : isAssigned
                                ? 'opacity-60 cursor-not-allowed bg-red-50 border-red-100'
                                : isDisabled
                                ? 'opacity-40 cursor-not-allowed bg-gray-50 border-gray-100'
                                : 'border-gray-100 hover:bg-indigo-50/60 cursor-pointer'
                            }`}>
                            {/* Checkbox visual */}
                            <div className={`mt-0.5 flex-shrink-0 h-4 w-4 rounded border-2 flex items-center justify-center transition-all ${
                              isSelected ? 'bg-indigo-600 border-indigo-600' : 'border-gray-300 bg-white'
                            }`}>
                              {isSelected && (
                                <svg className="h-2.5 w-2.5 text-white" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={3}>
                                  <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
                                </svg>
                              )}
                            </div>
                            {/* Datos del entry */}
                            <div className="flex-1 min-w-0">
                              <p className="text-sm font-bold text-indigo-700 font-mono">{entry.part_number}</p>
                              <p className="text-xs text-gray-500 truncate">{entry.description}</p>
                              <div className="flex gap-3 mt-1">
                                <span className="text-xs text-blue-600 font-semibold">QTY: {entry.total_units.toLocaleString()}</span>
                                <span className="text-xs text-purple-600 font-semibold">Cajas: {entry.total_boxes}</span>
                                {entry.po && <span className="text-xs text-gray-500 font-semibold">PO: {entry.po}</span>}
                                {entry.fifo_number !== null && <span className="text-xs text-amber-600 font-semibold">FIFO: #{entry.fifo_number}</span>}
                                {entry.assigned_location && <span className="text-xs text-red-600 font-semibold">Asignado a: {entry.assigned_location}</span>}
                              </div>
                            </div>
                          </button>
                        );
                          })}
                        </div>
                      )}
                    </div>

                    {/* Resumen de selección */}
                    {selectedEntries.length > 0 && (
                      <div className="bg-indigo-50 border border-indigo-200 rounded-xl px-4 py-3 space-y-2">
                        <div className="flex items-center justify-between">
                          <p className="text-xs font-bold text-indigo-700">
                            {selectedList.length} registro{selectedList.length !== 1 ? 's' : ''} seleccionado{selectedList.length !== 1 ? 's' : ''} · {selectedUniquePartCount} número{selectedUniquePartCount !== 1 ? 's' : ''} de parte diferente{selectedUniquePartCount !== 1 ? 's' : ''}
                          </p>
                          <button
                            type="button"
                            onClick={() => setSelectedEntryIds(new Set())}
                            className="text-xs text-indigo-500 hover:text-indigo-700 font-semibold underline"
                          >
                            Limpiar
                          </button>
                        </div>
                        <div className="flex flex-wrap gap-1.5">
                          {selectedList.map((e, idx) => (
                            <span key={e.selection_key} className="inline-flex items-center gap-1 px-2 py-0.5 rounded-lg bg-indigo-100 border border-indigo-300 text-xs font-mono font-bold text-indigo-700">
                              <span className="text-[9px] opacity-60">#{idx + 1}</span>
                              {e.part_number}{e.fifo_number !== null ? ` · F${e.fifo_number}` : ''}
                              <button
                                type="button"
                                onClick={(ev) => { ev.stopPropagation(); toggleEntrySelection(e.selection_key); }}
                                className="ml-0.5 text-indigo-400 hover:text-indigo-700"
                              >
                                <X className="h-2.5 w-2.5" />
                              </button>
                            </span>
                          ))}
                        </div>
                        <div className="flex gap-4 pt-1 border-t border-indigo-200">
                          <span className="text-xs text-indigo-600 font-semibold">
                            QTY Total: <strong className="text-indigo-800">{totalSelectedQty.toLocaleString()}</strong>
                          </span>
                          <span className="text-xs text-indigo-600 font-semibold">
                            Cajas Total: <strong className="text-indigo-800">{totalSelectedBoxes}</strong>
                          </span>
                        </div>
                      </div>
                    )}
                </div>

                {/* Footer con botones */}
                <div className="px-6 py-4 border-t border-gray-100 flex-shrink-0 flex gap-3">
                    <button type="button"
                      onClick={() => { setAssignModal(null); setSelectedEntryIds(new Set()); setSelectedEntries([]); setEntrySearch(''); setSaveError(null); }}
                      className="flex-1 px-4 py-2.5 rounded-xl text-sm font-semibold border border-gray-200 bg-white text-gray-700 hover:bg-gray-50 transition-all">
                      Cancelar
                    </button>
                    <button type="button" onClick={handleAssign}
                      disabled={selectedEntries.length === 0 || saving}
                      className="flex-1 inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl text-sm font-semibold text-white transition-all disabled:opacity-50"
                      style={{ background: 'linear-gradient(135deg, #4f46e5, #6366f1)' }}>
                      {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
                      {saving
                        ? 'Guardando...'
                        : selectedEntries.length === 0
                        ? 'Selecciona al menos uno'
                        : `${currentItems.length === 0 ? 'Asignar' : 'Agregar'} ${selectedList.length} registro${selectedList.length !== 1 ? 's' : ''}`
                      }
                    </button>
                </div>
            </div>
          </div>
        );
      })()}
      {createLocationOpen && (
        <div
          className="fixed inset-0 z-[60] flex items-center justify-center bg-black/50 p-4 backdrop-blur-sm"
          onKeyDown={event => {
            if (event.key === 'Escape' && !savingNewLocation) setCreateLocationOpen(false);
          }}
        >
          <form
            role="dialog"
            aria-modal="true"
            aria-labelledby="create-location-title"
            onSubmit={event => void handleCreateLocation(event)}
            className="w-full max-w-lg overflow-hidden rounded-2xl border border-gray-100 bg-white shadow-2xl"
          >
            <div className="flex items-center justify-between border-b border-gray-100 px-6 py-4">
              <div className="flex items-center gap-3">
                <div className="rounded-xl bg-indigo-100 p-2">
                  <MapPin className="h-4 w-4 text-indigo-600" />
                </div>
                <div>
                  <h2 id="create-location-title" className="text-base font-bold text-gray-900">Crear locación</h2>
                  <p className="mt-0.5 text-xs text-gray-500">Se guardará en la tabla de locaciones.</p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setCreateLocationOpen(false)}
                disabled={savingNewLocation}
                aria-label="Cerrar formulario"
                className="rounded-xl p-2 text-gray-400 transition hover:bg-gray-100 hover:text-gray-600 disabled:opacity-50"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <div className="space-y-4 p-6">
              <div>
                <label htmlFor="new-location-rack" className="mb-1.5 block text-xs font-bold uppercase tracking-wide text-gray-600">Rack</label>
                <input
                  id="new-location-rack"
                  name="new_location_rack"
                  list="existing-rack-options"
                  type="text"
                  required
                  maxLength={10}
                  autoComplete="off"
                  value={newLocationRack}
                  onChange={event => setNewLocationRack(event.target.value.toUpperCase())}
                  placeholder="Ej. A o TIENDAS"
                  className="w-full rounded-xl border border-gray-200 bg-gray-50 px-3.5 py-2.5 text-sm uppercase text-gray-800 outline-none transition placeholder:normal-case placeholder:text-gray-400 focus:border-indigo-400 focus:bg-white focus:ring-2 focus:ring-indigo-100"
                />
                <datalist id="existing-rack-options">
                  {racks.filter(rack => rack !== 'ALL').map(rack => <option key={rack} value={rack} />)}
                </datalist>
              </div>

              <div>
                <label htmlFor="new-location-code" className="mb-1.5 block text-xs font-bold uppercase tracking-wide text-gray-600">Código de locación</label>
                <input
                  id="new-location-code"
                  name="new_location_code"
                  type="text"
                  required
                  maxLength={20}
                  autoComplete="off"
                  value={newLocationCode}
                  onChange={event => setNewLocationCode(event.target.value.toUpperCase())}
                  placeholder="Ej. A-49"
                  className="w-full rounded-xl border border-gray-200 bg-gray-50 px-3.5 py-2.5 text-sm uppercase text-gray-800 outline-none transition placeholder:normal-case placeholder:text-gray-400 focus:border-indigo-400 focus:bg-white focus:ring-2 focus:ring-indigo-100"
                />
                <p className="mt-1 text-xs text-gray-400">Debe ser único y tener máximo 20 caracteres.</p>
              </div>

              <div>
                <label htmlFor="new-location-description" className="mb-1.5 block text-xs font-bold uppercase tracking-wide text-gray-600">Descripción <span className="font-normal normal-case text-gray-400">(opcional)</span></label>
                <textarea
                  id="new-location-description"
                  name="new_location_description"
                  maxLength={500}
                  rows={3}
                  value={newLocationDescription}
                  onChange={event => setNewLocationDescription(event.target.value)}
                  placeholder="Agrega una referencia para esta locación..."
                  className="w-full resize-y rounded-xl border border-gray-200 bg-gray-50 px-3.5 py-2.5 text-sm text-gray-800 outline-none transition placeholder:text-gray-400 focus:border-indigo-400 focus:bg-white focus:ring-2 focus:ring-indigo-100"
                />
              </div>

              {createLocationError && (
                <div role="alert" className="flex items-start gap-2 rounded-xl border border-red-200 bg-red-50 px-3.5 py-3 text-sm text-red-700">
                  <AlertTriangle className="mt-0.5 h-4 w-4 flex-shrink-0" />
                  <span>{createLocationError}</span>
                </div>
              )}
            </div>

            <div className="flex justify-end gap-3 border-t border-gray-100 px-6 py-4">
              <button
                type="button"
                onClick={() => setCreateLocationOpen(false)}
                disabled={savingNewLocation}
                className="rounded-xl border border-gray-200 bg-white px-4 py-2.5 text-sm font-semibold text-gray-700 transition hover:bg-gray-50 disabled:opacity-50"
              >
                Cancelar
              </button>
              <button
                type="submit"
                disabled={savingNewLocation}
                className="inline-flex items-center gap-2 rounded-xl bg-indigo-600 px-4 py-2.5 text-sm font-bold text-white transition hover:bg-indigo-700 disabled:cursor-not-allowed disabled:opacity-60"
              >
                {savingNewLocation ? <Loader2 className="h-4 w-4 animate-spin" /> : <Plus className="h-4 w-4" />}
                {savingNewLocation ? 'Guardando...' : 'Crear locación'}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}

/* ════════════════════════════════════════════════════
   CELDA DE LOCACIÓN — muestra sub-cuadros internos
════════════════════════════════════════════════════ */
function LocationCell({
  loc, colors, onAssign, onDetail,
}: {
  loc: Location;
  colors: { bg: string; border: string; text: string; badge: string };
  onAssign: () => void;
  onDetail: () => void;
}) {
  const items = loc.items ?? [];
  const partGroups = groupLocationItems(items);
  const uniquePartCount = partGroups.length;
  const isOccupied = items.length > 0;
  const hasManyPartNumbers = uniquePartCount >= PART_NUMBER_WARNING_THRESHOLD;
  const totalQty = items.reduce((s, i) => s + i.qty, 0);
  const totalBoxes = items.reduce((s, i) => s + i.boxes, 0);

  return (
    <div
      className={`relative rounded-xl border-2 p-2 cursor-pointer transition-all hover:scale-[1.02] active:scale-95 select-none ${
        hasManyPartNumbers
          ? 'bg-amber-50 border-amber-300 hover:bg-amber-100'
          : isOccupied
          ? 'bg-orange-50 border-orange-300 hover:bg-orange-100'
          : 'bg-white border-gray-200 hover:border-indigo-300 hover:bg-indigo-50'
      }`}
      onClick={isOccupied ? onDetail : onAssign}
      title={isOccupied
        ? `${loc.location_code} — ${uniquePartCount} números de parte distintos · QTY: ${totalQty} · Cajas: ${totalBoxes}`
        : `${loc.location_code} — Disponible · Clic para asignar`}
    >
      {/* Indicador de estado */}
      <div className={`absolute top-1 right-1 h-2 w-2 rounded-full ${
        hasManyPartNumbers ? 'bg-amber-500' : isOccupied ? 'bg-orange-400' : 'bg-emerald-400'
      }`} />

      {/* Código de locación */}
      <p className={`text-xs font-bold leading-tight ${
        hasManyPartNumbers ? 'text-amber-700' : isOccupied ? 'text-orange-700' : 'text-gray-600'
      }`}>
        {loc.location_code}
      </p>

      {/* Contenido */}
      {!isOccupied ? (
        <div className="mt-1 flex justify-center">
          <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400" />
        </div>
      ) : (
        <div className="mt-1.5 space-y-1">
          {/* Sub-cuadros agrupados por número de parte */}
          {partGroups.map((group, idx) => {
            const firstItem = group.items[0];
            return (
              <div
                key={group.key}
                className={`rounded px-1 py-0.5 ${
                  idx % 2 === 0
                    ? 'bg-indigo-100 border border-indigo-200'
                    : 'bg-purple-100 border border-purple-200'
                }`}
                title={`${group.partNumber} · ingresado ${group.count} ${group.count === 1 ? 'vez' : 'veces'} · QTY total: ${group.totalQty} · Cajas totales: ${group.totalBoxes}`}
              >
                <div className="flex items-center justify-between gap-1">
                  <p className={`text-[8px] font-mono font-bold truncate leading-tight ${
                    idx % 2 === 0 ? 'text-indigo-700' : 'text-purple-700'
                  }`}>
                    {group.partNumber.length > 10 ? group.partNumber.slice(0, 10) + '…' : group.partNumber}
                  </p>
                  {group.count > 1 && (
                    <span className="flex-shrink-0 rounded bg-white/70 px-1 text-[7px] font-black text-gray-600">
                      ×{group.count}
                    </span>
                  )}
                </div>
                <div className="flex items-center gap-1 mt-0.5">
                  <span className="text-[7px] text-gray-500 font-semibold">
                    {group.totalQty} uds
                  </span>
                  <span className="text-[7px] text-purple-600 font-semibold">
                    {group.totalBoxes}cj
                  </span>
                  {group.count === 1 && firstItem.fifo_number && (
                    <span className="text-[7px] text-amber-600 font-bold">
                      F{firstItem.fifo_number}
                    </span>
                  )}
                </div>
              </div>
            );
          })}

          {/* Espacios vacíos restantes */}
          {/* Contador + totales */}
          <div className="flex items-center justify-between mt-1">
            <div className="flex items-center gap-0.5">
              <Layers className="h-2.5 w-2.5 text-gray-400" />
              <span className="text-[8px] text-gray-500 font-semibold">{uniquePartCount} números</span>
            </div>
            {hasManyPartNumbers && (
              <span className="text-[7px] font-bold text-amber-600 uppercase">MUCHOS</span>
            )}
          </div>
          {/* Totales QTY y Cajas en la celda */}
          <div className="flex gap-1 mt-0.5">
            <span className="text-[7px] font-bold text-blue-600 bg-blue-50 rounded px-1">Q:{totalQty}</span>
            <span className="text-[7px] font-bold text-purple-600 bg-purple-50 rounded px-1">C:{totalBoxes}</span>
          </div>
        </div>
      )}
    </div>
  );
}

/* ════════════════════════════════════════════════════
   GRUPO DE NÚMERO DE PARTE dentro del modal de detalle
════════════════════════════════════════════════════ */
function PartNumberGroupCard({
  group, groupIndex, loc, actionSaving, selectedItemIds, onToggleItem, onRelease, onExit, onFinalExit,
}: {
  group: PartNumberGroup;
  groupIndex: number;
  loc: Location;
  actionSaving: boolean;
  selectedItemIds: Set<number>;
  onToggleItem: (itemId: number) => void;
  onRelease: (item: LocationItem) => void;
  onExit: (item: LocationItem) => void;
  onFinalExit: (item: LocationItem) => void;
}) {
  const [expanded, setExpanded] = useState(group.count === 1);
  const colors = [
    { bg: 'bg-indigo-50', border: 'border-indigo-200', text: 'text-indigo-800', badge: 'bg-indigo-600' },
    { bg: 'bg-purple-50', border: 'border-purple-200', text: 'text-purple-800', badge: 'bg-purple-600' },
    { bg: 'bg-blue-50',   border: 'border-blue-200',   text: 'text-blue-800',   badge: 'bg-blue-600' },
    { bg: 'bg-teal-50',   border: 'border-teal-200',   text: 'text-teal-800',   badge: 'bg-teal-600' },
    { bg: 'bg-emerald-50',border: 'border-emerald-200',text: 'text-emerald-800',badge: 'bg-emerald-600' },
    { bg: 'bg-amber-50',  border: 'border-amber-200',  text: 'text-amber-800',  badge: 'bg-amber-600' },
    { bg: 'bg-rose-50',   border: 'border-rose-200',   text: 'text-rose-800',   badge: 'bg-rose-600' },
    { bg: 'bg-cyan-50',   border: 'border-cyan-200',   text: 'text-cyan-800',   badge: 'bg-cyan-600' },
  ];
  const c = colors[groupIndex % colors.length];

  return (
    <div className={`${c.bg} ${c.border} border rounded-xl p-3`}>
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-start gap-2 min-w-0">
          <span className={`${c.badge} text-white text-[10px] font-black px-1.5 py-0.5 rounded flex-shrink-0`}>
            {group.count}×
          </span>
          <div className="min-w-0">
            <p className={`text-sm font-black font-mono ${c.text} break-all`}>{group.partNumber}</p>
            <p className="text-[10px] text-gray-500 font-semibold mt-0.5">
              Ingresado {group.count} {group.count === 1 ? 'vez' : 'veces'}
            </p>
          </div>
        </div>
        {group.count > 1 && (
          <button
            type="button"
            onClick={() => setExpanded(prev => !prev)}
            className="flex-shrink-0 text-[10px] font-bold text-indigo-600 hover:text-indigo-800 underline"
            aria-expanded={expanded}
          >
            {expanded ? 'Ocultar registros' : `Ver ${group.count} registros`}
          </button>
        )}
      </div>

      <div className="grid grid-cols-2 gap-2 mt-3">
        <div className="bg-white/70 rounded-lg px-2 py-1.5">
          <p className="text-[10px] text-gray-400 font-semibold uppercase tracking-wide">QTY total</p>
          <p className={`text-base font-black ${c.text}`}>{group.totalQty.toLocaleString()}</p>
        </div>
        <div className="bg-white/70 rounded-lg px-2 py-1.5">
          <p className="text-[10px] text-gray-400 font-semibold uppercase tracking-wide">Cajas totales</p>
          <p className={`text-base font-black ${c.text}`}>{group.totalBoxes.toLocaleString()}</p>
        </div>
      </div>

      {expanded && (
        <div className="mt-3 pt-3 border-t border-black/5 space-y-3">
          {group.count > 1 && (
            <p className="text-[10px] font-bold text-gray-500 uppercase tracking-wide">
              Detalle de los {group.count} registros
            </p>
          )}
          {group.items.map((item, index) => (
            <ItemCard
              key={item.id}
              item={item}
              index={index}
              loc={loc}
              actionSaving={actionSaving}
              selected={selectedItemIds.has(item.id)}
              onToggle={() => onToggleItem(item.id)}
              onRelease={() => onRelease(item)}
              onExit={() => onExit(item)}
              onFinalExit={() => onFinalExit(item)}
            />
          ))}
        </div>
      )}
    </div>
  );
}

/* ════════════════════════════════════════════════════
   TARJETA DE ITEM dentro del modal de detalle
════════════════════════════════════════════════════ */
function ItemCard({
  item, index, loc, actionSaving, selected, onToggle, onRelease, onExit, onFinalExit,
}: {
  item: LocationItem;
  index: number;
  loc: Location;
  actionSaving: boolean;
  selected: boolean;
  onToggle: () => void;
  onRelease: () => void;
  onExit: () => void;
  onFinalExit: () => void;
}) {
  const colors = [
    { bg: 'bg-indigo-50', border: 'border-indigo-200', text: 'text-indigo-800', badge: 'bg-indigo-600' },
    { bg: 'bg-purple-50', border: 'border-purple-200', text: 'text-purple-800', badge: 'bg-purple-600' },
    { bg: 'bg-blue-50',   border: 'border-blue-200',   text: 'text-blue-800',   badge: 'bg-blue-600' },
    { bg: 'bg-teal-50',   border: 'border-teal-200',   text: 'text-teal-800',   badge: 'bg-teal-600' },
    { bg: 'bg-emerald-50',border: 'border-emerald-200',text: 'text-emerald-800',badge: 'bg-emerald-600' },
    { bg: 'bg-amber-50',  border: 'border-amber-200',  text: 'text-amber-800',  badge: 'bg-amber-600' },
    { bg: 'bg-rose-50',   border: 'border-rose-200',   text: 'text-rose-800',   badge: 'bg-rose-600' },
    { bg: 'bg-cyan-50',   border: 'border-cyan-200',   text: 'text-cyan-800',   badge: 'bg-cyan-600' },
  ];
  const c = colors[index % colors.length];

  return (
    <div className={`${c.bg} ${c.border} border rounded-xl p-3`}>
      {/* Encabezado del item */}
      <div className="flex items-start justify-between gap-2 mb-2">
        <div className="flex items-center gap-2 min-w-0">
          <input
            type="checkbox"
            checked={selected}
            onChange={onToggle}
            onClick={event => event.stopPropagation()}
            aria-label={`Seleccionar ${item.part_number}`}
            className="h-4 w-4 flex-shrink-0 rounded border-gray-300 text-indigo-600 focus:ring-indigo-500"
          />
          <span className={`${c.badge} text-white text-[10px] font-black px-1.5 py-0.5 rounded`}>
            #{index + 1}
          </span>
          <p className={`text-sm font-black font-mono ${c.text} break-all`}>{item.part_number}</p>
        </div>
        {selected && <CheckSquare className="h-4 w-4 flex-shrink-0 text-indigo-600" aria-hidden="true" />}
      </div>

      {/* Datos en grid */}
      <div className="grid grid-cols-2 gap-2 mb-3">
        {/* QTY */}
        <div className="bg-white/70 rounded-lg px-2 py-1.5">
          <div className="flex items-center gap-1 mb-0.5">
            <Boxes className="h-3 w-3 text-gray-400" />
            <p className="text-[10px] text-gray-400 font-semibold uppercase tracking-wide">QTY</p>
          </div>
          <p className={`text-base font-black ${c.text}`}>{item.qty.toLocaleString()}</p>
        </div>

        {/* Cajas */}
        <div className="bg-white/70 rounded-lg px-2 py-1.5">
          <div className="flex items-center gap-1 mb-0.5">
            <Archive className="h-3 w-3 text-gray-400" />
            <p className="text-[10px] text-gray-400 font-semibold uppercase tracking-wide">Cajas</p>
          </div>
          <p className={`text-base font-black ${c.text}`}>{item.boxes}</p>
        </div>

        {/* PO */}
        {item.po && (
          <div className="bg-white/70 rounded-lg px-2 py-1.5">
            <div className="flex items-center gap-1 mb-0.5">
              <ClipboardList className="h-3 w-3 text-gray-400" />
              <p className="text-[10px] text-gray-400 font-semibold uppercase tracking-wide">PO</p>
            </div>
            <p className={`text-xs font-bold ${c.text} truncate`}>{item.po}</p>
          </div>
        )}

        {/* FIFO inmediatamente después del PO */}
        <div className="bg-white/70 rounded-lg px-2 py-1.5">
          <div className="flex items-center gap-1 mb-0.5">
            <Hash className="h-3 w-3 text-gray-400" />
            <p className="text-[10px] text-gray-400 font-semibold uppercase tracking-wide">FIFO</p>
          </div>
          <p className={`text-base font-black ${c.text}`}>
            {item.fifo_number !== null ? `#${item.fifo_number}` : '—'}
          </p>
        </div>

        {/* Fecha */}
        <div className="bg-white/70 rounded-lg px-2 py-1.5 col-span-2">
          <div className="flex items-center gap-1 mb-0.5">
            <Calendar className="h-3 w-3 text-gray-400" />
            <p className="text-[10px] text-gray-400 font-semibold uppercase tracking-wide">Asignado</p>
          </div>
          <p className="text-xs font-semibold text-gray-600">
            {new Date(item.assigned_at).toLocaleString('es-MX', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })}
          </p>
        </div>
      </div>

      {/* Acciones del item */}
      <div className="flex gap-2">
        <button
          onClick={onRelease}
          disabled={actionSaving}
          className="flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg text-xs font-semibold border border-gray-200 bg-white text-gray-600 hover:bg-gray-50 transition-all disabled:opacity-50">
          {actionSaving ? <Loader2 className="h-3 w-3 animate-spin" /> : <Unlock className="h-3 w-3" />}
          Liberar
        </button>
        <button
          onClick={allowsFinalExit(loc.rack, loc.location_code) ? onFinalExit : onExit}
          disabled={actionSaving}
          className="flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg text-xs font-semibold border border-red-200 bg-red-50 text-red-600 hover:bg-red-100 transition-all disabled:opacity-50">
          {actionSaving ? <Loader2 className="h-3 w-3 animate-spin" /> : <LogOut className="h-3 w-3" />}
          {allowsFinalExit(loc.rack, loc.location_code) ? 'Salida definitiva' : 'Transferencia Kitteo'}
        </button>
      </div>
    </div>
  );
}
