/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  runTransaction,
  serverTimestamp,
  setDoc,
  updateDoc,
  writeBatch,
} from 'firebase/firestore';
import { db, handleFirestoreError, OperationType, stripUndefinedDeep } from '../firebase';
import {
  Cliente,
  Equipo,
  FrecuenciaConfig,
  Instrumento,
  MovimientoRepuesto,
  OrdenCalibracion,
  OrdenCorrectivo,
  OrdenTrabajoOT,
  RegistroHistorialMP,
  Repuesto,
  Sistema,
  Tecnico,
} from '../types';
import {
  formatFechaYYYYMMDD,
  parseFecha,
  tecnicoPerteneceAEmpresa,
} from '../utils/maintenanceEngine';
import { makeSafeDocId } from '../utils/rbac';

export type CatalogoModuloName =
  | 'equipos'
  | 'instrumentos'
  | 'repuestos'
  | 'tecnicos'
  | 'sistemas';

export type SubcollectionModuloName =
  | 'historial'
  | 'correctivos'
  | 'ordenesTrabajo'
  | 'calibraciones'
  | 'movimientosRepuestos';

export type ModuloDatosName = CatalogoModuloName | SubcollectionModuloName;

export const CATALOG_MODULOS: CatalogoModuloName[] = [
  'equipos',
  'instrumentos',
  'repuestos',
  'tecnicos',
  'sistemas',
];

export const SUBCOLLECTION_MODULOS: SubcollectionModuloName[] = [
  'historial',
  'correctivos',
  'ordenesTrabajo',
  'calibraciones',
  'movimientosRepuestos',
];

export const MODULOS_DATOS: ModuloDatosName[] = [
  ...CATALOG_MODULOS,
  ...SUBCOLLECTION_MODULOS,
];

export function isSubcollectionModulo(mod: ModuloDatosName): mod is SubcollectionModuloName {
  return (SUBCOLLECTION_MODULOS as string[]).includes(mod);
}

export const FIRESTORE_SOFT_WARN_BYTES = 750_000;
export const FIRESTORE_HARD_LIMIT_BYTES = 960_000;
export const FIRESTORE_MAX_MODULO_ITEMS = 2500;
export const FIRESTORE_BATCH_LIMIT = 400;

export const LEGACY_STORAGE_KEYS = {
  CLIENTES: 'prodexus_clientes',
  SISTEMAS: 'prodexus_sistemas',
  FRECUENCIAS: 'prodexus_frecuencias',
  TECNICOS: 'prodexus_tecnicos',
  EQUIPOS: 'prodexus_equipos',
  HISTORIAL: 'prodexus_historial',
  CORRECTIVOS: 'prodexus_correctivos',
  ORDENES_TRABAJO: 'prodexus_ordenes_trabajo',
  CALIBRACIONES: 'prodexus_calibraciones',
  INSTRUMENTOS: 'prodexus_instrumentos',
  REPUESTOS: 'prodexus_repuestos',
  MOVIMIENTOS_REPUESTOS: 'prodexus_movimientos_repuestos',
  SELECTED_CLIENTE: 'prodexus_selected_cliente',
  SELECTED_ANIO: 'prodexus_selected_anio',
};

function loadLegacyStorage<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function estimatePayloadBytes(value: unknown): number {
  try {
    const json = JSON.stringify(value) ?? '';
    return new TextEncoder().encode(json).length;
  } catch {
    return 0;
  }
}

export function checkModuloCapacity(
  items: unknown[],
  label: string,
  onWarn?: (msg: string) => void
): void {
  if (items.length > FIRESTORE_MAX_MODULO_ITEMS) {
    throw new Error(
      `El módulo "${label}" superó el límite de ${FIRESTORE_MAX_MODULO_ITEMS} registros por documento.`
    );
  }
  const bytes = estimatePayloadBytes(items);
  if (bytes > FIRESTORE_HARD_LIMIT_BYTES) {
    throw new Error(
      `El módulo "${label}" (${Math.round(bytes / 1024)} KB) se acerca al límite máximo de 1 MiB en Firestore. Archive registros históricos antiguos antes de continuar.`
    );
  }
  if (bytes > FIRESTORE_SOFT_WARN_BYTES && onWarn) {
    onWarn(
      `Advertencia de capacidad: "${label}" ocupa ${Math.round(bytes / 1024)} KB (cerca del límite de 1 MiB de Firestore).`
    );
  }
}

export function extractYearFromFolio(folio?: string): number | null {
  if (!folio) return null;
  const m = String(folio).trim().match(/^(?:MP|MC|OT|CAL)-(\d{4})-/i);
  if (!m) return null;
  const yr = parseInt(m[1], 10);
  return yr >= 2000 && yr <= 2100 ? yr : null;
}

