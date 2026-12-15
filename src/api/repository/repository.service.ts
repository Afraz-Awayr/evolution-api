import { ConfigService, Database } from '@config/env.config';
import { Logger } from '@config/logger.config';
import { PrismaClient } from '@prisma/client';

export class Query<T> {
  where?: T;
  sort?: 'asc' | 'desc';
  page?: number;
  offset?: number;
}

export class PrismaRepository extends PrismaClient {
  public readonly isSqlite: boolean;

  constructor(private readonly configService: ConfigService) {
    super();
    this.isSqlite = this.configService.get<Database>('DATABASE')?.PROVIDER === 'sqlite';
  }

  private readonly logger = new Logger('PrismaRepository');

  public async onModuleInit() {
    await this.$connect();
    if (this.isSqlite) {
      await this.$queryRawUnsafe('PRAGMA journal_mode = WAL;');
      await this.$queryRawUnsafe('PRAGMA busy_timeout = 5000;');
      await this.$executeRawUnsafe('PRAGMA foreign_keys = ON;');
    }
    this.logger.info('Repository:Prisma - ON');
  }

  public async onModuleDestroy() {
    await this.$disconnect();
    this.logger.warn('Repository:Prisma - OFF');
  }

  /**
   * Returns a provider-compatible JSON path filter value (JSONPath string for SQLite, string[] for PostgreSQL/MySQL).
   */
  public jsonPath(path: string[]): any {
    return this.isSqlite ? `$.${path.join('.')}` : path;
  }

  /**
   * Parses a JSON column value returned as a string by SQLite raw queries.
   */
  public parseJsonValue<T = any>(value: T): T {
    if (typeof value !== 'string') {
      return value;
    }
    try {
      return JSON.parse(value) as T;
    } catch {
      return value;
    }
  }

  /**
   * Normalizes specified JSON fields on a raw SQL row (needed for SQLite $queryRaw).
   */
  public parseJsonFields<T extends Record<string, any>>(
    row: T | null | undefined,
    fields: string[],
  ): T | null | undefined {
    if (!row || !this.isSqlite) {
      return row;
    }
    const parsed: Record<string, any> = { ...row };
    for (const field of fields) {
      if (field in parsed) {
        parsed[field] = this.parseJsonValue(parsed[field]);
      }
    }
    return parsed as T;
  }

  /**
   * Inserts rows while ignoring duplicate unique keys across providers (SQLite lacks Prisma's skipDuplicates option).
   */
  public async createManyIgnoreDuplicates(
    modelName: 'chat' | 'contact' | 'message',
    data: Record<string, any>[],
  ): Promise<{ count: number }> {
    if (!data?.length) {
      return { count: 0 };
    }

    const delegate = this[modelName] as any;
    if (!this.isSqlite) {
      return delegate.createMany({ data, skipDuplicates: true });
    }

    const recordsToInsert =
      modelName === 'message' ? this.dedupeMessagesById(data) : await this.filterExistingByRemoteJid(modelName, data);

    let insertedCount = 0;
    for (let i = 0; i < recordsToInsert.length; i += 50) {
      const chunk = recordsToInsert.slice(i, i + 50);
      try {
        const res = await delegate.createMany({ data: chunk });
        insertedCount += res?.count ?? chunk.length;
      } catch (error: any) {
        if (error?.code !== 'P2002') {
          throw error;
        }
        insertedCount += await this.insertRowsIgnoringDuplicates(delegate, chunk);
      }
    }

    return { count: insertedCount };
  }

  private dedupeMessagesById(data: Record<string, any>[]): Record<string, any>[] {
    const seenIds = new Set<string>();
    return data.filter((item) => {
      if (!item?.id) return true;
      if (seenIds.has(item.id)) return false;
      seenIds.add(item.id);
      return true;
    });
  }

  private async filterExistingByRemoteJid(
    modelName: 'chat' | 'contact',
    data: Record<string, any>[],
  ): Promise<Record<string, any>[]> {
    const uniqueMap = new Map<string, Record<string, any>>();
    for (const item of data) {
      const key = `${item.instanceId ?? ''}\0${item.remoteJid ?? ''}`;
      if (!uniqueMap.has(key)) {
        uniqueMap.set(key, item);
      }
    }

    const deduped = Array.from(uniqueMap.values());
    const byInstance = new Map<string, string[]>();
    for (const item of deduped) {
      if (!item.instanceId || !item.remoteJid) continue;
      const list = byInstance.get(item.instanceId) ?? [];
      list.push(item.remoteJid);
      byInstance.set(item.instanceId, list);
    }

    const existingKeys = new Set<string>();
    const delegate = this[modelName] as any;
    for (const [instanceId, remoteJids] of byInstance.entries()) {
      for (let i = 0; i < remoteJids.length; i += 200) {
        const slice = remoteJids.slice(i, i + 200);
        const existing = await delegate.findMany({
          where: { instanceId, remoteJid: { in: slice } },
          select: { remoteJid: true },
        });
        for (const row of existing) {
          existingKeys.add(`${instanceId}\0${row.remoteJid}`);
        }
      }
    }

    return deduped.filter((item) => !existingKeys.has(`${item.instanceId ?? ''}\0${item.remoteJid ?? ''}`));
  }

  private async insertRowsIgnoringDuplicates(delegate: any, rows: Record<string, any>[]): Promise<number> {
    let insertedCount = 0;
    for (const row of rows) {
      try {
        await delegate.create({ data: row });
        insertedCount += 1;
      } catch (error: any) {
        if (error?.code !== 'P2002') {
          throw error;
        }
      }
    }
    return insertedCount;
  }
}
