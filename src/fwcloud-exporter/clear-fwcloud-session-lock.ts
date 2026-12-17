import { FwCloud } from '../models/fwcloud/FwCloud';
import { ExporterResultData } from './database-exporter/exporter-result';

export function clearFwCloudSessionLock(data: ExporterResultData): void {
  for (const row of data[FwCloud._getTableName()] ?? []) {
    Object.assign(row, { locked: false, locked_at: null, locked_by: null });
  }
}
