import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  BarChart3,
  CheckCircle2,
  ChevronDown,
  ClipboardCheck,
  Clock3,
  Eye,
  FileSpreadsheet,
  FileText,
  Loader2,
  LogOut,
  MapPin,
  Package,
  Plus,
  RefreshCw,
  Search,
  Users,
  X,
} from 'lucide-react';
import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  Legend,
  Pie,
  PieChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { supabase } from '@/lib/supabase';
import type {
  PhysicalAudit,
  PhysicalAuditCounterItem,
  PhysicalAuditFinding,
  PhysicalAuditLocation,
  PhysicalAuditRackAssignment,
  PhysicalAuditStatus,
  PhysicalAuditSupervisorItem,
} from '@/lib/supabase';
import { useAuth } from '@/contexts/AuthContext';
import { downloadReportExcel, downloadReportPdf } from '@/lib/reportExport';
import type { ReportCell, ReportDefinition } from '@/lib/reportExport';

type AuditTab = 'avance' | 'resumen' | 'asignacion' | 'monitoreo' | 'resultados' | 'hallazgos';
type CounterTab = 'conteo' | 'hallazgo';
type AuditLocationSource = 'normal' | 'kitto';

type ReferenceLocation = {
  id: number;
  source: AuditLocationSource;
  rack: string;
  location_code: string;
  status: string;
};

type ReferenceItem = {
  id: number;
  source: AuditLocationSource;
  location_id: number;
  location_code: string;
  entry_id: number | null;
  part_number: string;
  description: string | null;
  po: string | null;
  qty: number;
  fifo_number: number | null;
};

type FindingCatalogPart = {
  part_number: string;
  description: string | null;
};

type AuditAssignmentDraft = {
  source: AuditLocationSource;
  rack: string;
  contador_user_id: string;
  locationIds: number[];
};

type CreateAuditForm = {
  name: string;
  description: string;
  assignments: AuditAssignmentDraft[];
};

type EntryDescription = { id: number; description: string | null };
type CounterProfile = { user_id: string; email: string | null; nombre_completo: string | null };

type AuditSummary = {
  rack: string;
  total: number;
  completed: number;
  pending: number;
  items: number;
  differences: number;
  progress: number;
};

type PhysicalAuditRecountState = {
  item_id: number;
  recount_requested: boolean;
  recount_requested_by: string | null;
  recount_requested_at: string | null;
  last_counted_by: string | null;
  last_counted_at: string | null;
};

const PAGE_SIZE = 1000;
const CHUNK_SIZE = 500;
const COUNTER_LOCATION_PAGE_SIZE = 50;
const RESULTS_PAGE_SIZE = 50;
const CHART_COLORS = ['#059669', '#d97706', '#ef4444', '#cbd5e1'];

const formatDate = (value: string | null | undefined) => {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '—' : date.toLocaleString('es-MX', { dateStyle: 'short', timeStyle: 'short' });
};

const formatStatus = (status: PhysicalAuditStatus | string) => ({
  programada: 'Programada',
  en_progreso: 'En progreso',
  completada: 'Completada',
  cerrada: 'Cerrada',
  cancelada: 'Cancelada',
  pendiente: 'Pendiente',
  correcto: 'Correcto',
  faltante: 'Faltante',
  sobrante: 'Sobrante',
  pendiente_revision: 'Pendiente de revisión',
  validado: 'Validado',
  rechazado: 'Rechazado',
  aplicado: 'Contado automáticamente',
  recontar: 'Recontar',
}[status] ?? status);

function statusClass(status: string) {
  if (['correcto', 'completada', 'validado', 'aplicado'].includes(status)) return 'bg-emerald-100 text-emerald-700 border-emerald-200';
  if (['faltante', 'sobrante', 'pendiente_revision', 'en_progreso', 'recontar'].includes(status)) return 'bg-amber-100 text-amber-700 border-amber-200';
  if (['rechazado', 'cancelada'].includes(status)) return 'bg-red-100 text-red-700 border-red-200';
  return 'bg-gray-100 text-gray-600 border-gray-200';
}

function StatusBadge({ status }: { status: string }) {
  return <span className={`inline-flex items-center rounded-full border px-2.5 py-1 text-[11px] font-bold ${statusClass(status)}`}>{formatStatus(status)}</span>;
}

function locationDisplayStatus(location: PhysicalAuditLocation) {
  return location.status;
}

function itemDisplayStatus(item: { recount_requested: boolean; status?: string; counted?: boolean }) {
  if (item.recount_requested) return 'recontar';
  if (item.status) return item.status;
  return item.counted ? 'correcto' : 'pendiente';
}

function mergeRecountStates<T extends { id: number }>(items: T[], states: PhysicalAuditRecountState[]) {
  const statesByItem = new Map(states.map(state => [state.item_id, state]));
  return items.map(item => ({
    ...item,
    ...(statesByItem.get(item.id) ?? {
      recount_requested: false,
      recount_requested_by: null,
      recount_requested_at: null,
      last_counted_by: null,
      last_counted_at: null,
    }),
  }));
}

function buildAuditItemSnapshot(
  referenceItems: ReferenceItem[],
  selectedLocations: ReferenceLocation[],
  locationIdByKey: Map<string, number>,
  entryDescriptions: Record<number, string | null>,
) {
  const selectedLocationKeys = new Set(selectedLocations.map(location => `${location.source}:${location.id}`));
  const groupedItems = new Map<string, {
    audit_location_id: number;
    part_number: string;
    description: string | null;
    expected_qty: number;
  }>();

  referenceItems.forEach(item => {
    if (!selectedLocationKeys.has(`${item.source}:${item.location_id}`)) return;
    const auditLocationId = locationIdByKey.get(`${item.source}:${item.location_code}`);
    if (auditLocationId === undefined) return;

    const partNumber = item.part_number.trim();
    const key = `${auditLocationId}:${partNumber.toUpperCase()}`;
    const entryDescription = item.entry_id === null ? null : entryDescriptions[item.entry_id];
    const description = item.description?.trim() || entryDescription?.trim() || null;
    const rawQuantity = Number(item.qty);
    const quantity = Number.isFinite(rawQuantity) ? rawQuantity : 0;
    const existing = groupedItems.get(key);

    if (existing) {
      existing.expected_qty += quantity;
      if (!existing.description && description) existing.description = description;
      return;
    }

    groupedItems.set(key, {
      audit_location_id: auditLocationId,
      part_number: partNumber,
      description,
      expected_qty: quantity,
    });
  });

  return [...groupedItems.values()].map(item => ({
    ...item,
    // Una fila consolidada puede representar varias cajas/entradas, así que
    // no se asocia a una etiqueta, entrada, PO o FIFO individual.
    location_item_id: null,
    entry_id: null,
    po: null,
    fifo_number: null,
  }));
}

async function fetchAllRows<T>(table: string, select: string) {
  const rows: T[] = [];
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await supabase.from(table).select(select).range(from, from + PAGE_SIZE - 1);
    if (error) throw error;
    rows.push(...((data ?? []) as T[]));
    if ((data ?? []).length < PAGE_SIZE) break;
  }
  return rows;
}

async function fetchAllSupervisorItems(auditId: number) {
  const rows: PhysicalAuditSupervisorItem[] = [];
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await supabase
      .rpc('physical_audit_get_supervisor_items', { p_audit_id: auditId })
      .range(from, from + PAGE_SIZE - 1);
    if (error) throw error;
    const pageRows = (data ?? []) as PhysicalAuditSupervisorItem[];
    rows.push(...pageRows);
    if (pageRows.length < PAGE_SIZE) break;
  }
  return rows;
}

async function fetchAllRecountStates(auditId: number) {
  const rows: PhysicalAuditRecountState[] = [];
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await supabase
      .rpc('physical_audit_get_item_recount_states', { p_audit_id: auditId })
      .range(from, from + PAGE_SIZE - 1);
    if (error) return { data: null, error };
    const pageRows = (data ?? []) as PhysicalAuditRecountState[];
    rows.push(...pageRows);
    if (pageRows.length < PAGE_SIZE) break;
  }
  return { data: rows, error: null };
}

async function insertInChunks(table: string, rows: unknown[]) {
  for (let index = 0; index < rows.length; index += CHUNK_SIZE) {
    const { error } = await supabase.from(table).insert(rows.slice(index, index + CHUNK_SIZE));
    if (error) throw error;
  }
}

function mergeAssignment(setForm: React.Dispatch<React.SetStateAction<CreateAuditForm>>, assignment: AuditAssignmentDraft) {
  setForm(current => {
    const existingIndex = current.assignments.findIndex(existing => existing.source === assignment.source && existing.rack === assignment.rack && existing.contador_user_id === assignment.contador_user_id);
    if (existingIndex === -1) return { ...current, assignments: [...current.assignments, assignment] };
    return {
      ...current,
      assignments: current.assignments.map((existing, index) => index === existingIndex ? { ...existing, locationIds: [...new Set([...existing.locationIds, ...assignment.locationIds])] } : existing),
    };
  });
}