export function deriveOrderYear(
  modulo: SubcollectionModuloName,
  record: Record<string, unknown>,
  fallbackYear = new Date().getFullYear()
): number {
  const clamp = (yr: number | null | undefined): number | null => {
    if (typeof yr !== 'number' || isNaN(yr)) return null;
    if (yr < 2000 || yr > 2100) return null;
    return yr;
  };

  const parseDateYear = (val: unknown): number | null => {
    if (typeof val !== 'string' || !val.trim()) return null;
    const datePart = val.trim().split(' ')[0];
    const parsed = parseFecha(datePart);
    return parsed ? clamp(parsed.getFullYear()) : null;
  };

  if (modulo === 'movimientosRepuestos') {
    return parseDateYear(record.fecha) ?? clamp(fallbackYear) ?? new Date().getFullYear();
  }

  const folioYear = clamp(extractYearFromFolio(typeof record.id_ot === 'string' ? record.id_ot : undefined));
  if (folioYear) return folioYear;

  if (modulo === 'historial') {
    return parseDateYear(record.fecha_real) ?? clamp(fallbackYear) ?? new Date().getFullYear();
  }

  if (modulo === 'calibraciones') {
    return (
      parseDateYear(record.fecha_programada) ??
      parseDateYear(record.fecha_tentativa) ??
      parseDateYear(record.fecha_emision) ??
      parseDateYear(record.fecha_real) ??
      clamp(fallbackYear) ??
      new Date().getFullYear()
    );
  }

  // correctivos / ordenesTrabajo
  return (
    parseDateYear(record.fecha_emision) ??
    parseDateYear(record.fecha_tentativa) ??
    parseDateYear(record.fecha_real) ??
    clamp(fallbackYear) ??
    new Date().getFullYear()
  );
}

export function getSubcolDocId(
  modulo: SubcollectionModuloName,
  record: Record<string, unknown>
): string {
  if (modulo === 'historial') {
    const idOt = typeof record.id_ot === 'string' ? record.id_ot.trim() : '';
    const eq = typeof record.codigo_eq === 'string' ? record.codigo_eq.trim() : '';
    const mes = typeof record.mes_n === 'number' ? record.mes_n : '';
    if (idOt && eq && mes !== '') {
      return makeSafeDocId(`${idOt}_${eq}_${mes}`);
    }
    return makeSafeDocId(String(record.id || `h_${Date.now()}`));
  }
  if (modulo === 'movimientosRepuestos') {
    return makeSafeDocId(String(record.id || `MOV-${Date.now()}`));
  }
  return makeSafeDocId(String(record.id_ot || `ORD-${Date.now()}`));
}

export function chunkArray<T>(items: T[], chunkSize = FIRESTORE_BATCH_LIMIT): T[][] {
  if (items.length === 0) return [];
  const size = Math.max(1, chunkSize);
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size));
  }
  return out;
}

export function normalizeSubcolPayload(
  empId: string,
  modulo: SubcollectionModuloName,
  raw: Record<string, unknown>,
  uid: string,
  withServerTimestamp = true
): { docId: string; data: Record<string, unknown> } {
  const docId = getSubcolDocId(modulo, raw);
  const anio = deriveOrderYear(modulo, raw);

  const base: Record<string, unknown> = { ...raw };

  if (modulo === 'historial') {
    base.id = String(base.id || docId).slice(0, 128);
    base.codigo_eq = String(base.codigo_eq || 'N/A');
    base.mes_n = typeof base.mes_n === 'number' ? base.mes_n : 1;
    base.fecha_real = String(base.fecha_real ?? '');
    base.id_ot = String(base.id_ot || docId);
    base.comentarios = String(base.comentarios ?? '');
    base.tecnico = String(base.tecnico ?? '');
  } else if (modulo === 'correctivos') {
    base.id_ot = String(base.id_ot || docId);
    base.codigo_eq = String(base.codigo_eq || 'N/A');
    base.cliente = String(base.cliente || empId);
    base.fecha_emision = String(base.fecha_emision ?? '');
    base.falla_reportada = String(base.falla_reportada ?? '');
    base.fecha_tentativa = String(base.fecha_tentativa ?? '');
    base.dias_tolerancia = typeof base.dias_tolerancia === 'number' ? base.dias_tolerancia : 2;
    base.estado = String(base.estado || 'Pendiente');
    base.fecha_real = String(base.fecha_real ?? '');
    base.acciones_realizadas = String(base.acciones_realizadas ?? '');
    base.tecnico = String(base.tecnico ?? '');
  } else if (modulo === 'ordenesTrabajo') {
    base.id_ot = String(base.id_ot || docId);
    base.codigo_eq = String(base.codigo_eq || 'N/A');
    base.cliente = String(base.cliente || empId);
    base.fecha_emision = String(base.fecha_emision ?? '');
    base.trabajo_solicitado = String(base.trabajo_solicitado ?? '');
    base.fecha_tentativa = String(base.fecha_tentativa ?? '');
    base.dias_tolerancia = typeof base.dias_tolerancia === 'number' ? base.dias_tolerancia : 3;
    base.estado = String(base.estado || 'Pendiente');
    base.fecha_real = String(base.fecha_real ?? '');
    base.acciones_realizadas = String(base.acciones_realizadas ?? '');
    base.tecnico = String(base.tecnico ?? '');
  } else if (modulo === 'calibraciones') {
    base.id_ot = String(base.id_ot || docId);
    base.codigo_eq = String(base.codigo_eq || 'N/A');
    base.cliente = String(base.cliente || empId);
    base.instrumento_nombre = String(base.instrumento_nombre ?? '');
    base.variable_medicion = String(base.variable_medicion ?? '');
    base.rango_operacion = String(base.rango_operacion ?? '');
    base.tolerancia_emp = String(base.tolerancia_emp ?? '');
    base.frecuencia_calibracion = String(base.frecuencia_calibracion ?? 'Anual');
    base.fecha_emision = String(base.fecha_emision ?? '');
    base.fecha_programada = String(base.fecha_programada ?? '');
    base.fecha_tentativa = String(base.fecha_tentativa ?? '');
    base.dias_tolerancia = typeof base.dias_tolerancia === 'number' ? base.dias_tolerancia : 7;
    base.estado = String(base.estado || 'Pendiente');
    base.fecha_real = String(base.fecha_real ?? '');
    base.metrologo_laboratorio = String(base.metrologo_laboratorio ?? '');
  } else if (modulo === 'movimientosRepuestos') {
    base.id = docId;
    base.repuesto_id = String(base.repuesto_id || 'REP');
    base.codigo_repuesto = String(base.codigo_repuesto || 'N/A');
    base.nombre_repuesto = String(base.nombre_repuesto || 'Repuesto');
    base.tipo = String(base.tipo || 'Ajuste');
    base.cantidad = typeof base.cantidad === 'number' ? base.cantidad : 0;
    base.stock_anterior = typeof base.stock_anterior === 'number' ? base.stock_anterior : 0;
    base.stock_nuevo = typeof base.stock_nuevo === 'number' ? base.stock_nuevo : 0;
    base.fecha = String(base.fecha ?? '');
    base.motivo = String(base.motivo ?? '');
    base.solicitante = String(base.solicitante ?? '');
  }

  const cleaned = stripUndefinedDeep({
    ...base,
    empresaCodigo: empId,
    anio,
    updatedBy: uid,
  }) as Record<string, unknown>;

  if (withServerTimestamp) {
    cleaned.updatedAt = serverTimestamp();
  }

  return { docId, data: cleaned };
}

