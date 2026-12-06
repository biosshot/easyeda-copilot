import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { join } from 'node:path';
import { DRC_ROW_COLUMNS } from '@copilot/shared/types/pcb/explain';
import { TEMP_DIR } from './dirs';

/** Rows are written as one stable JSON document; the inline 8 KiB spill would wrap them in a different shape. */
export async function writeDrcRowsFile(rows: unknown[], directory = join(TEMP_DIR, 'responses')) {
    const path = join(directory, `drc-${Date.now()}-${randomUUID().slice(0, 8)}.json`);
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(path, JSON.stringify({ columns: DRC_ROW_COLUMNS, rows }), { flag: 'wx' });
    return { path, rows: rows.length, columns: [...DRC_ROW_COLUMNS] };
}