export function PhysicalAuditPage({ counterOnly = false }: { counterOnly?: boolean }) {
  const { userProfile, isManager, isCounter, signOut } = useAuth();
  const isCounterView = counterOnly || isCounter;

  const [audits, setAudits] = useState<PhysicalAudit[]>([]);
  const [activeAuditId, setActiveAuditId] = useState<number | null>(null);
  const [auditLocations, setAuditLocations] = useState<PhysicalAuditLocation[]>([]);
  const [assignments, setAssignments] = useState<PhysicalAuditRackAssignment[]>([]);
  const [counterItems, setCounterItems] = useState<PhysicalAuditCounterItem[]>([]);
  const [supervisorItems, setSupervisorItems] = useState<PhysicalAuditSupervisorItem[]>([]);
  const [findings, setFindings] = useState<PhysicalAuditFinding[]>([]);
  const [counterProfiles, setCounterProfiles] = useState<CounterProfile[]>([]);
  const [userProfiles, setUserProfiles] = useState<CounterProfile[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [auditTab, setAuditTab] = useState<AuditTab>('avance');
  const [counterTab, setCounterTab] = useState<CounterTab>('conteo');
  const [selectedPartId, setSelectedPartId] = useState<number | null>(null);
  const [selectedResultId, setSelectedResultId] = useState<number | null>(null);
  const [partSearch, setPartSearch] = useState('');
  const [showCreate, setShowCreate] = useState(false);
  const [createLoading, setCreateLoading] = useState(false);
  const [referenceLocations, setReferenceLocations] = useState<ReferenceLocation[]>([]);
  const [referenceItems, setReferenceItems] = useState<ReferenceItem[]>([]);
  const [entryDescriptions, setEntryDescriptions] = useState<Record<number, string | null>>({});
  const [findingCatalog, setFindingCatalog] = useState<FindingCatalogPart[]>([]);
  const [findingCatalogLoading, setFindingCatalogLoading] = useState(false);
  const [findingCatalogLoaded, setFindingCatalogLoaded] = useState(false);
  const [findingCatalogError, setFindingCatalogError] = useState<string | null>(null);
  const findingCatalogLoadStarted = useRef(false);
  const [createForm, setCreateForm] = useState<CreateAuditForm>({ name: '', description: '', assignments: [] });
  const [showAppend, setShowAppend] = useState(false);
  const [recountNotice, setRecountNotice] = useState<string | null>(null);
  const [appendForm, setAppendForm] = useState<CreateAuditForm>({ name: '', description: '', assignments: [] });
  const [saving, setSaving] = useState(false);
  const [countInputs, setCountInputs] = useState<Record<number, string>>({});
  const [counterPage, setCounterPage] = useState(1);
  const [findingForm, setFindingForm] = useState({ partNumber: '', foundLocationId: '', foundQty: '', notes: '' });

  const activeAudit = useMemo(() => audits.find(audit => audit.id === activeAuditId) ?? null, [audits, activeAuditId]);

  useEffect(() => {
    if (!recountNotice) return;
    const timer = window.setTimeout(() => setRecountNotice(null), 10000);
    return () => window.clearTimeout(timer);
  }, [recountNotice]);

  useEffect(() => {
    setCounterPage(1);
  }, [activeAuditId]);


  const loadAudits = useCallback(async () => {
    const { data, error: auditError } = await supabase
      .from('physical_audits')
      .select('*')
      .order('created_at', { ascending: false });
    if (auditError) throw auditError;
    const nextAudits = (data ?? []) as PhysicalAudit[];
    setAudits(nextAudits);
    setActiveAuditId(current => current && nextAudits.some(audit => audit.id === current) ? current : (nextAudits[0]?.id ?? null));
    return nextAudits;
  }, []);

  const loadAuditData = useCallback(async (auditId: number | null) => {
    if (!auditId) {
      setAuditLocations([]);
      setAssignments([]);
      setCounterItems([]);
      setSupervisorItems([]);
      setFindings([]);
      setLoading(false);
      return;
    }

    setRefreshing(true);
    setError(null);
    try {
      const locationsPromise = supabase
        .from('physical_audit_locations')
        .select('*')
        .eq('audit_id', auditId)
        .order('rack')
        .order('location_code');
      const recountStatesPromise = fetchAllRecountStates(auditId);

      if (isCounterView) {
        const [locationsResult, itemsResult, recountStatesResult] = await Promise.all([
          locationsPromise,
          supabase.rpc('physical_audit_get_counter_items', { p_audit_id: auditId }),
          recountStatesPromise,
        ]);
        if (locationsResult.error) throw locationsResult.error;
        if (itemsResult.error) throw itemsResult.error;
        if (recountStatesResult.error) console.warn('No se pudo cargar el estado individual de recuento:', recountStatesResult.error.message);
        const recountStates = recountStatesResult.error ? [] : (recountStatesResult.data ?? []) as PhysicalAuditRecountState[];
        setAuditLocations((locationsResult.data ?? []) as PhysicalAuditLocation[]);
        setCounterItems(mergeRecountStates((itemsResult.data ?? []) as PhysicalAuditCounterItem[], recountStates));
        setSupervisorItems([]);
        setAssignments([]);
        setFindings([]);
      } else {
        const [locationsResult, assignmentsResult, supervisorItemsResult, findingsResult, recountStatesResult] = await Promise.all([
          locationsPromise,
          supabase.from('physical_audit_rack_assignments').select('*').eq('audit_id', auditId).order('rack'),
          fetchAllSupervisorItems(auditId),
          supabase.rpc('physical_audit_get_supervisor_findings', { p_audit_id: auditId }),
          recountStatesPromise,
        ]);
        if (locationsResult.error) throw locationsResult.error;
        if (assignmentsResult.error) throw assignmentsResult.error;
        if (findingsResult.error) throw findingsResult.error;
        if (recountStatesResult.error) console.warn('No se pudo cargar el estado individual de recuento:', recountStatesResult.error.message);
        const recountStates = recountStatesResult.error ? [] : (recountStatesResult.data ?? []) as PhysicalAuditRecountState[];
        setAuditLocations((locationsResult.data ?? []) as PhysicalAuditLocation[]);
        setAssignments((assignmentsResult.data ?? []) as PhysicalAuditRackAssignment[]);
        setSupervisorItems(mergeRecountStates(supervisorItemsResult, recountStates));
        setFindings((findingsResult.data ?? []) as PhysicalAuditFinding[]);
        setCounterItems([]);
      }
    } catch (loadError) {
      console.error('Error cargando auditoría:', loadError);
      setError(loadError instanceof Error ? loadError.message : 'No se pudo cargar la auditoría.');
    } finally {
      setRefreshing(false);
      setLoading(false);
    }
  }, [isCounterView]);

  useEffect(() => {
    let mounted = true;
    setLoading(true);
    void loadAudits()
      .catch(loadError => {
        if (!mounted) return;
        console.error('Error cargando auditorías:', loadError);
        setError(loadError instanceof Error ? loadError.message : 'No se pudieron cargar las auditorías.');
        setLoading(false);
      });
    return () => { mounted = false; };
  }, [loadAudits]);

  useEffect(() => {
    void loadAuditData(activeAuditId);
  }, [activeAuditId, loadAuditData]);

  const loadCounterProfiles = useCallback(async () => {
    const { data, error: countersError } = await supabase
      .from('usuarioalmacen')
      .select('user_id, email, nombre_completo')
      .eq('rol', 'contador')
      .eq('activo', true)
      .order('nombre_completo');
    if (countersError) throw countersError;
    const profiles = (data ?? []).filter(row => row.user_id).map(row => row as CounterProfile);
    setCounterProfiles(profiles);
    return profiles;
  }, []);

  const loadUserProfiles = useCallback(async () => {
    const { data, error: profilesError } = await supabase
      .from('usuarioalmacen')
      .select('user_id, email, nombre_completo')
      .order('nombre_completo');
    if (profilesError) throw profilesError;
    const profiles = (data ?? []).filter(row => row.user_id).map(row => row as CounterProfile);
    setUserProfiles(profiles);
    return profiles;
  }, []);

  useEffect(() => {
    if (!isManager) return;
    void Promise.all([loadCounterProfiles(), loadUserProfiles()]).catch(loadError => {
      console.error('Error cargando contadores:', loadError);
    });
  }, [isManager, loadCounterProfiles, loadUserProfiles]);

  useEffect(() => {
    if (isCounterView || !activeAuditId) return;
    const channel = supabase
      .channel(`physical-audit-${activeAuditId}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'physical_audit_items' }, () => {
        void loadAuditData(activeAuditId);
      })
      .on('postgres_changes', { event: '*', schema: 'public', table: 'physical_audit_locations', filter: `audit_id=eq.${activeAuditId}` }, () => {
        void loadAuditData(activeAuditId);
      })
      .on('postgres_changes', { event: '*', schema: 'public', table: 'physical_audit_findings', filter: `audit_id=eq.${activeAuditId}` }, () => {
        void loadAuditData(activeAuditId);
      })
      .subscribe();

    return () => {
      void supabase.removeChannel(channel);
    };
  }, [activeAuditId, isCounterView, loadAuditData]);

  const loadReferenceData = useCallback(async () => {
    setCreateLoading(true);
    try {
      const [normalLocations, normalItems, kittoLocations, kittoItems] = await Promise.all([
        fetchAllRows<Omit<ReferenceLocation, 'source'>>('locations', 'id, rack, location_code, status'),
        fetchAllRows<Omit<ReferenceItem, 'source' | 'description'>>('location_items', 'id, location_id, location_code, entry_id, part_number, po, qty, fifo_number'),
        fetchAllRows<Omit<ReferenceLocation, 'source'>>('kitteo_locations', 'id, rack, location_code, status'),
        fetchAllRows<Omit<ReferenceItem, 'source'>>('kitteo_location_items', 'id, location_id, location_code, entry_id, part_number, description, po, qty, fifo_number'),
        loadCounterProfiles(),
      ]);
      const locations: ReferenceLocation[] = [
        ...normalLocations.map(location => ({ ...location, source: 'normal' as const })),
        ...kittoLocations.map(location => ({ ...location, source: 'kitto' as const })),
      ];
      const items: ReferenceItem[] = [
        ...normalItems.map(item => ({ ...item, source: 'normal' as const, description: null })),
        ...kittoItems.map(item => ({ ...item, source: 'kitto' as const })),
      ];
      setReferenceLocations(locations);
      setReferenceItems(items);
      const entryIds = [...new Set(items.map(item => item.entry_id).filter((id): id is number => id !== null))];
      const descriptions: Record<number, string | null> = {};
      for (let index = 0; index < entryIds.length; index += CHUNK_SIZE) {
        const { data, error: entryError } = await supabase
          .from('entries')
          .select('id, description')
          .in('id', entryIds.slice(index, index + CHUNK_SIZE));
        if (entryError) throw entryError;
        ((data ?? []) as EntryDescription[]).forEach(row => { descriptions[row.id] = row.description; });
      }
      setEntryDescriptions(descriptions);
    } catch (loadError) {
      console.error('Error cargando datos para nueva auditoría:', loadError);
      setError(loadError instanceof Error ? loadError.message : 'No se pudieron cargar racks y contadores.');
    } finally {
      setCreateLoading(false);
    }
  }, [loadCounterProfiles]);

  const loadFindingCatalog = useCallback(async () => {
    if (findingCatalogLoaded || findingCatalogLoadStarted.current) return;
    findingCatalogLoadStarted.current = true;
    setFindingCatalogLoading(true);
    setFindingCatalogError(null);

    try {
      const [catalogRows, normalItems, kitteoItems] = await Promise.all([
        fetchAllRows<{ inventory_id: string; description: string | null }>('parts_catalog', 'inventory_id, description'),
        fetchAllRows<{ part_number: string }>('location_items', 'part_number'),
        fetchAllRows<{ part_number: string; description: string | null }>('kitteo_location_items', 'part_number, description'),
      ]);
      const partsByNumber = new Map<string, FindingCatalogPart>();
      const addPart = (partNumber: string | null | undefined, description?: string | null) => {
        const cleanPartNumber = partNumber?.trim() ?? '';
        if (!cleanPartNumber) return;
        const key = cleanPartNumber.toLocaleUpperCase('es-MX');
        const cleanDescription = description?.trim() || null;
        const existing = partsByNumber.get(key);
        if (existing) {
          if (!existing.description && cleanDescription) existing.description = cleanDescription;
          return;
        }
        partsByNumber.set(key, { part_number: cleanPartNumber, description: cleanDescription });
      };

      catalogRows.forEach(row => addPart(row.inventory_id, row.description));
      normalItems.forEach(item => addPart(item.part_number));
      kitteoItems.forEach(item => addPart(item.part_number, item.description));
      counterItems.forEach(item => addPart(item.part_number, item.description));

      setFindingCatalog([...partsByNumber.values()].sort((a, b) => a.part_number.localeCompare(b.part_number, 'es', { numeric: true, sensitivity: 'base' })));
      setFindingCatalogLoaded(true);
    } catch (loadError) {
      console.error('Error cargando el catálogo para reportar hallazgos:', loadError);
      setFindingCatalogError(loadError instanceof Error ? loadError.message : 'No se pudo cargar el catálogo de números de parte.');
      findingCatalogLoadStarted.current = false;
    } finally {
      setFindingCatalogLoading(false);
    }
  }, [counterItems, findingCatalogLoaded]);

  useEffect(() => {
    if ((showCreate || showAppend) && isManager) void loadReferenceData();
  }, [showCreate, showAppend, isManager, loadReferenceData]);

  const rackSummary = useMemo<AuditSummary[]>(() => {
    const byRack = new Map<string, AuditSummary>();
    auditLocations.forEach(location => {
      const current = byRack.get(location.rack) ?? { rack: location.rack, total: 0, completed: 0, pending: 0, items: 0, differences: 0, progress: 0 };
      current.total += 1;
      if (location.status === 'completada') current.completed += 1;
      else current.pending += 1;
      byRack.set(location.rack, current);
    });
    supervisorItems.forEach(item => {
      const current = byRack.get(item.rack) ?? { rack: item.rack, total: 0, completed: 0, pending: 0, items: 0, differences: 0, progress: 0 };
      current.items += 1;
      if (item.difference_qty !== null && item.difference_qty !== 0) current.differences += 1;
      byRack.set(item.rack, current);
    });
    return [...byRack.values()].map(row => ({ ...row, progress: row.total ? Math.round((row.completed / row.total) * 100) : 0 })).sort((a, b) => a.rack.localeCompare(b.rack));
  }, [auditLocations, supervisorItems]);

  const totalLocations = auditLocations.length;
  const completedLocations = auditLocations.filter(location => location.status === 'completada').length;
  const totalItems = supervisorItems.length;
  const countedItems = supervisorItems.filter(item => item.found_qty !== null).length;
  const expectedUnits = supervisorItems.reduce((sum, item) => sum + (item.expected_qty ?? 0), 0);
  const foundUnits = supervisorItems.reduce((sum, item) => sum + (item.found_qty ?? 0), 0);
  const differenceUnits = supervisorItems.reduce((sum, item) => sum + (item.difference_qty ?? 0), 0);
  const correctItems = supervisorItems.filter(item => item.status === 'correcto').length;
  const differenceItems = supervisorItems.filter(item => item.status === 'faltante' || item.status === 'sobrante').length;
  const pendingItems = supervisorItems.filter(item => item.status === 'pendiente').length;
  const progress = totalLocations ? Math.round((completedLocations / totalLocations) * 100) : 0;

  const selectedPart = useMemo(() => supervisorItems.find(item => item.id === selectedPartId) ?? supervisorItems[0] ?? null, [supervisorItems, selectedPartId]);
  const filteredSupervisorItems = useMemo(() => {
    const term = partSearch.trim().toLowerCase();
    if (!term) return supervisorItems;
    return supervisorItems.filter(item => [item.part_number, item.description, item.location_code, item.rack, item.po].some(value => String(value ?? '').toLowerCase().includes(term)));
  }, [partSearch, supervisorItems]);

  const submitCount = async (item: PhysicalAuditCounterItem) => {
    const rawValue = countInputs[item.id] ?? (item.found_qty === null ? '' : String(item.found_qty));
    if (rawValue.trim() === '' || Number.isNaN(Number(rawValue)) || Number(rawValue) < 0) {
      window.alert('Captura una cantidad válida. Puedes registrar 0.');
      return;
    }
    setSaving(true);
    const { error: countError } = await supabase.rpc('physical_audit_record_count', {
      p_item_id: item.id,
      p_found_qty: Math.floor(Number(rawValue)),
      p_notes: item.notes ?? null,
    });
    if (countError) window.alert(`No se pudo registrar el conteo: ${countError.message}`);
    else await loadAuditData(activeAuditId);
    setSaving(false);
  };

  const completeLocation = async (location: PhysicalAuditLocation) => {
    setSaving(true);
    const { error: completeError } = await supabase.rpc('physical_audit_complete_location', { p_audit_location_id: location.id });
    if (completeError) window.alert(completeError.message);
    else await loadAuditData(activeAuditId);
    setSaving(false);
  };

  const requestRecount = async (item: PhysicalAuditSupervisorItem) => {
    const location = auditLocations.find(row => row.id === item.audit_location_id);
    if (!location || item.recount_requested) return;
    if (!window.confirm(`¿Solicitar recuento únicamente de ${item.part_number} en la locación ${location.location_code}? Los demás números de parte no cambiarán.`)) return;

    setSaving(true);
    try {
      const { error: recountError } = await supabase.rpc('physical_audit_request_item_recount', {
        p_item_id: item.id,
      });
      if (recountError) {
        window.alert(`No se pudo solicitar el recuento: ${recountError.message}`);
        return;
      }

      setSelectedResultId(null);
      setCountInputs(current => {
        const next = { ...current };
        delete next[item.id];
        return next;
      });
      await loadAuditData(activeAuditId);
      window.alert(`El número de parte ${item.part_number} volvió a la lista del contador con estado Recontar. Los demás artículos de ${location.location_code} permanecen sin cambios.`);
    } finally {
      setSaving(false);
    }
  };

  const submitFinding = async () => {
    const selectedPart = findingCatalog.find(part => part.part_number.toLocaleUpperCase('es-MX') === findingForm.partNumber.toLocaleUpperCase('es-MX'));
    const partNumberKey = findingForm.partNumber.toLocaleUpperCase('es-MX');
    const auditLocation = auditLocations.find(location => location.id === Number(findingForm.foundLocationId) && location.status !== 'omitida') ?? null;
    const matchingLocationItem = auditLocation
      ? counterItems.find(item => item.audit_location_id === auditLocation.id && item.part_number.toLocaleUpperCase('es-MX') === partNumberKey) ?? null
      : null;
    const matchingAuditItem = matchingLocationItem ?? counterItems.find(item => item.part_number.toLocaleUpperCase('es-MX') === partNumberKey) ?? null;
    const matchingAuditLocation = matchingAuditItem ? auditLocations.find(location => location.id === matchingAuditItem.audit_location_id) ?? null : null;
    const foundQty = Number(findingForm.foundQty);
    if (!activeAuditId || !selectedPart || !auditLocation || findingForm.foundQty.trim() === '' || !Number.isFinite(foundQty) || foundQty < 0) {
      window.alert('Selecciona el número de parte, una locación asignada y una cantidad válida.');
      return;
    }
    setSaving(true);
    const { error: findingError } = await supabase.rpc('physical_audit_report_finding', {
      p_audit_id: activeAuditId,
      p_audit_location_id: auditLocation.id,
      p_part_number: selectedPart.part_number,
      p_description: selectedPart.description || matchingAuditItem?.description || null,
      p_expected_location_code: matchingAuditLocation?.location_code ?? null,
      p_found_location_code: auditLocation.location_code,
      p_found_rack: auditLocation.rack,
      p_found_qty: Math.floor(foundQty),
      p_po: matchingLocationItem?.po ?? null,
      p_fifo_number: matchingLocationItem?.fifo_number ?? null,
      p_notes: findingForm.notes.trim() || null,
      p_expected_location_id: matchingAuditLocation?.source === 'normal' ? matchingAuditLocation.location_id : null,
      p_expected_location_item_id: null,
      p_found_location_id: auditLocation.source === 'normal' ? auditLocation.location_id : null,
    });
    if (findingError) window.alert(`No se pudo enviar el hallazgo: ${findingError.message}`);
    else {
      setFindingForm({ partNumber: '', foundLocationId: '', foundQty: '', notes: '' });
      window.alert('Hallazgo registrado y contabilizado automáticamente. Aparece en Material encontrado.');
      await loadAuditData(activeAuditId);
    }
    setSaving(false);
  };

  const reviewFinding = async (finding: PhysicalAuditFinding, status: 'validado' | 'rechazado') => {
    if (!userProfile?.user_id) return;
    const reviewNotes = window.prompt(status === 'validado' ? 'Nota de validación (opcional):' : 'Motivo del rechazo (opcional):', finding.review_notes ?? '') ?? finding.review_notes ?? null;
    const { error: reviewError } = await supabase
      .from('physical_audit_findings')
      .update({ status, reviewed_by: userProfile.user_id, reviewed_at: new Date().toISOString(), review_notes: reviewNotes })
      .eq('id', finding.id);
    if (reviewError) window.alert(`No se pudo actualizar el hallazgo: ${reviewError.message}`);
    else await loadAuditData(activeAuditId);
  };

  const addAssignment = (assignment: AuditAssignmentDraft) => {
    mergeAssignment(setCreateForm, assignment);
  };

  const removeAssignment = (index: number) => {
    setCreateForm(current => ({ ...current, assignments: current.assignments.filter((_, assignmentIndex) => assignmentIndex !== index) }));
  };

  const addAppendAssignment = (assignment: AuditAssignmentDraft) => {
    mergeAssignment(setAppendForm, assignment);
  };

  const removeAppendAssignment = (index: number) => {
    setAppendForm(current => ({ ...current, assignments: current.assignments.filter((_, assignmentIndex) => assignmentIndex !== index) }));
  };

  const openAppend = () => {
    setAppendForm({ name: '', description: '', assignments: [] });
    setShowAppend(true);
  };

  const removeExistingAssignment = async (assignment: PhysicalAuditRackAssignment) => {
    if (!window.confirm(`¿Desasignar Rack ${assignment.rack} de este contador? Sus locaciones volverán a estar disponibles para una nueva asignación.`)) return;
    setSaving(true);
    const { error: removeError } = await supabase
      .from('physical_audit_rack_assignments')
      .delete()
      .eq('id', assignment.id);
    if (removeError) window.alert(`No se pudo desasignar el bloque: ${removeError.message}`);
    else await loadAuditData(activeAuditId);
    setSaving(false);
  };

  const recountBlock = async (assignment: PhysicalAuditRackAssignment) => {
    const counterName = counterProfiles.find(counter => counter.user_id === assignment.contador_user_id)?.nombre_completo
      || counterProfiles.find(counter => counter.user_id === assignment.contador_user_id)?.email
      || 'el contador';
    const blockLocations = auditLocations.filter(location => location.assignment_id === assignment.id || (location.assignment_id === null && location.source === assignment.source && location.rack === assignment.rack));
    if (blockLocations.length === 0) {
      window.alert('Este bloque ya no tiene locaciones asignadas. Actualiza la pantalla.');
      return;
    }

    setSaving(true);
    try {
      const { data, error: recountError } = await supabase.rpc('physical_audit_request_block_recount', { p_assignment_id: assignment.id });
      if (recountError) {
        window.alert(`No se pudo solicitar el recuento: ${recountError.message}`);
        return;
      }
      const result = data as { items?: number; locations?: number } | null;
      await loadAuditData(activeAuditId);
      setRecountNotice(`Recuento solicitado a ${counterName}: ${result?.locations ?? 0} locación(es) y ${result?.items ?? 0} partida(s) volvieron a su lista.`);
    } finally {
      setSaving(false);
    }
  };

  const createAudit = async () => {
    if (!createForm.name.trim() || createForm.assignments.length === 0 || createForm.assignments.some(assignment => !assignment.contador_user_id || assignment.locationIds.length === 0)) {
      window.alert('Escribe el nombre, agrega al menos un bloque de locaciones y asigna un contador a cada bloque.');
      return;
    }
    setSaving(true);
    let createdAuditId: number | null = null;
    try {
      const { data: auditData, error: auditError } = await supabase
        .from('physical_audits')
        .insert({ name: createForm.name.trim(), description: createForm.description.trim() || null, status: 'programada', created_by: userProfile?.user_id ?? null })
        .select('*')
        .single();
      if (auditError || !auditData) throw auditError ?? new Error('No se pudo crear la auditoría');
      createdAuditId = Number(auditData.id);

      const selectedLocations = referenceLocations.filter(location => createForm.assignments.some(assignment => assignment.source === location.source && assignment.locationIds.includes(location.id)));
      const assignmentsToInsert = createForm.assignments.map(assignment => ({ audit_id: createdAuditId, source: assignment.source, rack: assignment.rack, contador_user_id: assignment.contador_user_id, assigned_by: userProfile?.user_id ?? null, status: 'asignado' }));
      await insertInChunks('physical_audit_rack_assignments', assignmentsToInsert);
      const { data: insertedAssignments, error: insertedAssignmentsError } = await supabase
        .from('physical_audit_rack_assignments')
        .select('id, source, rack, contador_user_id')
        .eq('audit_id', createdAuditId);
      if (insertedAssignmentsError) throw insertedAssignmentsError;
      const assignmentIdByKey = new Map((insertedAssignments ?? []).map(row => [`${row.source}:${row.rack}:${row.contador_user_id}`, row.id]));

      const locationRows = selectedLocations.map(location => ({
        audit_id: createdAuditId,
        assignment_id: assignmentIdByKey.get(`${location.source}:${location.rack}:${createForm.assignments.find(assignment => assignment.source === location.source && assignment.rack === location.rack && assignment.locationIds.includes(location.id))?.contador_user_id}`),
        location_id: location.id,
        location_code: location.location_code,
        rack: location.rack,
        source: location.source,
        contador_user_id: createForm.assignments.find(assignment => assignment.source === location.source && assignment.locationIds.includes(location.id))?.contador_user_id,
        status: 'pendiente',
      })).filter(location => location.contador_user_id);
      await insertInChunks('physical_audit_locations', locationRows);

      if (referenceItems.some(item => selectedLocations.some(location => location.source === item.source && location.id === item.location_id))) {
        // Reemplazar audit_location_id usando el código de locación recién insertado.
        const { data: insertedLocations, error: insertedLocationsError } = await supabase
          .from('physical_audit_locations')
          .select('id, source, location_code')
          .eq('audit_id', createdAuditId);
        if (insertedLocationsError) throw insertedLocationsError;
        const locationIdByKey = new Map((insertedLocations ?? []).map(row => [`${row.source}:${row.location_code}`, row.id]));
        const finalItems = buildAuditItemSnapshot(referenceItems, selectedLocations, locationIdByKey, entryDescriptions);
        if (finalItems.length > 0) await insertInChunks('physical_audit_items', finalItems);
      }

      const { error: startError } = await supabase
        .from('physical_audits')
        .update({ status: 'en_progreso', started_at: new Date().toISOString() })
        .eq('id', createdAuditId);
      if (startError) throw startError;

      setShowCreate(false);
      setCreateForm({ name: '', description: '', assignments: [] });
      const nextAudits = await loadAudits();
      const created = nextAudits.find(audit => audit.id === createdAuditId);
      if (created) setActiveAuditId(created.id);
      window.alert('Auditoría creada y racks asignados correctamente.');
    } catch (createError) {
      console.error('Error creando auditoría:', createError);
      if (createdAuditId) await supabase.from('physical_audits').delete().eq('id', createdAuditId);
      window.alert(createError instanceof Error ? createError.message : 'No se pudo crear la auditoría.');
    } finally {
      setSaving(false);
    }
  };

  const appendBlocksToAudit = async () => {
    if (!activeAuditId || !activeAudit) return;
    if (!['programada', 'en_progreso'].includes(activeAudit.status)) {
      window.alert('Solo puedes agregar locaciones a una auditoría programada o en progreso.');
      return;
    }
    if (appendForm.assignments.length === 0 || appendForm.assignments.some(assignment => !assignment.contador_user_id || assignment.locationIds.length === 0)) {
      window.alert('Agrega al menos un bloque de locaciones y asigna un contador a cada bloque.');
      return;
    }

    setSaving(true);
    let createdAssignmentIds: number[] = [];
    try {
      const alreadyInAudit = new Set(auditLocations.map(location => `${location.source}:${location.location_id}`));
      const selectedLocations = referenceLocations.filter(location =>
        appendForm.assignments.some(assignment => assignment.source === location.source && assignment.locationIds.includes(location.id))
        && !alreadyInAudit.has(`${location.source}:${location.id}`),
      );
      if (selectedLocations.length === 0) throw new Error('Las locaciones seleccionadas ya forman parte de esta auditoría. Actualiza la pantalla e intenta de nuevo.');

      const assignmentForLocation = (location: ReferenceLocation) =>
        appendForm.assignments.find(assignment => assignment.source === location.source && assignment.locationIds.includes(location.id));

      const { data: insertedAssignments, error: assignmentsError } = await supabase
        .from('physical_audit_rack_assignments')
        .insert(appendForm.assignments.map(assignment => ({
          audit_id: activeAuditId,
          source: assignment.source,
          rack: assignment.rack,
          contador_user_id: assignment.contador_user_id,
          assigned_by: userProfile?.user_id ?? null,
          status: 'asignado',
        })))
        .select('id, source, rack, contador_user_id');
      if (assignmentsError || !insertedAssignments) throw assignmentsError ?? new Error('No se pudieron crear los bloques.');
      createdAssignmentIds = insertedAssignments.map(row => Number(row.id));
      const assignmentIdByKey = new Map(insertedAssignments.map(row => [`${row.source}:${row.rack}:${row.contador_user_id}`, Number(row.id)]));

      const locationRows = selectedLocations.map(location => {
        const assignment = assignmentForLocation(location);
        return {
          audit_id: activeAuditId,
          assignment_id: assignment ? assignmentIdByKey.get(`${assignment.source}:${assignment.rack}:${assignment.contador_user_id}`) : undefined,
          location_id: location.id,
          location_code: location.location_code,
          rack: location.rack,
          source: location.source,
          contador_user_id: assignment?.contador_user_id,
          status: 'pendiente',
        };
      }).filter(row => row.assignment_id !== undefined && row.contador_user_id);

      const locationIdByKey = new Map<string, number>();
      for (let index = 0; index < locationRows.length; index += CHUNK_SIZE) {
        const { data: insertedLocations, error: locationsError } = await supabase
          .from('physical_audit_locations')
          .insert(locationRows.slice(index, index + CHUNK_SIZE))
          .select('id, source, location_code');
        if (locationsError || !insertedLocations) throw locationsError ?? new Error('No se pudieron agregar las locaciones.');
        insertedLocations.forEach(row => locationIdByKey.set(`${row.source}:${row.location_code}`, Number(row.id)));
      }

      const finalItems = buildAuditItemSnapshot(referenceItems, selectedLocations, locationIdByKey, entryDescriptions);
      if (finalItems.length > 0) await insertInChunks('physical_audit_items', finalItems);

      if (activeAudit.status === 'programada') {
        const { error: startError } = await supabase
          .from('physical_audits')
          .update({ status: 'en_progreso', started_at: new Date().toISOString() })
          .eq('id', activeAuditId);
        if (startError) throw startError;
      }

      const addedLocations = selectedLocations.length;
      const addedBlocks = appendForm.assignments.length;
      setShowAppend(false);
      setAppendForm({ name: '', description: '', assignments: [] });
      await loadAuditData(activeAuditId);
      window.alert(`Se agregaron ${addedLocations} locaciones a la auditoría en ${addedBlocks} bloque(s). Los contadores ya pueden verlas.`);
    } catch (appendError) {
      console.error('Error agregando locaciones a la auditoría:', appendError);
      if (createdAssignmentIds.length > 0) await supabase.from('physical_audit_rack_assignments').delete().in('id', createdAssignmentIds);
      window.alert(appendError instanceof Error ? appendError.message : 'No se pudieron agregar las locaciones.');
    } finally {
      setSaving(false);
    }
  };

  const refreshAll = async () => {
    setRefreshing(true);
    try {
      await loadAudits();
      await loadAuditData(activeAuditId);
    } finally {
      setRefreshing(false);
    }
  };

  if (!isCounterView && !isManager) {
    return <div className="rounded-2xl border border-amber-200 bg-amber-50 p-8 text-center text-amber-800">No tienes permisos para acceder a Auditoría Física.</div>;
  }

  if (loading) {
    return <div className="flex min-h-[360px] items-center justify-center"><div className="flex flex-col items-center gap-3 text-gray-500"><Loader2 className="h-9 w-9 animate-spin text-indigo-600" /><span>Cargando auditorías...</span></div></div>;
  }

  if (isCounterView) {
    return <CounterAuditView
      audits={audits}
      activeAudit={activeAudit}
      auditLocations={auditLocations}
      items={counterItems}
      findingCatalog={findingCatalog}
      findingCatalogLoading={findingCatalogLoading}
      findingCatalogError={findingCatalogError}
      onLoadFindingCatalog={loadFindingCatalog}
      tab={counterTab}
      setTab={setCounterTab}
      countInputs={countInputs}
      setCountInputs={setCountInputs}
      submitCount={submitCount}
      completeLocation={completeLocation}
      findingForm={findingForm}
      setFindingForm={setFindingForm}
      submitFinding={submitFinding}
      saving={saving}
      error={error}
      refresh={refreshAll}
      refreshing={refreshing}
      userName={userProfile?.nombre_completo || userProfile?.email || 'Contador'}
      signOut={signOut}
      page={counterPage}
      setPage={setCounterPage}
    />;
  }

  const donutData = [
    { name: 'Correcto', value: correctItems },
    { name: 'Con diferencia', value: differenceItems },
    { name: 'Pendiente', value: pendingItems },
  ].filter(item => item.value > 0);

  return (
    <div className="space-y-6">
      <div className="flex flex-col justify-between gap-4 lg:flex-row lg:items-start">
        <div>
          <p className="mb-1 text-xs font-black uppercase tracking-[0.16em] text-indigo-600">Centro de control</p>
          <h2 className="text-3xl font-black tracking-tight text-gray-900">Auditoría Física</h2>
          <p className="mt-2 text-sm text-gray-500">Compara el inventario registrado contra el conteo físico por rack, locación y número de parte.</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <button type="button" onClick={() => setShowCreate(true)} className="inline-flex items-center gap-2 rounded-xl bg-indigo-600 px-4 py-2.5 text-sm font-bold text-white shadow-md transition hover:bg-indigo-700 active:scale-95"><Plus className="h-4 w-4" />Nueva auditoría</button>
          <button type="button" onClick={() => void refreshAll()} className="inline-flex items-center gap-2 rounded-xl border border-gray-200 bg-white px-4 py-2.5 text-sm font-bold text-gray-700 shadow-sm transition hover:bg-gray-50 active:scale-95"><RefreshCw className={`h-4 w-4 ${refreshing ? 'animate-spin' : ''}`} />Actualizar</button>
        </div>
      </div>

      {error && <div className="flex items-start gap-3 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700"><AlertTriangle className="mt-0.5 h-5 w-5 flex-shrink-0" /><div><strong>No se pudo cargar la auditoría</strong><p className="mt-1">{error}</p></div></div>}

      {audits.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-indigo-200 bg-white p-12 text-center shadow-sm"><ClipboardCheck className="mx-auto h-12 w-12 text-indigo-300" /><h3 className="mt-4 text-lg font-bold text-gray-800">Todavía no hay auditorías</h3><p className="mx-auto mt-2 max-w-lg text-sm text-gray-500">Crea la primera auditoría para tomar la fotografía de las locaciones y asignar racks a los contadores.</p><button type="button" onClick={() => setShowCreate(true)} className="mt-5 inline-flex items-center gap-2 rounded-xl bg-indigo-600 px-4 py-2.5 text-sm font-bold text-white"><Plus className="h-4 w-4" />Crear auditoría</button></div>
      ) : (
        <>
          <div className="flex flex-col gap-3 rounded-2xl border border-gray-100 bg-white p-4 shadow-sm md:flex-row md:items-center">
            <div className="flex items-center gap-3"><ClipboardCheck className="h-5 w-5 text-indigo-600" /><span className="text-xs font-bold uppercase tracking-wide text-gray-500">Auditoría activa</span></div>
            <select value={activeAuditId ?? ''} onChange={event => setActiveAuditId(Number(event.target.value))} className="min-w-0 flex-1 rounded-xl border border-gray-200 bg-gray-50 px-3 py-2.5 text-sm font-bold text-gray-800 focus:border-indigo-400 focus:outline-none focus:ring-2 focus:ring-indigo-100">
              {audits.map(audit => <option key={audit.id} value={audit.id}>{audit.name}</option>)}
            </select>
            {activeAudit && <StatusBadge status={activeAudit.status} />}
            <div className="flex items-center gap-2 text-xs font-bold text-emerald-700"><span className="h-2 w-2 rounded-full bg-emerald-500 shadow-[0_0_0_4px_#d1fae5]" />Actualización en vivo</div>
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
            <MetricCard icon={<MapPin className="h-5 w-5" />} label="Locaciones revisadas" value={`${completedLocations} / ${totalLocations}`} note={`${progress}% de avance`} tone="indigo" />
            <MetricCard icon={<Package className="h-5 w-5" />} label="Números de parte" value={`${countedItems} / ${totalItems}`} note="Con captura física" tone="emerald" />
            <MetricCard icon={<CheckCircle2 className="h-5 w-5" />} label="Correctos" value={correctItems.toLocaleString()} note="Sin diferencia" tone="violet" />
            <MetricCard icon={<AlertTriangle className="h-5 w-5" />} label="Diferencia acumulada" value={differenceUnits > 0 ? `+${differenceUnits}` : String(differenceUnits)} note={`${differenceItems} registros con diferencia`} tone="amber" />
          </div>

          <div className="flex max-w-full gap-1 overflow-x-auto rounded-2xl border border-gray-100 bg-white p-1.5 shadow-sm">
            <AuditTabButton active={auditTab === 'avance'} onClick={() => setAuditTab('avance')} icon={<BarChart3 className="h-4 w-4" />} label="Avance por rack" />
            <AuditTabButton active={auditTab === 'resumen'} onClick={() => setAuditTab('resumen')} icon={<ClipboardCheck className="h-4 w-4" />} label="Resumen general" />
            <AuditTabButton active={auditTab === 'asignacion'} onClick={() => setAuditTab('asignacion')} icon={<Users className="h-4 w-4" />} label="Asignar contadores" />
            <AuditTabButton active={auditTab === 'monitoreo'} onClick={() => setAuditTab('monitoreo')} icon={<Activity className="h-4 w-4" />} label="Monitoreo en vivo" />
            <AuditTabButton active={auditTab === 'resultados'} onClick={() => setAuditTab('resultados')} icon={<Eye className="h-4 w-4" />} label="Resultados" />
            <AuditTabButton active={auditTab === 'hallazgos'} onClick={() => setAuditTab('hallazgos')} icon={<AlertTriangle className="h-4 w-4" />} label="Material encontrado" />
          </div>

          {auditTab === 'avance' && <AdvanceView rackSummary={rackSummary} auditLocations={auditLocations} items={supervisorItems} filteredItems={filteredSupervisorItems} selectedPart={selectedPart} selectedPartId={selectedPartId} setSelectedPartId={setSelectedPartId} partSearch={partSearch} setPartSearch={setPartSearch} />}
          {auditTab === 'resumen' && <SummaryView rackSummary={rackSummary} totalLocations={totalLocations} completedLocations={completedLocations} totalItems={totalItems} countedItems={countedItems} expectedUnits={expectedUnits} foundUnits={foundUnits} differenceUnits={differenceUnits} correctItems={correctItems} differenceItems={differenceItems} pendingItems={pendingItems} donutData={donutData} />}
          {auditTab === 'asignacion' && <AssignmentView assignments={assignments} auditLocations={auditLocations} items={supervisorItems} counters={counterProfiles} canAppend={activeAudit ? ['programada', 'en_progreso'].includes(activeAudit.status) : false} saving={saving} onCreate={() => setShowCreate(true)} onAppend={openAppend} notice={recountNotice} onDismissNotice={() => setRecountNotice(null)} onRecount={recountBlock} onRemove={removeExistingAssignment} />}
          {auditTab === 'monitoreo' && <LiveView assignments={assignments} auditLocations={auditLocations} items={supervisorItems} />}
          {auditTab === 'resultados' && <><ResultsView items={filteredSupervisorItems} locations={auditLocations} audit={activeAudit} auditId={activeAuditId} search={partSearch} setSearch={setPartSearch} onSelect={id => { setSelectedPartId(id); setSelectedResultId(id); }} />{selectedResultId !== null && (() => { const result = supervisorItems.find(item => item.id === selectedResultId) ?? null; const resultLocation = result ? auditLocations.find(location => location.id === result.audit_location_id) ?? null : null; return result && resultLocation ? <AuditResultDetailModal item={result} location={resultLocation} audit={activeAudit} profiles={userProfiles} saving={saving} onClose={() => setSelectedResultId(null)} onRequestRecount={requestRecount} /> : null; })()}</>}
          {auditTab === 'hallazgos' && <FindingsView findings={findings} onReview={reviewFinding} />}
        </>
      )}

      {showCreate && <CreateAuditModal form={createForm} setForm={setCreateForm} counters={counterProfiles} locations={referenceLocations} loading={createLoading} saving={saving} onClose={() => setShowCreate(false)} onAddAssignment={addAssignment} onRemoveAssignment={removeAssignment} onCreate={createAudit} />}
{showAppend && activeAudit && <CreateAuditModal mode="append" auditName={activeAudit.name} existingLocationKeys={new Set(auditLocations.map(location => `${location.source}:${location.location_id}`))} form={appendForm} setForm={setAppendForm} counters={counterProfiles} locations={referenceLocations} loading={createLoading} saving={saving} onClose={() => setShowAppend(false)} onAddAssignment={addAppendAssignment} onRemoveAssignment={removeAppendAssignment} onCreate={appendBlocksToAudit} />}
    </div>
  );
}

function CounterAuditView({
  audits, activeAudit, auditLocations, items, findingCatalog, findingCatalogLoading, findingCatalogError, onLoadFindingCatalog, tab, setTab, countInputs, setCountInputs, submitCount, completeLocation, findingForm, setFindingForm, submitFinding, saving, error, refresh, refreshing, userName, signOut, page, setPage,
}: {
  audits: PhysicalAudit[];
  activeAudit: PhysicalAudit | null;
  auditLocations: PhysicalAuditLocation[];
  items: PhysicalAuditCounterItem[];
  findingCatalog: FindingCatalogPart[];
  findingCatalogLoading: boolean;
  findingCatalogError: string | null;
  onLoadFindingCatalog: () => Promise<void>;
  tab: CounterTab;
  setTab: (tab: CounterTab) => void;
  countInputs: Record<number, string>;
  setCountInputs: React.Dispatch<React.SetStateAction<Record<number, string>>>;
  submitCount: (item: PhysicalAuditCounterItem) => Promise<void>;
  completeLocation: (location: PhysicalAuditLocation) => Promise<void>;
  findingForm: { partNumber: string; foundLocationId: string; foundQty: string; notes: string };
  setFindingForm: React.Dispatch<React.SetStateAction<{ partNumber: string; foundLocationId: string; foundQty: string; notes: string }>>;
  submitFinding: () => Promise<void>;
  saving: boolean;
  error: string | null;
  refresh: () => Promise<void>;
  refreshing: boolean;
  userName: string;
  signOut: () => Promise<void>;
  page: number;
  setPage: (page: number) => void;
}) {
  const [sourceFilter, setSourceFilter] = useState<'all' | AuditLocationSource>('all');
  const sourceCounts = useMemo(() => ({
    normal: auditLocations.filter(location => location.source === 'normal').length,
    kitto: auditLocations.filter(location => location.source === 'kitto').length,
  }), [auditLocations]);
  const sourceOptions: Array<{ value: 'all' | AuditLocationSource; label: string; count: number }> = [
    { value: 'all', label: 'Todas', count: auditLocations.length },
    { value: 'normal', label: 'Almacén', count: sourceCounts.normal },
    { value: 'kitto', label: 'Kitteo', count: sourceCounts.kitto },
  ];
  const filteredLocations = useMemo(() => {
    const locations = sourceFilter === 'all' ? auditLocations : auditLocations.filter(location => location.source === sourceFilter);
    return [...locations].sort((a, b) => {
      const sourceOrder = (a.source === 'normal' ? 0 : 1) - (b.source === 'normal' ? 0 : 1);
      if (sourceOrder !== 0) return sourceOrder;
      return a.rack.localeCompare(b.rack, undefined, { numeric: true }) || a.location_code.localeCompare(b.location_code, 'es', { numeric: true });
    });
  }, [auditLocations, sourceFilter]);
  const totalPages = Math.max(1, Math.ceil(filteredLocations.length / COUNTER_LOCATION_PAGE_SIZE));
  const pageLocations = useMemo(() => {
    const start = (page - 1) * COUNTER_LOCATION_PAGE_SIZE;
    return filteredLocations.slice(start, start + COUNTER_LOCATION_PAGE_SIZE);
  }, [filteredLocations, page]);

  useEffect(() => {
    setSourceFilter('all');
    setPage(1);
  }, [activeAudit?.id, setPage]);

  useEffect(() => {
    if (page > totalPages) setPage(totalPages);
  }, [page, setPage, totalPages]);

  const completedLocations = auditLocations.filter(location => location.status === 'completada').length;
  const itemsByLocation = new Map<number, PhysicalAuditCounterItem[]>();
  items.forEach(item => {
    const locationItems = itemsByLocation.get(item.audit_location_id) ?? [];
    locationItems.push(item);
    itemsByLocation.set(item.audit_location_id, locationItems);
  });
  const grouped = pageLocations.map(location => ({
    location,
    items: itemsByLocation.get(location.id) ?? [],
  }));
  return (
    <div className="min-w-0 space-y-4 sm:space-y-6">
      {error && <div className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700"><strong>No se pudo cargar la auditoría:</strong> {error}</div>}
      {audits.length === 0 ? <>
        <div className="flex justify-end"><CounterSessionMenu userName={userName} signOut={signOut} /></div>
        <div className="rounded-2xl border border-dashed border-indigo-200 bg-white p-12 text-center shadow-sm"><ClipboardCheck className="mx-auto h-12 w-12 text-indigo-300" /><h3 className="mt-4 text-lg font-bold text-gray-800">No tienes auditorías asignadas</h3><p className="mt-2 text-sm text-gray-500">El supervisor debe asignarte un rack para comenzar.</p></div>
      </> : activeAudit && <>
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
          <MetricCard icon={<MapPin className="h-5 w-5" />} label="Locaciones terminadas" value={`${completedLocations} / ${auditLocations.length}`} note="De mis asignaciones" tone="indigo" />
          <MetricCard icon={<Package className="h-5 w-5" />} label="Números asignados" value={items.length.toLocaleString()} note={`${items.filter(item => item.counted).length} registrados`} tone="emerald" />
          <MetricCard icon={<Clock3 className="h-5 w-5" />} label="Estado" value={formatStatus(activeAudit.status)} note="Auditoría activa" tone="violet" />
        </div>
        <div className="flex flex-col gap-2 rounded-2xl border border-gray-100 bg-white p-1.5 shadow-sm md:flex-row md:items-center md:justify-between">
          <div className="flex max-w-full gap-1 overflow-x-auto">
            <AuditTabButton active={tab === 'conteo'} onClick={() => setTab('conteo')} icon={<ClipboardCheck className="h-4 w-4" />} label="Mis asignaciones" />
            <AuditTabButton active={tab === 'hallazgo'} onClick={() => { setTab('hallazgo'); void onLoadFindingCatalog(); }} icon={<AlertTriangle className="h-4 w-4" />} label="Material encontrado" />
          </div>
          <div className="flex flex-wrap items-center justify-end gap-2 px-1 pb-1 md:pb-0">
            <button type="button" onClick={() => void refresh()} className="inline-flex items-center justify-center gap-2 rounded-xl border border-gray-200 bg-white px-4 py-2.5 text-sm font-bold text-gray-700 shadow-sm transition hover:bg-gray-50"><RefreshCw className={`h-4 w-4 ${refreshing ? 'animate-spin' : ''}`} />Actualizar</button>
            <CounterSessionMenu userName={userName} signOut={signOut} />
          </div>
        </div>
        {tab === 'conteo' ? <><div className="flex flex-col justify-between gap-3 rounded-2xl border border-gray-100 bg-white px-4 py-3 shadow-sm sm:flex-row sm:items-center"><div><p className="text-xs font-black uppercase tracking-wide text-gray-500">Filtrar asignaciones por origen</p><p className="mt-1 text-xs text-gray-500">{filteredLocations.length} locaciones visibles</p></div><div className="flex flex-wrap gap-2" role="group" aria-label="Filtrar asignaciones por origen">{sourceOptions.map(option => <button key={option.value} type="button" aria-pressed={sourceFilter === option.value} disabled={option.count === 0} onClick={() => { setSourceFilter(option.value); setPage(1); }} className={`inline-flex items-center gap-2 rounded-xl border px-3 py-2 text-xs font-bold transition disabled:cursor-not-allowed disabled:opacity-40 ${sourceFilter === option.value ? 'border-indigo-200 bg-indigo-50 text-indigo-700' : 'border-gray-200 bg-white text-gray-600 hover:bg-gray-50'}`}>{option.label}<span className="rounded-full bg-white/80 px-2 py-0.5 text-[10px]">{option.count}</span></button>)}</div></div><div className="space-y-4">{grouped.map(({ location, items: locationItems }) => <CounterLocationCard key={location.id} location={location} items={locationItems} allItems={locationItems} countInputs={countInputs} setCountInputs={setCountInputs} submitCount={submitCount} completeLocation={completeLocation} saving={saving} />)}</div><CounterPagination page={page} totalPages={totalPages} locationCount={filteredLocations.length} setPage={setPage} /></> : <CounterFindingForm locations={auditLocations} catalog={findingCatalog} catalogLoading={findingCatalogLoading} catalogError={findingCatalogError} onLoadCatalog={onLoadFindingCatalog} form={findingForm} setForm={setFindingForm} onSubmit={submitFinding} saving={saving} />}
      </>}
    </div>
  );
}

function CounterSessionMenu({ userName, signOut }: { userName: string; signOut: () => Promise<void> }) {
  const [open, setOpen] = useState(false);
  return <div className="relative">
    <button type="button" onClick={() => setOpen(current => !current)} className="inline-flex items-center gap-2 rounded-xl border border-gray-200 bg-white px-3 py-2.5 text-sm font-bold text-gray-700 shadow-sm transition hover:bg-gray-50"><span className="h-2 w-2 rounded-full bg-emerald-500 shadow-[0_0_0_4px_#d1fae5]" />Sesión activa<ChevronDown className={`h-4 w-4 transition-transform ${open ? 'rotate-180' : ''}`} /></button>
    {open && <div className="absolute right-0 top-full z-30 mt-2 w-60 overflow-hidden rounded-xl border border-gray-200 bg-white text-left shadow-xl"><div className="border-b border-gray-100 px-4 py-3"><p className="truncate text-sm font-bold text-gray-800">{userName}</p><p className="mt-0.5 text-xs text-gray-500">Sesión activa</p></div><button type="button" onClick={() => void signOut()} className="flex w-full items-center gap-2 px-4 py-3 text-sm font-bold text-red-600 transition hover:bg-red-50"><LogOut className="h-4 w-4" />Cerrar sesión</button></div>}
  </div>;
}

function CounterLocationCard({ location, items, allItems, countInputs, setCountInputs, submitCount, completeLocation, saving }: { location: PhysicalAuditLocation; items: PhysicalAuditCounterItem[]; allItems: PhysicalAuditCounterItem[]; countInputs: Record<number, string>; setCountInputs: React.Dispatch<React.SetStateAction<Record<number, string>>>; submitCount: (item: PhysicalAuditCounterItem) => Promise<void>; completeLocation: (location: PhysicalAuditLocation) => Promise<void>; saving: boolean }) {
  const allCounted = allItems.every(item => item.counted);
  const countInput = (item: PhysicalAuditCounterItem) => <input type="number" min="0" placeholder="Cantidad" value={countInputs[item.id] ?? (item.found_qty === null ? '' : String(item.found_qty))} onChange={event => setCountInputs(current => ({ ...current, [item.id]: event.target.value }))} disabled={item.counted || saving} className="w-full rounded-xl border border-gray-200 bg-gray-50 px-3 py-2.5 text-center font-bold focus:border-indigo-400 focus:outline-none focus:ring-2 focus:ring-indigo-100" />;
  const registerButton = (item: PhysicalAuditCounterItem, compact = false) => <button type="button" disabled={item.counted || saving} onClick={() => void submitCount(item)} className={`shrink-0 rounded-xl bg-indigo-600 px-3 py-2.5 text-xs font-bold text-white transition hover:bg-indigo-700 disabled:cursor-not-allowed disabled:bg-gray-200 disabled:text-gray-500 ${compact ? 'min-w-[7.5rem]' : ''}`}>{item.counted ? 'Guardado' : item.recount_requested ? 'Registrar recuento' : 'Registrar'}</button>;

  return (
    <div className="min-w-0 overflow-hidden rounded-2xl border border-gray-100 bg-white shadow-sm">
      <div className="flex flex-col justify-between gap-3 border-b border-gray-100 bg-gradient-to-r from-indigo-50 to-white px-4 py-4 sm:px-5 lg:flex-row lg:items-center">
        <div className="flex min-w-0 items-center gap-3">
          <div className="shrink-0 rounded-xl bg-indigo-100 p-2.5 text-indigo-700"><MapPin className="h-5 w-5" /></div>
          <div className="min-w-0"><h3 className="truncate font-black text-gray-900">{location.location_code} <span className="font-medium text-gray-500">· {location.source === 'kitto' ? 'Kitteo' : 'Almacén'} · Rack {location.rack}</span></h3><p className="mt-1 text-xs text-gray-500">{items.length ? `${items.length} número${items.length === 1 ? '' : 's'} de parte asignado${items.length === 1 ? '' : 's'}` : 'Locación sin materiales registrados'}</p></div>
        </div>
        <div className="flex flex-wrap items-center gap-2 pl-12 sm:pl-0"><StatusBadge status={locationDisplayStatus(location)} />{location.status !== 'completada' && <button type="button" disabled={saving || !allCounted} onClick={() => void completeLocation(location)} className="inline-flex items-center gap-2 rounded-xl bg-indigo-600 px-3 py-2 text-xs font-bold text-white disabled:cursor-not-allowed disabled:opacity-40"><CheckCircle2 className="h-4 w-4" />Terminar locación</button>}</div>
      </div>

      {items.length > 0 ? <>
        <div className="space-y-3 p-3 lg:hidden">
          {items.map(item => <div key={item.id} className="rounded-xl border border-gray-100 bg-gray-50/70 p-3">
            <div className="flex items-start gap-3">
              <div className="min-w-0 flex-1"><p className="break-words font-mono text-xs font-black text-indigo-700">{item.part_number}</p><p className="mt-1 break-words text-xs leading-5 text-gray-600">{item.description || 'Sin descripción'}</p></div>
              <StatusBadge status={itemDisplayStatus(item)} />
            </div>
            <div className="mt-3 flex items-end gap-2"><label className="min-w-0 flex-1"><span className="text-[10px] font-black uppercase tracking-wide text-gray-500">Cantidad encontrada</span>{countInput(item)}</label>{registerButton(item, true)}</div>
          </div>)}
        </div>

        <div className="hidden overflow-x-auto lg:block">
          <table className="w-full table-fixed text-left text-sm">
            <thead className="bg-gray-50 text-[10px] uppercase tracking-wide text-gray-500"><tr><th className="w-[22%] px-3 py-3 xl:px-5">Número de parte</th><th className="w-[32%] px-3 py-3 xl:px-5">Descripción</th><th className="w-[22%] px-3 py-3 xl:px-5">Cantidad encontrada</th><th className="w-[14%] px-3 py-3 xl:px-5">Acción</th><th className="w-[10%] px-3 py-3 xl:px-5">Estado</th></tr></thead>
            <tbody>{items.map(item => <tr key={item.id} className="border-t border-gray-100"><td className="break-words px-3 py-3 font-mono text-xs font-bold text-indigo-700 xl:px-5 xl:py-4">{item.part_number}</td><td className="break-words px-3 py-3 text-gray-700 xl:px-5 xl:py-4">{item.description || 'Sin descripción'}</td><td className="px-3 py-3 xl:px-5 xl:py-4">{countInput(item)}</td><td className="px-3 py-3 xl:px-5 xl:py-4">{registerButton(item)}</td><td className="px-3 py-3 xl:px-5 xl:py-4"><StatusBadge status={itemDisplayStatus(item)} /></td></tr>)}</tbody>
          </table>
        </div>
      </> : <div className="px-4 py-5 text-sm text-gray-500 sm:px-5">Confirma esta locación como revisada; no hay números de parte que capturar.</div>}
      <div className="border-t border-indigo-50 bg-indigo-50/50 px-4 py-3 text-xs text-indigo-700 sm:px-5"><strong>Conteo ciego:</strong> no se muestra la cantidad esperada del sistema.</div>
    </div>
  );
}
function CounterPagination({ page, totalPages, locationCount, setPage }: { page: number; totalPages: number; locationCount: number; setPage: (page: number) => void }) {
  if (locationCount <= COUNTER_LOCATION_PAGE_SIZE) return null;
  const firstLocation = (page - 1) * COUNTER_LOCATION_PAGE_SIZE + 1;
  const lastLocation = Math.min(page * COUNTER_LOCATION_PAGE_SIZE, locationCount);
  return <div className="flex flex-col justify-between gap-3 rounded-2xl border border-gray-100 bg-white px-5 py-4 text-sm shadow-sm sm:flex-row sm:items-center"><p className="text-xs text-gray-500">Mostrando <strong className="text-gray-800">{firstLocation}–{lastLocation}</strong> de <strong className="text-gray-800">{locationCount}</strong> locaciones</p><div className="flex items-center gap-2"><button type="button" disabled={page === 1} onClick={() => setPage(Math.max(1, page - 1))} className="rounded-lg border border-gray-200 px-3 py-2 text-xs font-bold text-gray-700 transition hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-40">← Anterior</button><span className="min-w-24 text-center text-xs font-bold text-gray-600">Página {page} de {totalPages}</span><button type="button" disabled={page === totalPages} onClick={() => setPage(Math.min(totalPages, page + 1))} className="rounded-lg border border-gray-200 px-3 py-2 text-xs font-bold text-gray-700 transition hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-40">Siguiente →</button></div></div>;
}

function CounterFindingForm({ locations, catalog, catalogLoading, catalogError, onLoadCatalog, form, setForm, onSubmit, saving }: {
  locations: PhysicalAuditLocation[];
  catalog: FindingCatalogPart[];
  catalogLoading: boolean;
  catalogError: string | null;
  onLoadCatalog: () => Promise<void>;
  form: { partNumber: string; foundLocationId: string; foundQty: string; notes: string };
  setForm: React.Dispatch<React.SetStateAction<{ partNumber: string; foundLocationId: string; foundQty: string; notes: string }>>;
  onSubmit: () => Promise<void>;
  saving: boolean;
}) {
  const [partPickerOpen, setPartPickerOpen] = useState(false);
  const [partSearch, setPartSearch] = useState('');
  const selectedPart = catalog.find(part => part.part_number.toLocaleUpperCase('es-MX') === form.partNumber.toLocaleUpperCase('es-MX'));
  const filteredCatalog = useMemo(() => {
    const term = partSearch.trim().toLocaleLowerCase('es-MX');
    if (!term) return catalog;
    return catalog.filter(part => part.part_number.toLocaleLowerCase('es-MX').includes(term) || (part.description ?? '').toLocaleLowerCase('es-MX').includes(term));
  }, [catalog, partSearch]);
  const availableLocations = useMemo(() => locations
    .filter(location => location.status !== 'omitida')
    .sort((a, b) => a.location_code.localeCompare(b.location_code, 'es', { numeric: true }) || a.rack.localeCompare(b.rack, 'es', { numeric: true })),
  [locations]);

  useEffect(() => {
    if (!partPickerOpen) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setPartPickerOpen(false);
    };
    window.addEventListener('keydown', closeOnEscape);
    return () => window.removeEventListener('keydown', closeOnEscape);
  }, [partPickerOpen]);

  const openPartPicker = () => {
    setPartSearch('');
    setPartPickerOpen(true);
    void onLoadCatalog();
  };

  return (
    <>
      <div className="space-y-5">
        <div className="rounded-2xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-800"><strong>¿Cuándo usarlo?</strong><br />Cuando encuentres físicamente un número de parte que no corresponde a la locación asignada.</div>
        <div className="rounded-2xl border border-gray-100 bg-white p-5 shadow-sm">
          <div className="mb-5 flex items-start justify-between gap-3">
            <div><h3 className="text-lg font-black text-gray-900">Registrar número de parte encontrado</h3><p className="mt-1 text-sm text-gray-500">El supervisor revisará el hallazgo antes de cambiar la ubicación.</p></div>
            <span className="rounded-full bg-violet-100 px-3 py-1 text-xs font-bold text-violet-700">Requiere revisión</span>
          </div>
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
            <Field label="Número de parte encontrado">
              <button type="button" onClick={openPartPicker} aria-haspopup="dialog" aria-expanded={partPickerOpen} className="field-input flex w-full items-center justify-between gap-3 text-left">
                <span className={selectedPart ? 'font-mono font-bold text-indigo-700' : 'text-gray-400'}>{selectedPart?.part_number ?? 'Buscar y seleccionar número de parte'}</span>
                <Search className="h-4 w-4 shrink-0 text-gray-400" />
              </button>
            </Field>
            <Field label="Descripción"><input value={selectedPart?.description ?? ''} readOnly className="field-input bg-gray-50 text-gray-500" placeholder="Aparece automáticamente" /></Field>
            <Field label="Locación asignada donde se encontró"><select required value={form.foundLocationId} onChange={event => setForm(current => ({ ...current, foundLocationId: event.target.value }))} className="field-input"><option value="">Seleccionar locación asignada</option>{availableLocations.map(location => <option key={location.id} value={location.id}>{location.location_code} · Rack {location.rack} · {location.source === 'kitto' ? 'Kitteo' : 'Almacén'}</option>)}</select></Field>
            <Field label="Cantidad encontrada"><input type="number" min="0" value={form.foundQty} onChange={event => setForm(current => ({ ...current, foundQty: event.target.value }))} className="field-input" placeholder="Cantidad" /></Field>
            <div className="md:col-span-2"><Field label="Comentario opcional"><textarea value={form.notes} onChange={event => setForm(current => ({ ...current, notes: event.target.value }))} className="field-input min-h-24 py-3" placeholder="Agrega una nota para el supervisor..." /></Field></div>
          </div>
          <div className="mt-5 flex justify-end"><button type="button" disabled={saving} onClick={() => void onSubmit()} className="inline-flex items-center gap-2 rounded-xl bg-indigo-600 px-4 py-2.5 text-sm font-bold text-white disabled:opacity-50"><Plus className="h-4 w-4" />Enviar hallazgo</button></div>
        </div>
      </div>

      {partPickerOpen && <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4 backdrop-blur-sm" role="dialog" aria-modal="true" aria-label="Buscar número de parte">
        <div className="flex max-h-[90vh] w-full max-w-4xl flex-col overflow-hidden rounded-2xl bg-white shadow-2xl">
          <div className="flex items-start justify-between gap-4 border-b border-gray-100 px-5 py-4 sm:px-6">
            <div><p className="text-xs font-black uppercase tracking-[0.14em] text-indigo-600">Catálogo completo</p><h3 className="mt-1 text-xl font-black text-gray-900">Buscar número de parte</h3><p className="mt-1 text-sm text-gray-500">Busca entre todos los números de parte registrados.</p></div>
            <button type="button" onClick={() => setPartPickerOpen(false)} className="rounded-xl p-2 text-gray-400 hover:bg-gray-100 hover:text-gray-700" aria-label="Cerrar búsqueda"><X className="h-5 w-5" /></button>
          </div>
          <div className="border-b border-gray-100 p-4 sm:px-6">
            <div className="relative"><Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-gray-400" /><input autoFocus value={partSearch} onChange={event => setPartSearch(event.target.value)} placeholder="Buscar por número de parte o descripción..." className="w-full rounded-xl border border-gray-200 bg-gray-50 py-3 pl-10 pr-3 text-sm focus:border-indigo-400 focus:outline-none focus:ring-2 focus:ring-indigo-100" /></div>
            <p className="mt-2 text-xs text-gray-500">{catalogLoading ? 'Cargando catálogo...' : `${filteredCatalog.length.toLocaleString()} números de parte`}</p>
          </div>
          {catalogError && <div className="mx-4 mt-4 flex items-center justify-between gap-3 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700 sm:mx-6"><span>{catalogError}</span><button type="button" onClick={() => void onLoadCatalog()} className="shrink-0 font-bold underline">Reintentar</button></div>}
          <div className="min-h-0 flex-1 overflow-y-auto p-4 sm:p-6">
            {catalogLoading ? <div className="flex items-center justify-center gap-3 py-12 text-sm text-gray-500"><Loader2 className="h-5 w-5 animate-spin text-indigo-600" />Cargando números de parte...</div> : filteredCatalog.length > 0 ? <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">{filteredCatalog.map(part => <button key={part.part_number} type="button" aria-pressed={selectedPart?.part_number === part.part_number} onClick={() => { setForm(current => ({ ...current, partNumber: part.part_number })); setPartPickerOpen(false); }} className={`rounded-xl border p-3 text-left transition hover:border-indigo-300 hover:bg-indigo-50 ${selectedPart?.part_number === part.part_number ? 'border-indigo-400 bg-indigo-50' : 'border-gray-200 bg-white'}`}><span className="block break-words font-mono text-sm font-black text-indigo-700">{part.part_number}</span><span className="mt-1 block break-words text-xs text-gray-600">{part.description || 'Sin descripción'}</span></button>)}</div> : <div className="py-12 text-center text-sm text-gray-500">{catalogError ? 'No se pudo mostrar el catálogo.' : partSearch.trim() ? 'No se encontraron números de parte con esa búsqueda.' : 'No hay números de parte registrados.'}</div>}
          </div>
          <div className="flex justify-end border-t border-gray-100 px-5 py-4 sm:px-6"><button type="button" onClick={() => setPartPickerOpen(false)} className="rounded-xl border border-gray-200 bg-white px-4 py-2.5 text-sm font-bold text-gray-700 hover:bg-gray-50">Cerrar</button></div>
        </div>
      </div>}
    </>
  );
}

function AdvanceView({ rackSummary, auditLocations, items, filteredItems, selectedPart, selectedPartId, setSelectedPartId, partSearch, setPartSearch }: { rackSummary: AuditSummary[]; auditLocations: PhysicalAuditLocation[]; items: PhysicalAuditSupervisorItem[]; filteredItems: PhysicalAuditSupervisorItem[]; selectedPart: PhysicalAuditSupervisorItem | null; selectedPartId: number | null; setSelectedPartId: (id: number) => void; partSearch: string; setPartSearch: (value: string) => void }) {
  const locationItems = auditLocations.map(location => {
    const itemsForLocation = items.filter(item => item.audit_location_id === location.id);
    return { location, items: itemsForLocation, expected: itemsForLocation.reduce((sum, item) => sum + item.expected_qty, 0), found: itemsForLocation.reduce((sum, item) => sum + (item.found_qty ?? 0), 0), difference: itemsForLocation.reduce((sum, item) => sum + (item.difference_qty ?? 0), 0) };
  });
  return <div className="space-y-5"><div className="grid grid-cols-1 gap-5 xl:grid-cols-[1.2fr_.8fr]"><div className="rounded-2xl border border-gray-100 bg-white p-5 shadow-sm"><div className="mb-4 flex items-center justify-between"><div><h3 className="font-black text-gray-900">Progreso de locaciones revisadas por rack</h3><p className="mt-1 text-xs text-gray-500">Avance de la auditoría activa por rack</p></div><span className="rounded-full bg-emerald-100 px-2.5 py-1 text-[11px] font-bold text-emerald-700">En vivo</span></div><div className="h-64"><ResponsiveContainer width="100%" height="100%"><BarChart data={rackSummary} margin={{ top: 10, right: 10, bottom: 0, left: -16 }}><CartesianGrid strokeDasharray="3 3" stroke="#e5e7eb" /><XAxis dataKey="rack" tick={{ fontSize: 11 }} /><YAxis allowDecimals={false} tick={{ fontSize: 10 }} /><Tooltip formatter={(value, name) => [value, name === 'completed' ? 'Revisadas' : 'Pendientes']} /><Legend formatter={value => value === 'completed' ? 'Revisadas' : 'Pendientes'} /><Bar dataKey="completed" name="completed" stackId="a" fill="#4f46e5" radius={[0, 0, 0, 0]} /><Bar dataKey="pending" name="pending" stackId="a" fill="#cbd5e1" radius={[5, 5, 0, 0]} /></BarChart></ResponsiveContainer></div></div><div className="rounded-2xl border border-gray-100 bg-white p-5 shadow-sm"><div className="mb-2"><h3 className="font-black text-gray-900">Estado de números de parte</h3><p className="mt-1 text-xs text-gray-500">Conteo físico registrado en la auditoría</p></div><div className="h-64"><ResponsiveContainer width="100%" height="100%"><PieChart><Pie data={[{ name: 'Correcto', value: items.filter(item => item.status === 'correcto').length }, { name: 'Diferencia', value: items.filter(item => ['faltante', 'sobrante'].includes(item.status)).length }, { name: 'Pendiente', value: items.filter(item => item.status === 'pendiente').length }].filter(row => row.value > 0)} dataKey="value" nameKey="name" cx="50%" cy="50%" innerRadius={58} outerRadius={88} paddingAngle={3}>{[0, 1, 2].map(index => <Cell key={`cell-${index}`} fill={CHART_COLORS[index]} />)}</Pie><Tooltip /><Legend /></PieChart></ResponsiveContainer></div></div></div><div className="grid grid-cols-1 gap-5 xl:grid-cols-[1.3fr_.7fr]"><div className="overflow-hidden rounded-2xl border border-gray-100 bg-white shadow-sm"><div className="flex items-center justify-between border-b border-gray-100 px-5 py-4"><div><h3 className="font-black text-gray-900">Locaciones del rack seleccionado</h3><p className="mt-1 text-xs text-gray-500">Detalle de avance por locación y cantidad</p></div><span className="rounded-full bg-indigo-100 px-2.5 py-1 text-[11px] font-bold text-indigo-700">{auditLocations.length} locaciones</span></div><div className="max-h-[430px] overflow-auto"><table className="w-full min-w-[790px] text-left text-xs"><thead className="sticky top-0 bg-gray-50 text-[10px] uppercase tracking-wide text-gray-500"><tr><th className="px-4 py-3">Locación</th><th className="px-4 py-3">Estado</th><th className="px-4 py-3">Part numbers</th><th className="px-4 py-3">Sistema</th><th className="px-4 py-3">Físico</th><th className="px-4 py-3">Diferencia</th></tr></thead><tbody>{locationItems.map(row => <tr key={row.location.id} className="border-t border-gray-100"><td className="px-4 py-3 font-mono font-bold text-indigo-700">{row.location.location_code}</td><td className="px-4 py-3"><StatusBadge status={locationDisplayStatus(row.location)} /></td><td className="px-4 py-3 font-bold text-gray-700">{row.items.length}</td><td className="px-4 py-3 font-bold text-gray-700">{row.expected.toLocaleString()}</td><td className="px-4 py-3 font-bold text-gray-700">{row.items.some(item => item.found_qty === null) ? '—' : row.found.toLocaleString()}</td><td className={`px-4 py-3 font-bold ${row.difference < 0 ? 'text-red-600' : row.difference > 0 ? 'text-emerald-700' : 'text-gray-500'}`}>{row.items.length && row.items.every(item => item.found_qty !== null) ? (row.difference > 0 ? `+${row.difference}` : row.difference) : '—'}</td></tr>)}</tbody></table></div></div><div className="overflow-hidden rounded-2xl border border-gray-100 bg-white shadow-sm"><div className="border-b border-gray-100 px-5 py-4"><h3 className="font-black text-gray-900">Números de parte registrados</h3><p className="mt-1 text-xs text-gray-500">Selecciona uno para ver su información</p><div className="relative mt-3"><Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-gray-400" /><input value={partSearch} onChange={event => setPartSearch(event.target.value)} placeholder="Buscar número de parte..." className="w-full rounded-xl border border-gray-200 bg-gray-50 py-2 pl-9 pr-3 text-xs focus:border-indigo-400 focus:outline-none" /></div></div><div className="max-h-[250px] overflow-auto"><table className="w-full text-left text-xs"><thead className="sticky top-0 bg-gray-50 text-[10px] uppercase tracking-wide text-gray-500"><tr><th className="px-4 py-3">Número de parte</th><th className="px-4 py-3">Locación</th><th className="px-4 py-3">Físico</th><th className="px-4 py-3">Estado</th></tr></thead><tbody>{filteredItems.map(item => <tr key={item.id} onClick={() => setSelectedPartId(item.id)} className={`cursor-pointer border-t border-gray-100 transition hover:bg-indigo-50 ${item.id === selectedPartId || (!selectedPartId && item.id === selectedPart?.id) ? 'bg-indigo-50' : ''}`}><td className="px-4 py-3 font-mono font-bold text-indigo-700">{item.part_number}</td><td className="px-4 py-3">{item.location_code}</td><td className="px-4 py-3 font-bold">{item.found_qty ?? '—'}</td><td className="px-4 py-3"><StatusBadge status={itemDisplayStatus(item)} /></td></tr>)}</tbody></table></div>{selectedPart && <div className="border-t border-indigo-100 bg-indigo-50/50 p-4"><p className="text-[10px] font-black uppercase tracking-[0.12em] text-indigo-600">Detalle del registro seleccionado</p><div className="mt-1 flex items-start justify-between gap-2"><div><p className="font-mono text-sm font-black text-indigo-800">{selectedPart.part_number}</p><p className="mt-1 text-xs text-gray-600">{selectedPart.description || 'Sin descripción'}</p></div><StatusBadge status={itemDisplayStatus(selectedPart)} /></div><div className="mt-3 grid grid-cols-2 gap-3 text-xs"><Detail label="Ubicación" value={`${selectedPart.location_code} · Rack ${selectedPart.rack}`} /><Detail label="PO / FIFO" value={`${selectedPart.po || '—'}${selectedPart.fifo_number !== null ? ` · FIFO ${selectedPart.fifo_number}` : ''}`} /><Detail label="Sistema" value={String(selectedPart.expected_qty)} /><Detail label="Físico" value={selectedPart.found_qty === null ? 'Pendiente' : String(selectedPart.found_qty)} /><Detail label="Diferencia" value={selectedPart.difference_qty === null ? '—' : String(selectedPart.difference_qty)} /><Detail label="Capturado" value={formatDate(selectedPart.counted_at)} /></div></div>}</div></div></div>;
}

function SummaryView({ rackSummary, totalLocations, completedLocations, totalItems, countedItems, expectedUnits, foundUnits, differenceUnits, correctItems, differenceItems, pendingItems, donutData }: { rackSummary: AuditSummary[]; totalLocations: number; completedLocations: number; totalItems: number; countedItems: number; expectedUnits: number; foundUnits: number; differenceUnits: number; correctItems: number; differenceItems: number; pendingItems: number; donutData: Array<{ name: string; value: number }> }) {
  return <div className="space-y-5"><div className="grid grid-cols-1 gap-4 md:grid-cols-3"><SimpleSummary label="Locaciones" value={`${completedLocations} / ${totalLocations}`} note="Revisadas / totales" /><SimpleSummary label="Números de parte" value={`${countedItems} / ${totalItems}`} note="Con cantidad física" /><SimpleSummary label="Unidades" value={`${foundUnits.toLocaleString()} / ${expectedUnits.toLocaleString()}`} note={`Diferencia ${differenceUnits > 0 ? '+' : ''}${differenceUnits}`} /></div><div className="grid grid-cols-1 gap-5 xl:grid-cols-2"><div className="rounded-2xl border border-gray-100 bg-white p-5 shadow-sm"><h3 className="font-black text-gray-900">Resumen por rack</h3><div className="mt-4 overflow-x-auto"><table className="w-full min-w-[570px] text-left text-xs"><thead className="bg-gray-50 text-[10px] uppercase tracking-wide text-gray-500"><tr><th className="px-4 py-3">Rack</th><th className="px-4 py-3">Locaciones</th><th className="px-4 py-3">Revisadas</th><th className="px-4 py-3">Part numbers</th><th className="px-4 py-3">Diferencias</th><th className="px-4 py-3">Avance</th></tr></thead><tbody>{rackSummary.map(row => <tr key={row.rack} className="border-t border-gray-100"><td className="px-4 py-3 font-mono font-bold text-indigo-700">{row.rack}</td><td className="px-4 py-3">{row.total}</td><td className="px-4 py-3 font-bold">{row.completed}</td><td className="px-4 py-3">{row.items}</td><td className="px-4 py-3"><span className="rounded-full bg-amber-100 px-2 py-1 font-bold text-amber-700">{row.differences}</span></td><td className="px-4 py-3 font-black text-indigo-700">{row.progress}%</td></tr>)}</tbody></table></div></div><div className="rounded-2xl border border-gray-100 bg-white p-5 shadow-sm"><h3 className="font-black text-gray-900">Estado del conteo</h3><div className="mt-2 h-64"><ResponsiveContainer width="100%" height="100%"><PieChart><Pie data={donutData} dataKey="value" nameKey="name" innerRadius={58} outerRadius={88} paddingAngle={3}>{donutData.map((_, index) => <Cell key={index} fill={CHART_COLORS[index]} />)}</Pie><Tooltip /><Legend /></PieChart></ResponsiveContainer></div><div className="grid grid-cols-3 gap-2 text-center text-xs"><div><strong className="block text-lg text-emerald-700">{correctItems}</strong><span className="text-gray-500">Correctos</span></div><div><strong className="block text-lg text-amber-700">{differenceItems}</strong><span className="text-gray-500">Diferencias</span></div><div><strong className="block text-lg text-gray-500">{pendingItems}</strong><span className="text-gray-500">Pendientes</span></div></div></div></div></div>;
}

function AssignmentView({ assignments, auditLocations, items, counters, canAppend, saving, notice, onDismissNotice, onCreate, onAppend, onRecount, onRemove }: { assignments: PhysicalAuditRackAssignment[]; auditLocations: PhysicalAuditLocation[]; items: PhysicalAuditSupervisorItem[]; counters: CounterProfile[]; canAppend: boolean; saving: boolean; notice: string | null; onDismissNotice: () => void; onCreate: () => void; onAppend: () => void; onRecount: (assignment: PhysicalAuditRackAssignment) => Promise<void>; onRemove: (assignment: PhysicalAuditRackAssignment) => Promise<void> }) {
  const nameFor = (userId: string) => counters.find(counter => counter.user_id === userId)?.nombre_completo || counters.find(counter => counter.user_id === userId)?.email || userId.slice(0, 8);
  const [recountTarget, setRecountTarget] = useState<{ assignment: PhysicalAuditRackAssignment; locations: number; counted: number; counterName: string } | null>(null);
  const confirmRecount = async () => {
    if (!recountTarget) return;
    const target = recountTarget.assignment;
    setRecountTarget(null);
    await onRecount(target);
  };
  return (
    <div className="space-y-5">
      <div className="flex flex-col justify-between gap-3 rounded-2xl border border-indigo-100 bg-indigo-50 p-5 md:flex-row md:items-center">
        <div>
          <h3 className="font-black text-indigo-900">Asignación de contadores</h3>
          <p className="mt-1 text-sm text-indigo-700">Un rack puede estar dividido en varios bloques de locaciones y contadores.</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <button type="button" onClick={onAppend} disabled={!canAppend} title={canAppend ? 'Agregar locaciones a la auditoría seleccionada' : 'Solo disponible para auditorías programadas o en progreso'} className="inline-flex items-center justify-center gap-2 rounded-xl border border-indigo-200 bg-white px-4 py-2.5 text-sm font-bold text-indigo-700 transition hover:bg-indigo-50 disabled:cursor-not-allowed disabled:opacity-40"><Plus className="h-4 w-4" />Agregar racks a esta auditoría</button>
          <button type="button" onClick={onCreate} className="inline-flex items-center justify-center gap-2 rounded-xl bg-indigo-600 px-4 py-2.5 text-sm font-bold text-white"><Plus className="h-4 w-4" />Nueva auditoría / asignación</button>
        </div>
      </div>
      {notice && (
        <div className="flex items-start justify-between gap-3 rounded-2xl border border-emerald-200 bg-emerald-50 px-5 py-4 text-sm font-bold text-emerald-700">
          <span>{notice}</span>
          <button type="button" onClick={onDismissNotice} className="rounded-lg px-2 text-lg leading-none text-emerald-700/70 hover:text-emerald-900" aria-label="Cerrar aviso">×</button>
        </div>
      )}
      <div className="overflow-hidden rounded-2xl border border-gray-100 bg-white shadow-sm">
        <div className="overflow-x-auto">
          <table className="w-full min-w-[980px] text-left text-xs">
            <thead className="bg-gray-50 text-[10px] uppercase tracking-wide text-gray-500">
              <tr><th className="px-5 py-3">Origen</th><th className="px-5 py-3">Rack / bloque</th><th className="px-5 py-3">Contador</th><th className="px-5 py-3">Locaciones</th><th className="px-5 py-3">Estado</th><th className="px-5 py-3">Asignado</th><th className="px-5 py-3">Acción</th></tr>
            </thead>
            <tbody>
              {assignments.map(assignment => {
                const assignedLocations = auditLocations.filter(location => location.assignment_id === assignment.id || (location.assignment_id === null && location.source === assignment.source && location.rack === assignment.rack));
                const done = assignedLocations.filter(location => location.status === 'completada').length;
                const locationIds = new Set(assignedLocations.map(location => location.id));
                const counted = items.filter(item => item.found_qty !== null && locationIds.has(item.audit_location_id)).length;
                return (
                  <tr key={assignment.id} className="border-t border-gray-100">
                    <td className="px-5 py-4"><span className={`rounded-full px-2 py-1 text-[10px] font-black uppercase ${assignment.source === 'kitto' ? 'bg-violet-100 text-violet-700' : 'bg-indigo-100 text-indigo-700'}`}>{assignment.source === 'kitto' ? 'Kitteo' : 'Normal'}</span></td>
                    <td className="px-5 py-4 font-mono font-bold text-indigo-700">Rack {assignment.rack}</td>
                    <td className="px-5 py-4"><div className="flex items-center gap-2"><span className="grid h-8 w-8 place-items-center rounded-lg bg-indigo-100 text-xs font-black text-indigo-700">{nameFor(assignment.contador_user_id).slice(0, 2).toUpperCase()}</span><span className="font-bold text-gray-800">{nameFor(assignment.contador_user_id)}</span></div></td>
                    <td className="px-5 py-4 font-bold">{done} / {assignedLocations.length}</td>
                    <td className="px-5 py-4"><StatusBadge status={assignment.status} /></td>
                    <td className="px-5 py-4 text-gray-500">{formatDate(assignment.assigned_at)}</td>
                    <td className="px-5 py-4">
                      <div className="flex flex-wrap gap-2">
                        <button type="button" disabled={saving || (done === 0 && counted === 0)} title={done === 0 && counted === 0 ? 'Todavía no hay conteos registrados en este bloque' : 'Devolver todas las locaciones y partidas del bloque al mismo contador'} onClick={() => setRecountTarget({ assignment, locations: assignedLocations.length, counted, counterName: nameFor(assignment.contador_user_id) })} className="rounded-lg bg-amber-50 px-3 py-2 text-xs font-bold text-amber-700 transition hover:bg-amber-100 disabled:cursor-not-allowed disabled:opacity-40">Recontar</button>
                        <button type="button" onClick={() => void onRemove(assignment)} className="rounded-lg bg-red-50 px-3 py-2 text-xs font-bold text-red-700 transition hover:bg-red-100">Desasignar</button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        {assignments.length === 0 && <div className="p-10 text-center text-sm text-gray-500">No hay bloques asignados en esta auditoría.</div>}
      </div>
      {recountTarget && (
        <div className="fixed inset-0 z-50 grid place-items-center bg-gray-900/50 p-4" role="dialog" aria-modal="true" aria-labelledby="recount-dialog-title">
          <div className="w-full max-w-lg rounded-2xl bg-white p-6 shadow-xl">
            <h3 id="recount-dialog-title" className="text-lg font-black text-gray-900">¿Recontar el Rack {recountTarget.assignment.rack}?</h3>
            <p className="mt-3 text-sm text-gray-600">Se devolverán las <strong>{recountTarget.locations}</strong> locaciones de este bloque a <strong>{recountTarget.counterName}</strong> y las <strong>{recountTarget.counted}</strong> partida(s) ya contadas volverán a su lista como recuento.</p>
            <p className="mt-2 text-sm text-gray-500">Los conteos actuales se guardan como último conteo y se pueden consultar en Resultados.</p>
            <div className="mt-6 flex flex-wrap justify-end gap-2">
              <button type="button" onClick={() => setRecountTarget(null)} className="rounded-xl border border-gray-200 px-4 py-2.5 text-sm font-bold text-gray-700 hover:bg-gray-50">Cancelar</button>
              <button type="button" disabled={saving} onClick={() => void confirmRecount()} className="rounded-xl bg-amber-500 px-4 py-2.5 text-sm font-bold text-white hover:bg-amber-600 disabled:opacity-50">Sí, recontar</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function LiveView({ assignments, auditLocations, items }: { assignments: PhysicalAuditRackAssignment[]; auditLocations: PhysicalAuditLocation[]; items: PhysicalAuditSupervisorItem[] }) {
  return <div className="space-y-5"><div className="flex items-center gap-2 rounded-2xl border border-emerald-200 bg-emerald-50 px-5 py-4 text-sm font-bold text-emerald-700"><span className="h-2.5 w-2.5 rounded-full bg-emerald-500 shadow-[0_0_0_4px_#d1fae5]" />Monitoreo en vivo activo: los registros se actualizan cuando un contador guarda una cantidad.</div><div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">{assignments.map(assignment => { const locations = auditLocations.filter(location => location.rack === assignment.rack); const done = locations.filter(location => location.status === 'completada').length; const rackItems = items.filter(item => item.rack === assignment.rack); const differences = rackItems.filter(item => item.status === 'faltante' || item.status === 'sobrante').length; const percentage = locations.length ? Math.round((done / locations.length) * 100) : 0; return <div key={assignment.id} className="rounded-2xl border border-gray-100 bg-white p-5 shadow-sm"><div className="flex items-start justify-between gap-3"><div className="flex items-center gap-3"><span className="grid h-10 w-10 place-items-center rounded-xl bg-indigo-100 text-sm font-black text-indigo-700">{assignment.rack}</span><div><h3 className="font-black text-gray-900">Rack {assignment.rack}</h3><p className="mt-1 text-xs text-gray-500">{assignment.contador_user_id.slice(0, 8)} · {done} de {locations.length} locaciones</p></div></div><StatusBadge status={assignment.status} /></div><div className="mt-5 h-2 overflow-hidden rounded-full bg-gray-100"><div className="h-full rounded-full bg-indigo-600 transition-all" style={{ width: `${percentage}%` }} /></div><div className="mt-2 flex justify-between text-xs"><strong className="text-indigo-700">{percentage}%</strong><span className="text-gray-500">{differences} diferencias</span></div></div>; })}</div><div className="rounded-2xl border border-gray-100 bg-white shadow-sm"><div className="border-b border-gray-100 px-5 py-4"><h3 className="font-black text-gray-900">Últimas capturas</h3><p className="mt-1 text-xs text-gray-500">Ordenadas por la fecha de conteo</p></div><div className="overflow-x-auto"><table className="w-full min-w-[760px] text-left text-xs"><thead className="bg-gray-50 text-[10px] uppercase tracking-wide text-gray-500"><tr><th className="px-5 py-3">Hora</th><th className="px-5 py-3">Rack / Locación</th><th className="px-5 py-3">Número de parte</th><th className="px-5 py-3">Físico</th><th className="px-5 py-3">Resultado</th></tr></thead><tbody>{items.filter(item => item.counted_at).sort((a, b) => Date.parse(b.counted_at ?? '') - Date.parse(a.counted_at ?? '')).slice(0, 12).map(item => <tr key={item.id} className="border-t border-gray-100"><td className="px-5 py-4 text-gray-500">{formatDate(item.counted_at)}</td><td className="px-5 py-4 font-mono font-bold text-indigo-700">{item.rack} · {item.location_code}</td><td className="px-5 py-4 font-mono font-bold">{item.part_number}</td><td className="px-5 py-4 font-bold">{item.found_qty}</td><td className="px-5 py-4"><StatusBadge status={itemDisplayStatus(item)} /></td></tr>)}</tbody></table></div></div></div>;
}

function ResultsView({ items, locations, audit, auditId, search, setSearch, onSelect }: {
  items: PhysicalAuditSupervisorItem[];
  locations: PhysicalAuditLocation[];
  audit: PhysicalAudit | null;
  auditId: number | null;
  search: string;
  setSearch: (value: string) => void;
  onSelect: (id: number) => void;
}) {
  const [sourceFilter, setSourceFilter] = useState<'all' | AuditLocationSource>('all');
  const [page, setPage] = useState(1);
  const [exporting, setExporting] = useState<'excel' | 'pdf' | null>(null);
  const sourceByLocationId = useMemo(() => new Map<number, AuditLocationSource>(
    locations.map(location => [location.id, location.source] as const),
  ), [locations]);
  const sourceCounts = useMemo(() => {
    const counts: Record<AuditLocationSource, number> = { normal: 0, kitto: 0 };
    items.forEach(item => {
      const source = sourceByLocationId.get(item.audit_location_id);
      if (source) counts[source] += 1;
    });
    return counts;
  }, [items, sourceByLocationId]);
  const sourceOptions: Array<{ value: 'all' | AuditLocationSource; label: string; count: number }> = [
    { value: 'all', label: 'Todas', count: items.length },
    { value: 'normal', label: 'Almacén', count: sourceCounts.normal },
    { value: 'kitto', label: 'Kitto', count: sourceCounts.kitto },
  ];
  const orderedItems = useMemo(() => [...items].sort((a, b) => {
    const sourceRank = (item: PhysicalAuditSupervisorItem) => sourceByLocationId.get(item.audit_location_id) === 'normal' ? 0 : 1;
    const sourceOrder = sourceRank(a) - sourceRank(b);
    if (sourceOrder !== 0) return sourceOrder;
    return a.rack.localeCompare(b.rack, undefined, { numeric: true })
      || a.location_code.localeCompare(b.location_code, 'es', { numeric: true })
      || a.part_number.localeCompare(b.part_number, 'es', { numeric: true });
  }), [items, sourceByLocationId]);
  const filteredItems = useMemo(() => sourceFilter === 'all'
    ? orderedItems
    : orderedItems.filter(item => sourceByLocationId.get(item.audit_location_id) === sourceFilter),
  [orderedItems, sourceByLocationId, sourceFilter]);
  const totalPages = Math.max(1, Math.ceil(filteredItems.length / RESULTS_PAGE_SIZE));
  const pageItems = useMemo(() => {
    const start = (page - 1) * RESULTS_PAGE_SIZE;
    return filteredItems.slice(start, start + RESULTS_PAGE_SIZE);
  }, [filteredItems, page]);

  useEffect(() => {
    setSourceFilter('all');
    setPage(1);
  }, [auditId]);

  useEffect(() => {
    if (page > totalPages) setPage(totalPages);
  }, [page, totalPages]);

  const firstResult = filteredItems.length === 0 ? 0 : (page - 1) * RESULTS_PAGE_SIZE + 1;
  const lastResult = Math.min(page * RESULTS_PAGE_SIZE, filteredItems.length);

  const sourceLabel = (source?: AuditLocationSource) => source === 'kitto' ? 'Kitteo' : source === 'normal' ? 'Almacén' : 'Sin origen';
  const sourceFilterLabel = sourceFilter === 'all' ? 'Todas' : sourceFilter === 'kitto' ? 'Kitteo' : 'Almacén';

  const exportReport = async (format: 'excel' | 'pdf') => {
    if (filteredItems.length === 0) return;
    if (format === 'pdf' && filteredItems.length > 1500 && !window.confirm(`El PDF incluirá ${filteredItems.length.toLocaleString('es-MX')} registros y puede tardar varios minutos. Para volúmenes grandes conviene el Excel. ¿Deseas continuar?`)) return;
    setExporting(format);
    try {
      const counted = filteredItems.filter(item => item.found_qty !== null).length;
      const correct = filteredItems.filter(item => item.status === 'correcto').length;
      const differences = filteredItems.filter(item => item.status === 'faltante' || item.status === 'sobrante').length;
      const expectedUnits = filteredItems.reduce((sum, item) => sum + (item.expected_qty ?? 0), 0);
      const foundUnits = filteredItems.reduce((sum, item) => sum + (item.found_qty ?? 0), 0);
      const differenceUnits = filteredItems.reduce((sum, item) => sum + (item.difference_qty ?? 0), 0);

      const report: ReportDefinition = {
        fileName: `auditoria_fisica_${audit?.name ?? 'reporte'}`,
        sheetName: 'Auditoria fisica',
        title: 'Reporte de auditoría física',
        subtitle: audit?.name ?? 'Auditoría física',
        meta: [
          { label: 'Auditoría', value: audit?.name ?? 'Sin auditoría' },
          { label: 'Estado', value: audit ? formatStatus(audit.status) : '—' },
          { label: 'Origen', value: sourceFilterLabel },
          { label: 'Unidades', value: `Sistema ${expectedUnits.toLocaleString('es-MX')} · Físico ${foundUnits.toLocaleString('es-MX')}` },
          { label: 'Registros', value: filteredItems.length.toLocaleString('es-MX') },
        ],
        summary: [
          { label: 'Números de parte', value: `${counted.toLocaleString('es-MX')} / ${filteredItems.length.toLocaleString('es-MX')}` },
          { label: 'Correctos', value: correct.toLocaleString('es-MX') },
          { label: 'Con diferencia', value: differences.toLocaleString('es-MX') },
          { label: 'Diferencia acumulada', value: differenceUnits > 0 ? `+${differenceUnits.toLocaleString('es-MX')}` : differenceUnits.toLocaleString('es-MX') },
        ],
        notes: [
          'Diferencia = Físico − Sistema. Los registros sin captura muestran “—” en Físico y Diferencia.',
          'El conteo es ciego: el contador capturó cantidades sin ver el saldo del sistema.',
        ],
        columns: [
          { header: 'Locación', excelWidth: 20, pdfWidth: 30 },
          { header: 'Origen', excelWidth: 14, pdfWidth: 22 },
          { header: 'Número de parte', excelWidth: 26, pdfWidth: 52 },
          { header: 'Sistema', excelWidth: 12, pdfWidth: 24, align: 'right' as const },
          { header: 'Físico', excelWidth: 12, pdfWidth: 24, align: 'right' as const },
          {
            header: 'Diferencia',
            excelWidth: 13,
            pdfWidth: 26,
            align: 'right' as const,
            signed: true,
            textColor: (value: ReportCell) => typeof value !== 'number' ? undefined : value < 0 ? [185, 28, 28] : value > 0 ? [4, 120, 87] : [100, 116, 139],
          },
          {
            header: 'Estado',
            excelWidth: 22,
            pdfWidth: 38,
            textColor: (value: ReportCell) => {
              const status = String(value ?? '');
              if (status === 'Correcto') return [4, 120, 87];
              if (status === 'Faltante') return [185, 28, 28];
              if (status === 'Sobrante' || status === 'Recontar' || status === 'Pendiente de revisión') return [180, 83, 9];
              return [100, 116, 139];
            },
          },
        ],
        rows: filteredItems.map(item => [
          item.location_code,
          sourceLabel(sourceByLocationId.get(item.audit_location_id)),
          item.part_number,
          item.expected_qty,
          item.found_qty,
          item.difference_qty,
          formatStatus(itemDisplayStatus(item)),
        ]),
      };

      if (format === 'excel') await downloadReportExcel(report);
      else await downloadReportPdf(report);
    } catch (exportError) {
      console.error('Error generando el reporte de auditoría:', exportError);
      window.alert('No se pudo generar el reporte. Intenta de nuevo.');
    } finally {
      setExporting(null);
    }
  };

  return (
    <div className="space-y-4">
    <div className="overflow-hidden rounded-2xl border border-gray-100 bg-white shadow-sm">
      <div className="flex flex-col justify-between gap-3 border-b border-gray-100 px-5 py-4 md:flex-row md:items-center">
        <div>
          <h3 className="font-black text-gray-900">Resultados de la auditoría</h3>
          <p className="mt-1 text-xs text-gray-500">Comparación entre la cantidad del sistema y el conteo físico.</p>
        </div>
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
          <div className="relative">
            <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-gray-400" />
            <input
              value={search}
              onChange={event => { setSearch(event.target.value); setPage(1); }}
              placeholder="Buscar locación o part number..."
              className="w-full rounded-xl border border-gray-200 bg-gray-50 py-2 pl-9 pr-3 text-xs sm:w-64"
            />
          </div>
          <AuditExportButtons exporting={exporting} disabled={filteredItems.length === 0} onExport={exportReport} compact />
        </div>
      </div>

      <div className="flex flex-col justify-between gap-3 border-b border-gray-100 bg-white px-5 py-3 sm:flex-row sm:items-center">
        <div>
          <p className="text-xs font-black uppercase tracking-wide text-gray-500">Ver resultados por origen</p>
          <p className="mt-1 text-xs text-gray-500">{filteredItems.length.toLocaleString()} registros visibles</p>
        </div>
        <div className="flex flex-wrap gap-2" role="group" aria-label="Filtrar resultados por origen">
          {sourceOptions.map(option => (
            <button
              key={option.value}
              type="button"
              aria-pressed={sourceFilter === option.value}
              disabled={option.count === 0}
              onClick={() => { setSourceFilter(option.value); setPage(1); }}
              className={`inline-flex items-center gap-2 rounded-xl border px-3 py-2 text-xs font-bold transition disabled:cursor-not-allowed disabled:opacity-40 ${sourceFilter === option.value ? 'border-indigo-200 bg-indigo-50 text-indigo-700' : 'border-gray-200 bg-white text-gray-600 hover:bg-gray-50'}`}
            >
              {option.label}
              <span className="rounded-full bg-white/80 px-2 py-0.5 text-[10px]">{option.count.toLocaleString()}</span>
            </button>
          ))}
        </div>
      </div>

      <div className="overflow-x-auto">
        <table className="w-full min-w-[1100px] text-left text-xs">
          <thead className="bg-gray-50 text-[10px] uppercase tracking-wide text-gray-500">
            <tr>
              <th className="px-4 py-3">Locación</th>
              <th className="px-4 py-3">Origen</th>
              <th className="px-4 py-3">Número de parte</th>
              <th className="px-4 py-3">Sistema</th>
              <th className="px-4 py-3">Físico</th>
              <th className="px-4 py-3">Diferencia</th>
              <th className="px-4 py-3">Estado</th>
              <th className="px-4 py-3">Capturado</th>
              <th className="px-4 py-3">Acción</th>
            </tr>
          </thead>
          <tbody>
            {pageItems.length === 0 ? (
              <tr><td colSpan={9} className="px-4 py-8 text-center text-sm text-gray-500">No hay resultados para este origen y búsqueda.</td></tr>
            ) : pageItems.map(item => {
              const source = sourceByLocationId.get(item.audit_location_id);
              const sourceLabel = source === 'kitto' ? 'Kitto' : source === 'normal' ? 'Almacén' : '—';
              return (
                <tr key={item.id} className="border-t border-gray-100">
                  <td className="px-4 py-4 font-mono font-bold text-indigo-700">{item.location_code}</td>
                  <td className="px-4 py-4"><span className={`rounded-full px-2 py-1 text-[10px] font-black uppercase ${source === 'kitto' ? 'bg-violet-100 text-violet-700' : 'bg-indigo-100 text-indigo-700'}`}>{sourceLabel}</span></td>
                  <td className="px-4 py-4 font-mono font-bold">{item.part_number}</td>
                  <td className="px-4 py-4 font-bold">{item.expected_qty}</td>
                  <td className="px-4 py-4 font-bold">{item.found_qty ?? '—'}</td>
                  <td className={`px-4 py-4 font-black ${item.difference_qty === null ? 'text-gray-400' : item.difference_qty < 0 ? 'text-red-600' : item.difference_qty > 0 ? 'text-emerald-700' : 'text-gray-500'}`}>{item.difference_qty === null ? '—' : item.difference_qty > 0 ? `+${item.difference_qty}` : item.difference_qty}</td>
                  <td className="px-4 py-4"><StatusBadge status={itemDisplayStatus(item)} /></td>
                  <td className="px-4 py-4 text-gray-500">{formatDate(item.counted_at)}</td>
                  <td className="px-4 py-4"><button type="button" onClick={() => onSelect(item.id)} className="inline-flex items-center gap-1 rounded-lg border border-indigo-100 bg-indigo-50 px-2.5 py-1.5 font-bold text-indigo-700"><Eye className="h-3.5 w-3.5" />Detalle</button></td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <div className="flex flex-col justify-between gap-3 border-t border-gray-100 px-5 py-4 text-sm sm:flex-row sm:items-center">
        <p className="text-xs text-gray-500">Mostrando <strong className="text-gray-800">{firstResult}–{lastResult}</strong> de <strong className="text-gray-800">{filteredItems.length.toLocaleString()}</strong> resultados · 50 por página</p>
        <div className="flex items-center gap-2">
          <button type="button" disabled={page === 1} onClick={() => setPage(Math.max(1, page - 1))} className="rounded-lg border border-gray-200 px-3 py-2 text-xs font-bold text-gray-700 transition hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-40">← Anterior</button>
          <span className="min-w-24 text-center text-xs font-bold text-gray-600">Página {page} de {totalPages}</span>
          <button type="button" disabled={page === totalPages} onClick={() => setPage(Math.min(totalPages, page + 1))} className="rounded-lg border border-gray-200 px-3 py-2 text-xs font-bold text-gray-700 transition hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-40">Siguiente →</button>
        </div>
      </div>
    </div>

      <section className="flex flex-col justify-between gap-4 rounded-2xl border border-emerald-100 bg-gradient-to-r from-emerald-50 via-white to-indigo-50 p-5 shadow-sm lg:flex-row lg:items-center">
        <div className="min-w-0">
          <p className="text-[10px] font-black uppercase tracking-[0.16em] text-emerald-700">Cierre de auditoría</p>
          <h3 className="mt-1 text-lg font-black text-gray-900">Descarga el reporte final</h3>
          <p className="mt-1 max-w-2xl text-xs leading-5 text-gray-600">Exporta los <strong className="text-gray-800">{filteredItems.length.toLocaleString('es-MX')}</strong> registros visibles (origen {sourceFilterLabel.toLowerCase()}) con las columnas Locación, Origen, Número de parte, Sistema, Físico, Diferencia y Estado. Listo para compartir con el equipo.</p>
        </div>
        <AuditExportButtons exporting={exporting} disabled={filteredItems.length === 0} onExport={exportReport} />
      </section>
    </div>
  );
}

function AuditExportButtons({ exporting, disabled, onExport, compact = false }: {
  exporting: 'excel' | 'pdf' | null;
  disabled: boolean;
  onExport: (format: 'excel' | 'pdf') => Promise<void>;
  compact?: boolean;
}) {
  const padding = compact ? 'px-3 py-2 text-xs' : 'px-4 py-2.5 text-sm';
  return <div className="flex flex-wrap gap-2">
    <button
      type="button"
      onClick={() => void onExport('excel')}
      disabled={disabled || exporting !== null}
      className={`inline-flex items-center justify-center gap-2 rounded-xl border border-emerald-200 bg-emerald-50 font-bold text-emerald-700 shadow-sm transition hover:bg-emerald-100 disabled:cursor-not-allowed disabled:opacity-40 ${padding}`}
    >
      {exporting === 'excel' ? <Loader2 className="h-4 w-4 animate-spin" /> : <FileSpreadsheet className="h-4 w-4" />}
      {exporting === 'excel' ? 'Generando…' : 'Excel'}
    </button>
    <button
      type="button"
      onClick={() => void onExport('pdf')}
      disabled={disabled || exporting !== null}
      className={`inline-flex items-center justify-center gap-2 rounded-xl border border-red-200 bg-red-50 font-bold text-red-700 shadow-sm transition hover:bg-red-100 disabled:cursor-not-allowed disabled:opacity-40 ${padding}`}
    >
      {exporting === 'pdf' ? <Loader2 className="h-4 w-4 animate-spin" /> : <FileText className="h-4 w-4" />}
      {exporting === 'pdf' ? 'Generando…' : 'PDF'}
    </button>
  </div>;
}

function AuditResultDetailModal({ item, location, audit, profiles, saving, onClose, onRequestRecount }: { item: PhysicalAuditSupervisorItem; location: PhysicalAuditLocation; audit: PhysicalAudit | null; profiles: CounterProfile[]; saving: boolean; onClose: () => void; onRequestRecount: (item: PhysicalAuditSupervisorItem) => Promise<void> }) {
  const nameFor = (userId: string | null | undefined) => {
    if (!userId) return '—';
    const profile = profiles.find(row => row.user_id === userId);
    return profile?.nombre_completo || profile?.email || userId.slice(0, 8);
  };
  const capturedBy = nameFor(item.counted_by ?? item.last_counted_by);
  const recountRequested = Boolean(item.recount_requested);

  return <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/45 p-4 backdrop-blur-sm" role="dialog" aria-modal="true" aria-label={`Detalle de ${item.part_number}`}><div className="max-h-[92vh] w-full max-w-2xl overflow-y-auto rounded-2xl bg-white shadow-2xl"><div className="flex items-start justify-between gap-4 border-b border-gray-100 px-6 py-5"><div><p className="text-xs font-black uppercase tracking-[0.14em] text-indigo-600">Detalle del resultado</p><h3 className="mt-1 font-mono text-xl font-black text-gray-900">{item.part_number}</h3><p className="mt-1 text-sm text-gray-500">{item.description || 'Sin descripción'}</p></div><button type="button" onClick={onClose} className="rounded-xl p-2 text-gray-400 hover:bg-gray-100 hover:text-gray-700" aria-label="Cerrar detalle"><X className="h-5 w-5" /></button></div><div className="space-y-5 p-6"><div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-indigo-100 bg-indigo-50/60 px-4 py-3"><div><p className="text-xs font-bold uppercase tracking-wide text-indigo-600">{location.location_code} · Rack {location.rack}</p><p className="mt-1 text-xs text-indigo-700">Estado de la locación</p></div><StatusBadge status={locationDisplayStatus(location)} /></div><div className="mt-3 flex items-center justify-between gap-3 rounded-xl border border-gray-100 bg-white px-4 py-3"><span className="text-xs font-bold text-gray-500">Estado del número de parte</span><StatusBadge status={itemDisplayStatus(item)} /></div><div className="grid grid-cols-2 gap-4 rounded-xl border border-gray-100 p-4 text-sm sm:grid-cols-3"><Detail label="Sistema" value={String(item.expected_qty)} /><Detail label="Físico" value={item.found_qty === null ? 'Pendiente' : String(item.found_qty)} /><Detail label="Diferencia" value={item.difference_qty === null ? '—' : item.difference_qty > 0 ? `+${item.difference_qty}` : String(item.difference_qty)} /><Detail label="Capturado" value={formatDate(item.counted_at || item.last_counted_at)} /><Detail label="Capturado por" value={capturedBy} /><Detail label="Auditoría registrada por" value={nameFor(audit?.created_by)} /></div>{recountRequested ? <div className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800"><strong>Recuento solicitado.</strong> Solo este número de parte volvió a la lista del contador; los demás artículos de la locación no cambiaron.</div> : <div className="flex flex-col justify-between gap-3 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 sm:flex-row sm:items-center"><div><p className="font-black text-amber-900">¿Necesitas verificar este número de parte?</p><p className="mt-1 text-xs text-amber-800">Este número de parte volverá a la lista del contador para capturarse de nuevo.</p></div><button type="button" disabled={saving || item.found_qty === null} onClick={() => void onRequestRecount(item)} className="inline-flex shrink-0 items-center justify-center gap-2 rounded-xl bg-amber-600 px-4 py-2.5 text-xs font-black text-white transition hover:bg-amber-700 disabled:cursor-not-allowed disabled:opacity-50"><RefreshCw className="h-4 w-4" />RECONTAR ESTE NÚMERO DE PARTE</button></div>}</div><div className="flex justify-end border-t border-gray-100 px-6 py-4"><button type="button" onClick={onClose} className="rounded-xl border border-gray-200 bg-white px-4 py-2.5 text-sm font-bold text-gray-700 hover:bg-gray-50">Cerrar</button></div></div></div>;
}

function FindingsView({ findings, onReview }: { findings: PhysicalAuditFinding[]; onReview: (finding: PhysicalAuditFinding, status: 'validado' | 'rechazado') => Promise<void> }) {
  const foundAt = (finding: PhysicalAuditFinding) => {
    const locationCode = finding.found_location_code.trim();
    if (!finding.found_rack) return locationCode;
    return /^rack\s+/i.test(locationCode) ? locationCode : `${locationCode} · Rack ${finding.found_rack}`;
  };

  return (
    <div className="overflow-hidden rounded-2xl border border-gray-100 bg-white shadow-sm">
      <div className="flex flex-col justify-between gap-3 border-b border-gray-100 px-5 py-4 md:flex-row md:items-center">
        <div><h3 className="font-black text-gray-900">Material encontrado</h3><p className="mt-1 text-xs text-gray-500">Consulta los hallazgos; los nuevos se contabilizan automáticamente.</p></div>
        <span className="rounded-full bg-amber-100 px-3 py-1 text-xs font-bold text-amber-700">{findings.filter(finding => finding.status === 'pendiente_revision').length} pendientes de revisión</span>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[980px] text-left text-xs">
          <thead className="bg-gray-50 text-[10px] uppercase tracking-wide text-gray-500"><tr><th className="px-4 py-3">Fecha</th><th className="px-4 py-3">Número de parte</th><th className="px-4 py-3">Esperada</th><th className="px-4 py-3">Encontrada en</th><th className="px-4 py-3">Cantidad</th><th className="px-4 py-3">Estado</th><th className="px-4 py-3">Acción</th></tr></thead>
          <tbody>{findings.map(finding => <tr key={finding.id} className="border-t border-gray-100">
            <td className="px-4 py-4 text-gray-500">{formatDate(finding.created_at)}</td>
            <td className="px-4 py-4 font-mono font-bold text-indigo-700">{finding.part_number}</td>
            <td className="px-4 py-4 font-mono">{finding.expected_location_code || '—'}</td>
            <td className="px-4 py-4 font-mono font-bold">{foundAt(finding)}</td>
            <td className="px-4 py-4 font-bold">{finding.found_qty}</td>
            <td className="px-4 py-4"><StatusBadge status={finding.status} /></td>
            <td className="px-4 py-4">{finding.status === 'pendiente_revision' ? <div className="flex gap-2"><button type="button" onClick={() => void onReview(finding, 'validado')} className="rounded-lg bg-emerald-600 px-2.5 py-1.5 font-bold text-white">Validar</button><button type="button" onClick={() => void onReview(finding, 'rechazado')} className="rounded-lg bg-red-50 px-2.5 py-1.5 font-bold text-red-700">Rechazar</button></div> : finding.status === 'aplicado' ? <span className="font-bold text-emerald-700">Contado automáticamente</span> : <span className="text-gray-400">Revisado</span>}</td>
          </tr>)}</tbody>
        </table>
      </div>
      {findings.length === 0 && <div className="p-10 text-center text-sm text-gray-500">No hay material encontrado reportado en esta auditoría.</div>}
    </div>
  );
}

function CreateAuditModal({ form, setForm, counters, locations, loading, saving, onClose, onAddAssignment, onRemoveAssignment, onCreate, mode = 'create', auditName, existingLocationKeys }: { form: CreateAuditForm; setForm: React.Dispatch<React.SetStateAction<CreateAuditForm>>; counters: CounterProfile[]; locations: ReferenceLocation[]; loading: boolean; saving: boolean; onClose: () => void; onAddAssignment: (assignment: AuditAssignmentDraft) => void; onRemoveAssignment: (index: number) => void; onCreate: () => Promise<void>; mode?: 'create' | 'append'; auditName?: string; existingLocationKeys?: Set<string> }) {
  const isAppend = mode === 'append';
  const [source, setSource] = useState<AuditLocationSource>('normal');
  const [selectedRack, setSelectedRack] = useState('');
  const [selectedCounter, setSelectedCounter] = useState('');
  const [selectedLocationIds, setSelectedLocationIds] = useState<number[]>([]);
  const sourceLocations = locations.filter(location => location.source === source);
  const assignedLocationKeys = new Set([
    ...form.assignments.flatMap(assignment => assignment.locationIds.map(locationId => `${assignment.source}:${locationId}`)),
    ...(existingLocationKeys ?? []),
  ]);
  const availableLocations = sourceLocations.filter(location => !assignedLocationKeys.has(`${source}:${location.id}`));
  const rackOptions = [...new Set(availableLocations.map(location => location.rack))].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  const rackLocations = availableLocations.filter(location => location.rack === selectedRack);
  const selectedCounterName = counters.find(counter => counter.user_id === selectedCounter)?.nombre_completo || counters.find(counter => counter.user_id === selectedCounter)?.email || selectedCounter;

  const changeSource = (nextSource: AuditLocationSource) => {
    setSource(nextSource);
    setSelectedRack('');
    setSelectedLocationIds([]);
  };

  const toggleLocation = (locationId: number) => {
    setSelectedLocationIds(current => current.includes(locationId) ? current.filter(id => id !== locationId) : [...current, locationId]);
  };

  const addBlock = () => {
    if (!selectedRack || !selectedCounter || selectedLocationIds.length === 0) {
      window.alert('Selecciona un rack, al menos una locación y un contador.');
      return;
    }
    onAddAssignment({ source, rack: selectedRack, contador_user_id: selectedCounter, locationIds: selectedLocationIds });
    setSelectedRack('');
    setSelectedLocationIds([]);
  };

  return <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/45 p-4 backdrop-blur-sm"><div className="max-h-[92vh] w-full max-w-4xl overflow-y-auto rounded-2xl bg-white shadow-2xl"><div className="flex items-center justify-between border-b border-gray-100 px-6 py-5"><div><p className="text-xs font-black uppercase tracking-[0.14em] text-indigo-600">{isAppend ? 'Auditoría en curso' : 'Nueva auditoría'}</p><h3 className="mt-1 text-xl font-black text-gray-900">{isAppend ? `Agregar racks a «${auditName}»` : 'Crear fotografía de conteo'}</h3><p className="mt-1 text-sm text-gray-500">{isAppend ? 'Las locaciones nuevas se suman al conteo existente; no se crea otra auditoría.' : 'Selecciona las locaciones y los contadores que participarán en el conteo.'}</p></div><button type="button" onClick={onClose} className="rounded-xl p-2 text-gray-400 hover:bg-gray-100 hover:text-gray-700"><X className="h-5 w-5" /></button></div><div className="space-y-5 p-6">{isAppend ? <div className="rounded-2xl border border-emerald-100 bg-emerald-50/70 px-4 py-3 text-sm text-emerald-800"><strong>Se agregará a la auditoría «{auditName}».</strong> Las locaciones que elijas entrarán como pendientes y el nombre de la auditoría no cambia.</div> : <div className="grid grid-cols-1 gap-4 md:grid-cols-2"><Field label="Nombre de auditoría"><input value={form.name} onChange={event => setCreateAuditFormField(setForm, 'name', event.target.value)} className="field-input" placeholder="Ej. Conteo mensual octubre 2026" /></Field><Field label="Descripción"><textarea value={form.description} onChange={event => setCreateAuditFormField(setForm, 'description', event.target.value)} className="field-input min-h-20 py-3" placeholder="Periodo, turno o notas generales..." /></Field></div>}<div className="rounded-2xl border border-indigo-100 bg-indigo-50/60 p-4"><div className="flex flex-col justify-between gap-3 md:flex-row md:items-center"><div><h4 className="font-black text-indigo-900">Asigna varios racks y locaciones</h4><p className="mt-1 text-xs text-indigo-700">Selecciona un contador una sola vez y agrega locaciones de distintos racks; también puedes combinar locaciones normales y de Kitteo.</p></div><span className="rounded-full bg-white px-3 py-1 text-xs font-bold text-indigo-700">{form.assignments.length} bloques</span></div><div className="mt-4 flex gap-2 rounded-xl bg-white p-1"><button type="button" onClick={() => changeSource('normal')} className={`flex-1 rounded-lg px-3 py-2 text-sm font-bold transition ${source === 'normal' ? 'bg-indigo-600 text-white' : 'text-gray-500 hover:bg-gray-50'}`}>Locaciones normales</button><button type="button" onClick={() => changeSource('kitto')} className={`flex-1 rounded-lg px-3 py-2 text-sm font-bold transition ${source === 'kitto' ? 'bg-violet-600 text-white' : 'text-gray-500 hover:bg-gray-50'}`}>Kitteo</button></div>{loading ? <div className="mt-4 flex items-center gap-2 rounded-xl bg-white p-4 text-sm text-gray-500"><Loader2 className="h-4 w-4 animate-spin" />Cargando locaciones normales y Kitteo...</div> : <div className="mt-4 grid grid-cols-1 gap-4 lg:grid-cols-[.7fr_1fr]"><div><Field label={`Rack de ${source === 'kitto' ? 'Kitteo' : 'locaciones normales'}`}><select value={selectedRack} onChange={event => { setSelectedRack(event.target.value); setSelectedLocationIds([]); }} className="field-input"><option value="">Seleccionar rack</option>{rackOptions.map(rack => <option key={rack} value={rack}>Rack {rack}</option>)}</select></Field><div className="mt-4"><Field label="Contador responsable"><select value={selectedCounter} onChange={event => setSelectedCounter(event.target.value)} className="field-input"><option value="">Seleccionar contador</option>{counters.map(counter => <option key={counter.user_id} value={counter.user_id}>{counter.nombre_completo || counter.email || counter.user_id}</option>)}</select></Field></div></div><div><div className="mb-2 flex items-center justify-between"><label className="field-label">Locaciones a asignar</label>{selectedRack && <div className="flex gap-2"><button type="button" onClick={() => setSelectedLocationIds(rackLocations.map(location => location.id))} className="text-xs font-bold text-indigo-700 hover:underline">Seleccionar todas</button><button type="button" onClick={() => setSelectedLocationIds([])} className="text-xs font-bold text-gray-500 hover:underline">Limpiar</button></div>}</div><div className="max-h-56 overflow-y-auto rounded-xl border border-gray-200 bg-white p-2">{!selectedRack ? <p className="p-4 text-sm text-gray-500">Selecciona un rack para ver sus locaciones.</p> : rackLocations.length === 0 ? <p className="p-4 text-sm text-amber-700">Todas las locaciones de este rack ya están asignadas en esta auditoría.</p> : <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">{rackLocations.map(location => <label key={location.id} className={`flex cursor-pointer items-center gap-2 rounded-lg border px-3 py-2 text-xs transition ${selectedLocationIds.includes(location.id) ? 'border-indigo-200 bg-indigo-50 font-bold text-indigo-700' : 'border-gray-100 hover:bg-gray-50'}`}><input type="checkbox" checked={selectedLocationIds.includes(location.id)} onChange={() => toggleLocation(location.id)} className="h-4 w-4 rounded border-gray-300 text-indigo-600" />{location.location_code}</label>)}</div>}</div><p className="mt-2 text-xs text-gray-500">{selectedLocationIds.length} locaciones seleccionadas{selectedCounterName ? ` · ${selectedCounterName}` : ''}</p><p className="mt-1 text-xs text-indigo-700">Después de agregar, el contador queda seleccionado para continuar con otro rack o Kitteo.</p></div></div>}<div className="mt-4 flex justify-end"><button type="button" disabled={loading || !selectedRack || !selectedCounter || selectedLocationIds.length === 0} onClick={addBlock} className="inline-flex items-center gap-2 rounded-xl bg-indigo-600 px-4 py-2.5 text-sm font-bold text-white disabled:cursor-not-allowed disabled:opacity-40"><Plus className="h-4 w-4" />Agregar locaciones al contador</button></div></div><div className="rounded-2xl border border-gray-100 bg-white"><div className="border-b border-gray-100 px-5 py-4"><h4 className="font-black text-gray-900">Bloques asignados</h4><p className="mt-1 text-xs text-gray-500">Una vez agregada una locación, deja de aparecer disponible para otro contador.</p></div>{form.assignments.length === 0 ? <p className="p-5 text-sm text-gray-500">Todavía no hay bloques. Puedes asignar locaciones de varios racks y de Kitteo al mismo contador.</p> : <div className="divide-y divide-gray-100">{form.assignments.map((assignment, index) => <div key={`${assignment.source}-${assignment.rack}-${index}`} className="flex flex-col justify-between gap-3 px-5 py-4 sm:flex-row sm:items-center"><div><div className="flex flex-wrap items-center gap-2"><span className={`rounded-full px-2 py-1 text-[10px] font-black uppercase ${assignment.source === 'kitto' ? 'bg-violet-100 text-violet-700' : 'bg-indigo-100 text-indigo-700'}`}>{assignment.source === 'kitto' ? 'Kitteo' : 'Normal'}</span><span className="font-mono font-bold text-gray-800">Rack {assignment.rack}</span><span className="text-xs text-gray-500">· {assignment.locationIds.length} locaciones</span></div><p className="mt-1 text-xs text-gray-500">{counters.find(counter => counter.user_id === assignment.contador_user_id)?.nombre_completo || counters.find(counter => counter.user_id === assignment.contador_user_id)?.email || assignment.contador_user_id}</p></div><button type="button" onClick={() => onRemoveAssignment(index)} className="self-start rounded-lg px-3 py-2 text-xs font-bold text-red-600 hover:bg-red-50 sm:self-auto">Quitar</button></div>)}</div>}</div></div><div className="flex justify-end gap-3 border-t border-gray-100 pt-5"><button type="button" onClick={onClose} className="rounded-xl border border-gray-200 bg-white px-4 py-2.5 text-sm font-bold text-gray-700">Cancelar</button><button type="button" disabled={saving || loading || form.assignments.length === 0} onClick={() => void onCreate()} className="inline-flex items-center gap-2 rounded-xl bg-indigo-600 px-4 py-2.5 text-sm font-bold text-white disabled:opacity-50">{saving && <Loader2 className="h-4 w-4 animate-spin" />}{isAppend ? 'Agregar y asignar' : 'Crear y asignar'}</button></div></div></div>;
}

function setCreateAuditFormField(setForm: React.Dispatch<React.SetStateAction<CreateAuditForm>>, field: 'name' | 'description', value: string) {
  setForm(current => ({ ...current, [field]: value }));
}

function MetricCard({ icon, label, value, note, tone }: { icon: React.ReactNode; label: string; value: string; note: string; tone: 'indigo' | 'emerald' | 'violet' | 'amber' }) {
  const classes = { indigo: 'bg-indigo-50 text-indigo-700', emerald: 'bg-emerald-50 text-emerald-700', violet: 'bg-violet-50 text-violet-700', amber: 'bg-amber-50 text-amber-700' }[tone];
  return <div className="flex items-center gap-3 rounded-2xl border border-gray-100 bg-white px-5 py-4 shadow-sm"><div className={`rounded-xl p-3 ${classes}`}>{icon}</div><div className="min-w-0"><p className="truncate text-[11px] font-bold uppercase tracking-wide text-gray-500">{label}</p><p className="mt-1 truncate text-2xl font-black text-gray-900">{value}</p><p className="mt-0.5 truncate text-[11px] text-gray-400">{note}</p></div></div>;
}

function SimpleSummary({ label, value, note }: { label: string; value: string; note: string }) {
  return <div className="rounded-2xl border border-gray-100 bg-white p-5 shadow-sm"><p className="text-xs font-bold uppercase tracking-wide text-gray-500">{label}</p><p className="mt-2 text-3xl font-black text-gray-900">{value}</p><p className="mt-1 text-xs text-gray-500">{note}</p></div>;
}

function AuditTabButton({ active, onClick, icon, label }: { active: boolean; onClick: () => void; icon: React.ReactNode; label: string }) {
  return <button type="button" onClick={onClick} className={`inline-flex shrink-0 items-center gap-2 rounded-xl px-3.5 py-2.5 text-xs font-bold transition ${active ? 'bg-indigo-100 text-indigo-700' : 'text-gray-500 hover:bg-gray-50 hover:text-gray-800'}`}>{icon}{label}</button>;
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return <div><label className="field-label">{label}</label>{children}</div>;
}

function Detail({ label, value }: { label: string; value: string }) {
  return <div><p className="text-[10px] font-bold uppercase tracking-wide text-gray-400">{label}</p><p className="mt-1 font-bold text-gray-700">{value}</p></div>;
}