export function stripSubcolEnvelope<T>(raw: Record<string, unknown>): T {
  const {
    empresaCodigo: _ec,
    anio: _an,
    updatedAt: _ua,
    updatedBy: _ub,
    ...rest
  } = raw;
  return rest as T;
}

export async function upsertSubcolRecordRepo(
  empId: string,
  modulo: SubcollectionModuloName,
  record: object,
  uid: string
): Promise<string> {
  const { docId, data } = normalizeSubcolPayload(
    empId,
    modulo,
    record as Record<string, unknown>,
    uid,
    true
  );
  const ref = doc(db, 'empresas', empId, modulo, docId);
  await setDoc(ref, data);
  return docId;
}

export async function mutateSubcolRecordTransactionRepo<T extends object>(
  empId: string,
  modulo: SubcollectionModuloName,
  docId: string,
  uid: string,
  mutator: (current: T | null) => T | null
): Promise<T | null> {
  const ref = doc(db, 'empresas', empId, modulo, docId);
  return await runTransaction(db, async (transaction) => {
    const snap = await transaction.get(ref);
    const current = snap.exists()
      ? stripSubcolEnvelope<T>(snap.data() as Record<string, unknown>)
      : null;
    const next = mutator(current);
    if (!next) return null;
    const { data } = normalizeSubcolPayload(
      empId,
      modulo,
      next as Record<string, unknown>,
      uid,
      true
    );
    transaction.set(ref, data);
    return stripSubcolEnvelope<T>(data);
  });
}

export async function deleteSubcolRecordRepo(
  empId: string,
  modulo: SubcollectionModuloName,
  docId: string
): Promise<void> {
  await deleteDoc(doc(db, 'empresas', empId, modulo, docId));
}

export async function writeSubcolBatchRepo(
  empId: string,
  modulo: SubcollectionModuloName,
  records: object[],
  uid: string,
  onPathChange?: (path: string) => void
): Promise<void> {
  if (records.length === 0) return;

  // Deduplicate by docId within batch so Firestore batch.set never targets the same doc twice
  const deduped = new Map<string, Record<string, unknown>>();
  for (const r of records) {
    const { docId, data } = normalizeSubcolPayload(
      empId,
      modulo,
      r as Record<string, unknown>,
      uid,
      true
    );
    deduped.set(docId, data);
  }

  const entries = Array.from(deduped.entries());
  const chunks = chunkArray(entries, FIRESTORE_BATCH_LIMIT);
  for (const chunk of chunks) {
    const batch = writeBatch(db);
    for (const [docId, data] of chunk) {
      const path = `empresas/${empId}/${modulo}/${docId}`;
      onPathChange?.(path);
      batch.set(doc(db, 'empresas', empId, modulo, docId), data);
    }
    await batch.commit();
  }
}

export async function deleteSubcollectionAllRepo(
  empId: string,
  modulo: SubcollectionModuloName
): Promise<void> {
  const snap = await getDocs(collection(db, 'empresas', empId, modulo));
  if (snap.empty) return;
  const chunks = chunkArray(snap.docs, FIRESTORE_BATCH_LIMIT);
  for (const chunk of chunks) {
    const batch = writeBatch(db);
    for (const d of chunk) {
      batch.delete(d.ref);
    }
    await batch.commit();
  }
}

/**
 * Idempotent, non-destructive automatic migration from legacy
 * `empresas/{empId}/datos/{subMod}.items[]` into per-record subcollection docs.
 * Never overwrites newer subcollection records that already exist.
 * For read-only users without write permissions on a module, returns unmigrated items
 * so the UI can display them without throwing permission errors.
 */
