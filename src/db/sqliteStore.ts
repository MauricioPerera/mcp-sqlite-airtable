import type { DbEventRecord } from '../types.js';
import { NodeSqliteDriver } from './nodeSqliteDriver.js';
import {
  SqliteStoreCore,
  type CreateSubscriptionInput,
  type DeleteRecordsOptions,
  type PollEventsOptions,
  type ReadRecordsOptions,
  type SqliteStoreOptions,
  type UpdateRecordsOptions,
} from './sqliteStoreCore.js';

export {
  SqliteStoreCore,
  type CreateSubscriptionInput,
  type DeleteRecordsOptions,
  type PollEventsOptions,
  type ReadRecordsOptions,
  type SqliteStoreOptions,
  type UpdateRecordsOptions,
};

export class SqliteStore extends SqliteStoreCore {
  constructor(
    public readonly dbPath: string,
    onEvent?: (event: DbEventRecord) => void,
    onSchemaChanged?: () => void,
    options?: SqliteStoreOptions,
  ) {
    super(new NodeSqliteDriver(dbPath), onEvent, onSchemaChanged, options);
  }
}
