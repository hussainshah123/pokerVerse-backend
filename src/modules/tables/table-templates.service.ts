import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { TableDesign } from '../../contracts/game.contracts.js';
import type { TableConfig } from './table.js';

export interface TableTemplate {
  templateId: string;
  name: string;
  maxSeats: 2 | 6 | 9;
  smallBlind: number;
  bigBlind: number;
  minBuyIn: number;
  maxBuyIn: number;
  /** null = the server default (TURN_SECONDS). */
  turnSeconds: number | null;
  enabled: boolean;
  /** Keep one table of it open in the lobby. */
  seeded: boolean;
  /** Admin-chosen look; null = the app picks one from the name. */
  design: TableDesign | null;
  createdAt: number;
  updatedAt: number;
}

export type TemplateInput = Pick<TableTemplate, 'name' | 'maxSeats' | 'smallBlind' | 'bigBlind' | 'minBuyIn' | 'maxBuyIn'> &
  Partial<Pick<TableTemplate, 'turnSeconds' | 'enabled' | 'seeded' | 'design'>>;


/** The cash tables opened at startup (formerly SEED_TABLES). */
export const SEED_TEMPLATES: TemplateInput[] = [
  { name: 'Emerald Lounge', maxSeats: 6, smallBlind: 50, bigBlind: 100, minBuyIn: 2_000, maxBuyIn: 10_000 },
  { name: 'Ivory Room', maxSeats: 6, smallBlind: 25, bigBlind: 50, minBuyIn: 1_000, maxBuyIn: 5_000 },
  { name: 'Gold Reserve', maxSeats: 6, smallBlind: 250, bigBlind: 500, minBuyIn: 10_000, maxBuyIn: 50_000 },
  { name: 'Teal Heads-Up', maxSeats: 2, smallBlind: 100, bigBlind: 200, minBuyIn: 4_000, maxBuyIn: 20_000 },
  { name: 'Midnight Full Ring', maxSeats: 9, smallBlind: 10, bigBlind: 20, minBuyIn: 400, maxBuyIn: 2_000 },
];

/** Drops empty fields; an empty design becomes null (= automatic). */
export function cleanDesign(d: TableDesign | null | undefined): TableDesign | null {
  if (!d) return null;
  const out = Object.fromEntries(Object.entries(d).filter(([, v]) => v !== undefined && v !== null && v !== '')) as TableDesign;
  return Object.keys(out).length ? out : null;
}

/** Stake rules: bb = 2 × sb, minBuyIn ≥ 20 bb, maxBuyIn ≥ minBuyIn, turn 5–120 s. Throws 400 with the first problem. */
export function validateTemplate(t: Pick<TableTemplate, 'smallBlind' | 'bigBlind' | 'minBuyIn' | 'maxBuyIn' | 'turnSeconds' | 'maxSeats'>): void {
  const fail = (message: string) => {
    throw new BadRequestException({ statusCode: 400, error: 'Bad Request', code: 'INVALID_TABLE_TEMPLATE', message });
  };
  if (![2, 6, 9].includes(t.maxSeats)) fail('maxSeats must be 2, 6 or 9');
  if (!Number.isSafeInteger(t.smallBlind) || t.smallBlind < 1) fail('smallBlind must be a positive integer');
  if (t.bigBlind !== t.smallBlind * 2) fail('bigBlind must be exactly 2 × smallBlind');
  if (t.minBuyIn < 20 * t.bigBlind) fail('minBuyIn must be at least 20 big blinds');
  if (t.maxBuyIn < t.minBuyIn) fail('maxBuyIn must be at least minBuyIn');
  if (t.turnSeconds !== null && (!Number.isInteger(t.turnSeconds) || t.turnSeconds < 5 || t.turnSeconds > 120)) fail('turnSeconds must be 5–120');
}

/**
 * Cash-table templates (admin "table management"). Changes apply to tables
 * opened afterwards; tables already running keep their stakes.
 */
@Injectable()
export class TableTemplatesService {
  private readonly templates = new Map<string, TableTemplate>();
  now: () => number = Date.now;

  constructor() {
    for (const t of SEED_TEMPLATES) this.create({ ...t, seeded: true });
  }

  list(): TableTemplate[] {
    return [...this.templates.values()].map((t) => ({ ...t }));
  }

  get(id: string): TableTemplate {
    const t = this.templates.get(id);
    if (!t) throw new NotFoundException('Table template not found');
    return { ...t };
  }

  create(input: TemplateInput): TableTemplate {
    const now = this.now();
    const t: TableTemplate = {
      templateId: randomUUID(),
      name: input.name.trim(),
      maxSeats: input.maxSeats,
      smallBlind: input.smallBlind,
      bigBlind: input.bigBlind,
      minBuyIn: input.minBuyIn,
      maxBuyIn: input.maxBuyIn,
      turnSeconds: input.turnSeconds ?? null,
      enabled: input.enabled ?? true,
      seeded: input.seeded ?? false,
      design: cleanDesign(input.design),
      createdAt: now,
      updatedAt: now,
    };
    validateTemplate(t);
    this.templates.set(t.templateId, t);
    return { ...t };
  }

  update(id: string, patch: Partial<TemplateInput>): { before: TableTemplate; after: TableTemplate } {
    const cur = this.templates.get(id);
    if (!cur) throw new NotFoundException('Table template not found');
    const next: TableTemplate = { ...cur, ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)), updatedAt: this.now() };
    if (patch.name !== undefined) next.name = patch.name.trim();
    if (patch.design !== undefined) next.design = cleanDesign(patch.design);
    validateTemplate(next);
    this.templates.set(id, next);
    return { before: { ...cur }, after: { ...next } };
  }

  /** Table config for a new CASH table of this template. */
  configOf(t: TableTemplate): Omit<TableConfig, 'id'> {
    return {
      name: t.name,
      kind: 'CASH',
      maxSeats: t.maxSeats,
      smallBlind: t.smallBlind,
      bigBlind: t.bigBlind,
      minBuyIn: t.minBuyIn,
      maxBuyIn: t.maxBuyIn,
      ...(t.turnSeconds !== null ? { turnSeconds: t.turnSeconds } : {}),
      templateId: t.templateId,
      ...(t.design ? { design: { ...t.design } } : {}),
    };
  }
}