export async function migrateCompanyLegacyModulesRepo(
  empId: string,
  uid: string,
  canWriteModulo: (mod: SubcollectionModuloName) => boolean
): Promise<Partial<Record<SubcollectionModuloName, unknown[]>>> {
  const fallbackReadOnly: Partial<Record<SubcollectionModuloName, unknown[]>> = {};

  for (const mod of SUBCOLLECTION_MODULOS) {
    try {
      const legacyRef = doc(db, 'empresas', empId, 'datos', mod);
      const legacySnap = await getDoc(legacyRef);
      if (!legacySnap.exists()) continue;

      const legacyItems = legacySnap.data()?.items;
      if (!Array.isArray(legacyItems) || legacyItems.length === 0) continue;

      if (!canWriteModulo(mod)) {
        fallbackReadOnly[mod] = legacyItems;
        continue;
      }

      const existingSnap = await getDocs(collection(db, 'empresas', empId, mod));
      const existingIds = new Set(existingSnap.docs.map((d) => d.id));

      const pendingToWrite: Array<Record<string, unknown>> = [];
      for (const raw of legacyItems) {
        if (!raw || typeof raw !== 'object') continue;
        const rec = raw as Record<string, unknown>;
        const docId = getSubcolDocId(mod, rec);
        if (!existingIds.has(docId)) {
          pendingToWrite.push(rec);
        }
      }

      if (pendingToWrite.length > 0) {
        await writeSubcolBatchRepo(empId, mod, pendingToWrite, uid);
      }

      // Clear legacy array only after all subcollection batches committed
      await updateDoc(legacyRef, {
        items: [],
        updatedAt: serverTimestamp(),
        updatedBy: uid,
      });
    } catch {
      // Leave legacy doc intact for next authorized attempt
    }
  }

  return fallbackReadOnly;
}

export async function renameClienteInSubcollectionsRepo(
  empId: string,
  oldNombre: string,
  newNombre: string,
  uid: string
): Promise<void> {
  const mods: SubcollectionModuloName[] = ['correctivos', 'ordenesTrabajo', 'calibraciones'];
  for (const mod of mods) {
    const snap = await getDocs(collection(db, 'empresas', empId, mod));
    const toUpdate = snap.docs.filter((d) => d.data()?.cliente === oldNombre);
    const chunks = chunkArray(toUpdate, FIRESTORE_BATCH_LIMIT);
    for (const chunk of chunks) {
      const batch = writeBatch(db);
      for (const d of chunk) {
        batch.update(d.ref, {
          cliente: newNombre,
          updatedAt: serverTimestamp(),
          updatedBy: uid,
        });
      }
      await batch.commit();
    }
  }
}

export async function exportFullEmpresaDataRepo(clientes: Cliente[]): Promise<{
  equipos: Equipo[];
  instrumentos: Instrumento[];
  repuestos: Repuesto[];
  tecnicos: Tecnico[];
  sistemas: Sistema[];
  historial: RegistroHistorialMP[];
  correctivos: OrdenCorrectivo[];
  ordenesTrabajo: OrdenTrabajoOT[];
  calibraciones: OrdenCalibracion[];
  movimientosRepuestos: MovimientoRepuesto[];
}> {
  const equipos: Equipo[] = [];
  const instrumentos: Instrumento[] = [];
  const repuestos: Repuesto[] = [];
  const tecnicos: Tecnico[] = [];
  const sistemas: Sistema[] = [];
  const historial: RegistroHistorialMP[] = [];
  const correctivos: OrdenCorrectivo[] = [];
  const ordenesTrabajo: OrdenTrabajoOT[] = [];
  const calibraciones: OrdenCalibracion[] = [];
  const movimientosRepuestos: MovimientoRepuesto[] = [];

  for (const cli of clientes) {
    const empId = makeSafeDocId(cli.codigo);

    for (const mod of CATALOG_MODULOS) {
      try {
        const snap = await getDoc(doc(db, 'empresas', empId, 'datos', mod));
        const items = snap.exists() ? ((snap.data().items as unknown[]) || []) : [];
        if (mod === 'equipos') equipos.push(...(items as Equipo[]));
        else if (mod === 'instrumentos') instrumentos.push(...(items as Instrumento[]));
        else if (mod === 'repuestos') repuestos.push(...(items as Repuesto[]));
        else if (mod === 'tecnicos') tecnicos.push(...(items as Tecnico[]));
        else if (mod === 'sistemas') sistemas.push(...(items as Sistema[]));
      } catch {
        // ignore missing module
      }
    }

    for (const subMod of SUBCOLLECTION_MODULOS) {
      try {
        const snap = await getDocs(collection(db, 'empresas', empId, subMod));
        const items = snap.docs.map((d) =>
          stripSubcolEnvelope<Record<string, unknown>>(d.data() as Record<string, unknown>)
        );
        if (subMod === 'historial') historial.push(...(items as unknown as RegistroHistorialMP[]));
        else if (subMod === 'correctivos') correctivos.push(...(items as unknown as OrdenCorrectivo[]));
        else if (subMod === 'ordenesTrabajo') ordenesTrabajo.push(...(items as unknown as OrdenTrabajoOT[]));
        else if (subMod === 'calibraciones') calibraciones.push(...(items as unknown as OrdenCalibracion[]));
        else if (subMod === 'movimientosRepuestos') {
          movimientosRepuestos.push(...(items as unknown as MovimientoRepuesto[]));
        }
      } catch {
        // ignore
      }
    }
  }

  return {
    equipos,
    instrumentos,
    repuestos,
    tecnicos,
    sistemas,
    historial,
    correctivos,
    ordenesTrabajo,
    calibraciones,
    movimientosRepuestos,
  };
}

export async function persistEmpresaModuloRepo(
  empId: string,
  modulo: ModuloDatosName,
  items: unknown[],
  uid: string,
  onWarn?: (msg: string) => void
): Promise<void> {
  checkModuloCapacity(items, modulo, onWarn);

  const docRef = doc(db, 'empresas', empId, 'datos', modulo);
  const snap = await getDoc(docRef);
  const payload = stripUndefinedDeep({
    empresaCodigo: empId,
    modulo,
    items,
    updatedAt: serverTimestamp(),
    updatedBy: uid,
  });
  if (snap.exists()) {
    await updateDoc(docRef, {
      items: payload.items,
      updatedAt: serverTimestamp(),
      updatedBy: uid,
    });
  } else {
    await setDoc(docRef, payload);
  }
}

