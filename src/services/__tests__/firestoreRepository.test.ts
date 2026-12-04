import { describe, expect, it, vi } from 'vitest';
import {
  checkModuloCapacity,
  chunkArray,
  deriveOrderYear,
  estimatePayloadBytes,
  extractYearFromFolio,
  FIRESTORE_HARD_LIMIT_BYTES,
  FIRESTORE_MAX_MODULO_ITEMS,
  FIRESTORE_SOFT_WARN_BYTES,
  getSubcolDocId,
  isSubcollectionModulo,
  normalizeSubcolPayload,
  stripSubcolEnvelope,
} from '../firestoreRepository';

describe('firestoreRepository capacity guardrails', () => {
  it('estimates UTF-8 payload sizes accurately', () => {
    const bytes = estimatePayloadBytes([{ nombre: 'Bomba Centrífuga', codigo: 'B-01' }]);
    expect(bytes).toBeGreaterThan(40);
    expect(bytes).toBeLessThan(120);
  });

  it('emits soft warning above FIRESTORE_SOFT_WARN_BYTES without throwing', () => {
    const onWarn = vi.fn();
    const bigString = 'x'.repeat(Math.ceil((FIRESTORE_SOFT_WARN_BYTES + 10_000) / 1));
    checkModuloCapacity([{ payload: bigString }], 'historial', onWarn);
    expect(onWarn).toHaveBeenCalledTimes(1);
    expect(onWarn.mock.calls[0][0]).toContain('historial');
  });

  it('throws before exceeding the 1 MiB Firestore document limit', () => {
    const tooBig = 'x'.repeat(FIRESTORE_HARD_LIMIT_BYTES + 5_000);
    expect(() => checkModuloCapacity([{ payload: tooBig }], 'equipos')).toThrow(/1 MiB/);
  });

  it('throws when array exceeds FIRESTORE_MAX_MODULO_ITEMS', () => {
    const many = Array.from({ length: FIRESTORE_MAX_MODULO_ITEMS + 1 }, (_, i) => i);
    expect(() => checkModuloCapacity(many, 'movimientosRepuestos')).toThrow(/superó el límite/);
  });
});

describe('firestoreRepository subcollection helpers', () => {
  it('classifies transactional vs catalog modules correctly', () => {
    expect(isSubcollectionModulo('historial')).toBe(true);
    expect(isSubcollectionModulo('correctivos')).toBe(true);
    expect(isSubcollectionModulo('ordenesTrabajo')).toBe(true);
    expect(isSubcollectionModulo('calibraciones')).toBe(true);
    expect(isSubcollectionModulo('movimientosRepuestos')).toBe(true);
    expect(isSubcollectionModulo('equipos')).toBe(false);
    expect(isSubcollectionModulo('tecnicos')).toBe(false);
  });

  it('extracts 4-digit year from standard folios', () => {
    expect(extractYearFromFolio('MC-2026-04-0001')).toBe(2026);
    expect(extractYearFromFolio('OT-2025-12-0019')).toBe(2025);
    expect(extractYearFromFolio('CAL-2027-01-0003')).toBe(2027);
    expect(extractYearFromFolio('MP-2024-06-EQ01')).toBe(2024);
    expect(extractYearFromFolio('INVALID-FOO')).toBeNull();
  });

  it('derives year from folio first and falls back cleanly to dates', () => {
    expect(
      deriveOrderYear('correctivos', {
        id_ot: 'MC-2025-11-0004',
        fecha_emision: '02/01/2026',
      })
    ).toBe(2025);

    expect(
      deriveOrderYear('movimientosRepuestos', {
        fecha: '15/08/2025 14:30',
      })
    ).toBe(2025);

    expect(
      deriveOrderYear('calibraciones', {
        id_ot: 'SIN-FOLIO',
        fecha_programada: '10/03/2028',
      })
    ).toBe(2028);

    expect(
      deriveOrderYear('historial', {
        id_ot: 'SIN-FOLIO',
        fecha_real: '2024-09-21',
      })
    ).toBe(2024);
  });

  it('builds deterministic Firestore-safe doc IDs', () => {
    expect(
      getSubcolDocId('historial', {
        id_ot: 'MP-2026-01',
        codigo_eq: 'CH/01',
        mes_n: 3,
      })
    ).toBe('MP-2026-01_CH-01_3');

    expect(getSubcolDocId('correctivos', { id_ot: 'MC-2026-04-0001' })).toBe('MC-2026-04-0001');
    expect(getSubcolDocId('movimientosRepuestos', { id: 'MOV-123' })).toBe('MOV-123');
  });

  it('chunks arrays into batch-safe slices', () => {
    expect(chunkArray([], 400)).toEqual([]);
    expect(chunkArray([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
  });

  it('normalizes subcollection payload and strips envelope cleanly', () => {
    const { docId, data } = normalizeSubcolPayload(
      'PLANTA_A',
      'correctivos',
      {
        id_ot: 'MC-2026-04-0002',
        codigo_eq: 'BOM-01',
        cliente: 'Planta A',
        fecha_emision: '10/04/2026',
        falla_reportada: 'Vibración',
        fecha_tentativa: '12/04/2026',
        dias_tolerancia: 2,
        estado: 'Pendiente',
        fecha_real: '',
        acciones_realizadas: '',
        tecnico: 'Juan',
        optionalEmpty: undefined,
      },
      'uid_admin',
      false
    );

    expect(docId).toBe('MC-2026-04-0002');
    expect(data.empresaCodigo).toBe('PLANTA_A');
    expect(data.anio).toBe(2026);
    expect(data.updatedBy).toBe('uid_admin');
    expect('optionalEmpty' in data).toBe(false);

    const stripped = stripSubcolEnvelope<Record<string, unknown>>(data);
    expect(stripped.id_ot).toBe('MC-2026-04-0002');
    expect('empresaCodigo' in stripped).toBe(false);
    expect('anio' in stripped).toBe(false);
    expect('updatedBy' in stripped).toBe(false);
  });
});