/**
 * Atomically reads the latest Firestore array for a company catalog module, transforms it via `mutator`,
 * validates the 1 MiB / item-count boundaries, and commits inside a Firestore transaction so
 * concurrent updates from multiple users never overwrite each other silently.
 */
export async function mutateEmpresaModuloTransactionRepo<T>(
  empId: string,
  modulo: ModuloDatosName,
  uid: string,
  mutator: (currentItems: T[]) => T[],
  onWarn?: (msg: string) => void
): Promise<T[]> {
  const docRef = doc(db, 'empresas', empId, 'datos', modulo);

  const result = await runTransaction(db, async (transaction) => {
    const snap = await transaction.get(docRef);
    const currentItems: T[] = snap.exists()
      ? (((snap.data()?.items as T[]) || []).slice())
      : [];

    const nextItems = mutator(currentItems);
    checkModuloCapacity(nextItems, modulo, onWarn);
    const cleanItems = stripUndefinedDeep(nextItems) as T[];

    if (
      snap.exists() &&
      snap.data()?.empresaCodigo === empId &&
      snap.data()?.modulo === modulo
    ) {
      transaction.update(docRef, {
        items: cleanItems,
        updatedAt: serverTimestamp(),
        updatedBy: uid,
      });
    } else {
      transaction.set(docRef, {
        empresaCodigo: empId,
        modulo,
        items: cleanItems,
        updatedAt: serverTimestamp(),
        updatedBy: uid,
      });
    }

    return cleanItems;
  });

  return result;
}

export async function mutateCatalogoTransactionRepo<T>(
  catalogo: 'sistemas' | 'frecuencias' | 'tecnicos' | 'empresas_index',
  uid: string,
  mutator: (currentItems: T[]) => T[],
  onWarn?: (msg: string) => void
): Promise<T[]> {
  const docRef = doc(db, 'catalogos', catalogo);

  const result = await runTransaction(db, async (transaction) => {
    const snap = await transaction.get(docRef);
    const currentItems: T[] = snap.exists()
      ? (((snap.data()?.items as T[]) || []).slice())
      : [];

    const nextItems = mutator(currentItems);
    const bytes = estimatePayloadBytes(nextItems);
    if (bytes > FIRESTORE_HARD_LIMIT_BYTES) {
      throw new Error(
        `El catálogo "${catalogo}" (${Math.round(bytes / 1024)} KB) supera el límite seguro de 1 MiB.`
      );
    }
    if (bytes > FIRESTORE_SOFT_WARN_BYTES && onWarn) {
      onWarn(
        `El catálogo "${catalogo}" ocupa ${Math.round(bytes / 1024)} KB (cerca del límite de 1 MiB).`
      );
    }

    const cleanItems = stripUndefinedDeep(nextItems) as T[];
    if (snap.exists() && snap.data()?.catalogo === catalogo) {
      transaction.update(docRef, {
        items: cleanItems,
        updatedAt: serverTimestamp(),
        updatedBy: uid,
      });
    } else {
      transaction.set(docRef, {
        catalogo,
        items: cleanItems,
        updatedAt: serverTimestamp(),
        updatedBy: uid,
      });
    }
    return cleanItems;
  });

  return result;
}

export async function persistCatalogoRepo(
  catalogo: 'sistemas' | 'frecuencias' | 'tecnicos' | 'empresas_index',
  items: unknown[],
  uid: string,
  onWarn?: (msg: string) => void
): Promise<void> {
  const bytes = estimatePayloadBytes(items);
  if (bytes > FIRESTORE_HARD_LIMIT_BYTES) {
    throw new Error(
      `El catálogo "${catalogo}" (${Math.round(bytes / 1024)} KB) supera el límite seguro de 1 MiB.`
    );
  }
  if (bytes > FIRESTORE_SOFT_WARN_BYTES && onWarn) {
    onWarn(
      `El catálogo "${catalogo}" ocupa ${Math.round(bytes / 1024)} KB (cerca del límite de 1 MiB).`
    );
  }

  const docRef = doc(db, 'catalogos', catalogo);
  const snap = await getDoc(docRef);
  const cleanItems = stripUndefinedDeep(items);
  if (snap.exists()) {
    await updateDoc(docRef, {
      items: cleanItems,
      updatedAt: serverTimestamp(),
      updatedBy: uid,
    });
  } else {
    await setDoc(docRef, {
      catalogo,
      items: cleanItems,
      updatedAt: serverTimestamp(),
      updatedBy: uid,
    });
  }
}

async function upsertEmpresaDocument(cli: Cliente): Promise<string> {
  const empId = makeSafeDocId(cli.codigo);
  const empRef = doc(db, 'empresas', empId);
  const empSnap = await getDoc(empRef);
  const empUpdateFields = stripUndefinedDeep({
    nombre: cli.nombre,
    rut: cli.rut || '',
    direccion: cli.direccion || '',
    telefono: cli.telefono || '',
    correo: cli.correo || '',
    trabaja_terceros: Boolean(cli.trabaja_terceros),
    ...(cli.logo ? { logo: cli.logo } : {}),
    updatedAt: serverTimestamp(),
  });

  if (empSnap.exists()) {
    const existingEmp = empSnap.data();
    if (existingEmp?.createdAt && existingEmp?.codigo === empId) {
      await updateDoc(empRef, empUpdateFields);
    } else {
      await deleteDoc(empRef);
      await setDoc(empRef, {
        codigo: empId,
        ...empUpdateFields,
        createdAt: serverTimestamp(),
      });
    }
  } else {
    await setDoc(empRef, {
      codigo: empId,
      ...empUpdateFields,
      createdAt: serverTimestamp(),
    });
  }

  return empId;
}

async function writeCompanyBuckets(params: {
  cli: Cliente;
  empId: string;
  isFirstCompany: boolean;
  uid: string;
  equipos: Equipo[];
  instrumentos: Instrumento[];
  historial: RegistroHistorialMP[];
  correctivos: OrdenCorrectivo[];
  ordenesTrabajo: OrdenTrabajoOT[];
  calibraciones: OrdenCalibracion[];
  repuestos: Repuesto[];
  movimientosRepuestos: MovimientoRepuesto[];
  tecnicos?: Tecnico[];
  sistemas?: Sistema[];
  clearExistingSubcollections?: boolean;
  onPathChange?: (path: string) => void;
}): Promise<void> {
  const { cli, empId, isFirstCompany, uid, onPathChange, clearExistingSubcollections } = params;
  const eqEmp = params.equipos.filter((e) => e.cliente.trim() === cli.nombre.trim());
  const eqCodes = new Set(eqEmp.map((e) => e.codigo_eq.trim().toUpperCase()));
  const instEmp = params.instrumentos.filter((ins) => ins.cliente.trim() === cli.nombre.trim());
  const histEmp = params.historial.filter((h) => eqCodes.has(h.codigo_eq.trim().toUpperCase()));
  const mcEmp = params.correctivos.filter((c) => c.cliente.trim() === cli.nombre.trim());
  const otEmp = params.ordenesTrabajo.filter((o) => o.cliente.trim() === cli.nombre.trim());
  const calEmp = params.calibraciones.filter((c) => c.cliente.trim() === cli.nombre.trim());
  const repEmp = params.repuestos.filter(
    (r) =>
      r.cliente.trim() === cli.nombre.trim() ||
      (isFirstCompany && r.cliente === 'Todas las Plantas')
  );
  const repIds = new Set(repEmp.map((r) => r.id));
  const movEmp = params.movimientosRepuestos.filter((m) => repIds.has(m.repuesto_id));
  const tecEmp = (params.tecnicos || []).filter((t) => tecnicoPerteneceAEmpresa(t, cli.nombre));
  const sisEmp = params.sistemas || [];

  const catalogBuckets: Record<CatalogoModuloName, unknown[]> = {
    equipos: eqEmp,
    instrumentos: instEmp,
    repuestos: repEmp,
    tecnicos: tecEmp,
    sistemas: sisEmp,
  };

  for (const mod of CATALOG_MODULOS) {
    onPathChange?.(`empresas/${empId}/datos/${mod}`);
    const modRef = doc(db, 'empresas', empId, 'datos', mod);
    const modSnap = await getDoc(modRef);
    const cleanItems = stripUndefinedDeep(catalogBuckets[mod]);
    if (
      modSnap.exists() &&
      modSnap.data()?.empresaCodigo === empId &&
      modSnap.data()?.modulo === mod
    ) {
      await updateDoc(modRef, {
        items: cleanItems,
        updatedAt: serverTimestamp(),
        updatedBy: uid,
      });
    } else {
      await setDoc(modRef, {
        empresaCodigo: empId,
        modulo: mod,
        items: cleanItems,
        updatedAt: serverTimestamp(),
        updatedBy: uid,
      });
    }
  }

  const subcolBuckets: Record<SubcollectionModuloName, Array<Record<string, unknown>>> = {
    historial: histEmp as unknown as Array<Record<string, unknown>>,
    correctivos: mcEmp as unknown as Array<Record<string, unknown>>,
    ordenesTrabajo: otEmp as unknown as Array<Record<string, unknown>>,
    calibraciones: calEmp as unknown as Array<Record<string, unknown>>,
    movimientosRepuestos: movEmp as unknown as Array<Record<string, unknown>>,
  };

  for (const subMod of SUBCOLLECTION_MODULOS) {
    if (clearExistingSubcollections) {
      onPathChange?.(`empresas/${empId}/${subMod}`);
      await deleteSubcollectionAllRepo(empId, subMod);
    }
    await writeSubcolBatchRepo(empId, subMod, subcolBuckets[subMod], uid, onPathChange);

    // Ensure legacy datos/{subMod} stays empty so migration doesn't re-trigger
    onPathChange?.(`empresas/${empId}/datos/${subMod}`);
    const legacyRef = doc(db, 'empresas', empId, 'datos', subMod);
    const legacySnap = await getDoc(legacyRef);
    if (legacySnap.exists()) {
      const legacyItems = legacySnap.data()?.items;
      if (Array.isArray(legacyItems) && legacyItems.length > 0) {
        await updateDoc(legacyRef, {
          items: [],
          updatedAt: serverTimestamp(),
          updatedBy: uid,
        });
      }
    }
  }
}

export async function seedFirestoreIfEmptyRepo(uid: string): Promise<void> {
  const idxRef = doc(db, 'catalogos', 'empresas_index');
  const idxSnap = await getDoc(idxRef);
  if (idxSnap.exists()) return;

  // Lazy-load initial seed data so it never inflates the main bundle
  const initial = await import('../utils/initialData');

  const rawClientes = loadLegacyStorage<Cliente[]>(
    LEGACY_STORAGE_KEYS.CLIENTES,
    initial.INITIAL_CLIENTES
  ).map((c) => {
    if (!c.logo) {
      const initMatch = initial.INITIAL_CLIENTES.find(
        (ic) => ic.codigo === c.codigo || ic.nombre.trim() === c.nombre.trim()
      );
      if (initMatch?.logo) return { ...c, logo: initMatch.logo };
    }
    return c;
  });
  const rawSistemas = loadLegacyStorage<Sistema[]>(
    LEGACY_STORAGE_KEYS.SISTEMAS,
    initial.INITIAL_SISTEMAS
  );
  const rawFrecuencias = loadLegacyStorage<FrecuenciaConfig[]>(
    LEGACY_STORAGE_KEYS.FRECUENCIAS,
    initial.INITIAL_FRECUENCIAS
  );
  const rawTecnicos = loadLegacyStorage<Tecnico[]>(
    LEGACY_STORAGE_KEYS.TECNICOS,
    initial.INITIAL_TECNICOS
  );
  const rawEquipos = loadLegacyStorage<Equipo[]>(
    LEGACY_STORAGE_KEYS.EQUIPOS,
    initial.INITIAL_EQUIPOS
  ).map((eq, idx) => ({
    ...eq,
    id: eq.id || `${eq.codigo_eq}___${eq.frecuencia.trim()}` || `eq_${idx}`,
  }));
  const rawHistorial = loadLegacyStorage<RegistroHistorialMP[]>(
    LEGACY_STORAGE_KEYS.HISTORIAL,
    initial.INITIAL_HISTORIAL
  );
  const rawCorrectivos = loadLegacyStorage<OrdenCorrectivo[]>(
    LEGACY_STORAGE_KEYS.CORRECTIVOS,
    initial.INITIAL_CORRECTIVOS
  );
  const rawOT = loadLegacyStorage<OrdenTrabajoOT[]>(
    LEGACY_STORAGE_KEYS.ORDENES_TRABAJO,
    initial.INITIAL_ORDENES_TRABAJO
  );
  const rawCal = loadLegacyStorage<OrdenCalibracion[]>(
    LEGACY_STORAGE_KEYS.CALIBRACIONES,
    initial.INITIAL_CALIBRACIONES
  );
  const rawInst = loadLegacyStorage<Instrumento[]>(
    LEGACY_STORAGE_KEYS.INSTRUMENTOS,
    initial.INITIAL_INSTRUMENTOS
  ).map((inst) => {
    if (inst.fecha_proxima) return inst;
    const initMatch = initial.INITIAL_INSTRUMENTOS.find((i) => i.codigo_inst === inst.codigo_inst);
    if (initMatch?.fecha_proxima) return { ...inst, fecha_proxima: initMatch.fecha_proxima };
    return {
      ...inst,
      fecha_proxima: formatFechaYYYYMMDD(parseFecha(inst.fecha_alta) || new Date()),
    };
  });
  const rawRepuestos = loadLegacyStorage<Repuesto[]>(
    LEGACY_STORAGE_KEYS.REPUESTOS,
    initial.INITIAL_REPUESTOS
  );
  const rawMovs = loadLegacyStorage<MovimientoRepuesto[]>(
    LEGACY_STORAGE_KEYS.MOVIMIENTOS_REPUESTOS,
    initial.INITIAL_MOVIMIENTOS_REPUESTOS
  );

  await setDoc(
    doc(db, 'catalogos', 'sistemas'),
    stripUndefinedDeep({
      catalogo: 'sistemas',
      items: rawSistemas,
      updatedAt: serverTimestamp(),
      updatedBy: uid,
    })
  );
  await setDoc(
    doc(db, 'catalogos', 'frecuencias'),
    stripUndefinedDeep({
      catalogo: 'frecuencias',
      items: rawFrecuencias,
      updatedAt: serverTimestamp(),
      updatedBy: uid,
    })
  );
  await setDoc(
    doc(db, 'catalogos', 'tecnicos'),
    stripUndefinedDeep({
      catalogo: 'tecnicos',
      items: rawTecnicos,
      updatedAt: serverTimestamp(),
      updatedBy: uid,
    })
  );

  const empresaIds: string[] = [];
  for (let i = 0; i < rawClientes.length; i++) {
    const cli = rawClientes[i];
    const empId = await upsertEmpresaDocument(cli);
    empresaIds.push(empId);
    await writeCompanyBuckets({
      cli,
      empId,
      isFirstCompany: i === 0,
      uid,
      equipos: rawEquipos,
      instrumentos: rawInst,
      historial: rawHistorial,
      correctivos: rawCorrectivos,
      ordenesTrabajo: rawOT,
      calibraciones: rawCal,
      repuestos: rawRepuestos,
      movimientosRepuestos: rawMovs,
      tecnicos: rawTecnicos,
      sistemas: rawSistemas,
      clearExistingSubcollections: false,
    });
  }

  await setDoc(idxRef, {
    catalogo: 'empresas_index',
    items: empresaIds,
    updatedAt: serverTimestamp(),
    updatedBy: uid,
  });
}

export async function deleteEmpresaCompleteRepo(empId: string): Promise<void> {
  for (const subMod of SUBCOLLECTION_MODULOS) {
    try {
      await deleteSubcollectionAllRepo(empId, subMod);
    } catch {
      // ignore
    }
  }
  for (const mod of MODULOS_DATOS) {
    try {
      await deleteDoc(doc(db, 'empresas', empId, 'datos', mod));
    } catch {
      // ignore
    }
  }
  try {
    await deleteDoc(doc(db, 'empresas', empId, 'config', 'usuarios'));
  } catch {
    // ignore
  }
  await deleteDoc(doc(db, 'empresas', empId));
}

export async function resetAllDataRepo(existingClientes: Cliente[], uid: string): Promise<string> {
  const initial = await import('../utils/initialData');
  let currentPath = 'catalogos/sistemas';

  try {
    currentPath = 'catalogos/sistemas';
    await persistCatalogoRepo('sistemas', initial.INITIAL_SISTEMAS, uid);
    currentPath = 'catalogos/frecuencias';
    await persistCatalogoRepo('frecuencias', initial.INITIAL_FRECUENCIAS, uid);
    currentPath = 'catalogos/tecnicos';
    await persistCatalogoRepo('tecnicos', initial.INITIAL_TECNICOS, uid);

    const initIds = initial.INITIAL_CLIENTES.map((c) => makeSafeDocId(c.codigo));
    const existingExtraIds = existingClientes
      .map((c) => makeSafeDocId(c.codigo))
      .filter((id) => !initIds.includes(id));

    for (let i = 0; i < initial.INITIAL_CLIENTES.length; i++) {
      const cli = initial.INITIAL_CLIENTES[i];
      currentPath = `empresas/${makeSafeDocId(cli.codigo)}`;
      const empId = await upsertEmpresaDocument(cli);
      await writeCompanyBuckets({
        cli,
        empId,
        isFirstCompany: i === 0,
        uid,
        equipos: initial.INITIAL_EQUIPOS,
        instrumentos: initial.INITIAL_INSTRUMENTOS,
        historial: initial.INITIAL_HISTORIAL,
        correctivos: initial.INITIAL_CORRECTIVOS,
        ordenesTrabajo: initial.INITIAL_ORDENES_TRABAJO,
        calibraciones: initial.INITIAL_CALIBRACIONES,
        repuestos: initial.INITIAL_REPUESTOS,
        movimientosRepuestos: initial.INITIAL_MOVIMIENTOS_REPUESTOS,
        tecnicos: initial.INITIAL_TECNICOS,
        sistemas: initial.INITIAL_SISTEMAS,
        clearExistingSubcollections: true,
        onPathChange: (p) => {
          currentPath = p;
        },
      });
    }

    currentPath = 'catalogos/empresas_index';
    await persistCatalogoRepo('empresas_index', initIds, uid);

    for (const id of existingExtraIds) {
      currentPath = `empresas/${id}`;
      try {
        await deleteEmpresaCompleteRepo(id);
      } catch {
        // ignore
      }
    }

    return initial.INITIAL_CLIENTES[0]?.nombre || 'Todos';
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, currentPath);
  }
}

export async function importBackupRepo(
  backup: Record<string, unknown>,
  existingClientes: Cliente[],
  uid: string
): Promise<void> {
  let currentPath = 'catalogos/sistemas';
  try {
    const bSistemas = Array.isArray(backup.sistemas) ? (backup.sistemas as Sistema[]) : undefined;
    const bTecnicos = Array.isArray(backup.tecnicos) ? (backup.tecnicos as Tecnico[]) : undefined;

    if (bSistemas) {
      currentPath = 'catalogos/sistemas';
      await persistCatalogoRepo('sistemas', bSistemas, uid);
    }
    if (Array.isArray(backup.frecuencias)) {
      currentPath = 'catalogos/frecuencias';
      await persistCatalogoRepo('frecuencias', backup.frecuencias, uid);
    }
    if (bTecnicos) {
      currentPath = 'catalogos/tecnicos';
      await persistCatalogoRepo('tecnicos', bTecnicos, uid);
    }

    const bClientes = Array.isArray(backup.clientes)
      ? (backup.clientes as Cliente[])
      : existingClientes;
    const bEquipos = Array.isArray(backup.equipos) ? (backup.equipos as Equipo[]) : [];
    const bInst = Array.isArray(backup.instrumentos) ? (backup.instrumentos as Instrumento[]) : [];
    const bHist = Array.isArray(backup.historial)
      ? (backup.historial as RegistroHistorialMP[])
      : [];
    const bMc = Array.isArray(backup.correctivos) ? (backup.correctivos as OrdenCorrectivo[]) : [];
    const bOt = Array.isArray(backup.ordenesTrabajo)
      ? (backup.ordenesTrabajo as OrdenTrabajoOT[])
      : [];
    const bCal = Array.isArray(backup.calibraciones)
      ? (backup.calibraciones as OrdenCalibracion[])
      : [];
    const bRep = Array.isArray(backup.repuestos) ? (backup.repuestos as Repuesto[]) : [];
    const bMov = Array.isArray(backup.movimientosRepuestos)
      ? (backup.movimientosRepuestos as MovimientoRepuesto[])
      : [];

    const ids: string[] = [];
    for (let i = 0; i < bClientes.length; i++) {
      const cli = bClientes[i];
      currentPath = `empresas/${makeSafeDocId(cli.codigo)}`;
      const empId = await upsertEmpresaDocument(cli);
      ids.push(empId);
      await writeCompanyBuckets({
        cli,
        empId,
        isFirstCompany: i === 0,
        uid,
        equipos: bEquipos,
        instrumentos: bInst,
        historial: bHist,
        correctivos: bMc,
        ordenesTrabajo: bOt,
        calibraciones: bCal,
        repuestos: bRep,
        movimientosRepuestos: bMov,
        tecnicos: bTecnicos,
        sistemas: bSistemas,
        clearExistingSubcollections: true,
        onPathChange: (p) => {
          currentPath = p;
        },
      });
    }
    currentPath = 'catalogos/empresas_index';
    await persistCatalogoRepo('empresas_index', ids, uid);
  } catch (e) {
    handleFirestoreError(e, OperationType.WRITE, currentPath);
  }
}
