import { createWriteStream, mkdirSync, type WriteStream } from 'node:fs';
import { dirname } from 'node:path';
import type { EventOccurrence } from '../types.js';

export type LogFormat = 'pretty' | 'jsonl';

export interface EventLogWriterOptions {
  outputPath?: string;
  format?: LogFormat;
  stdout?: boolean;
  onError?: (error: Error) => void;
}

export function formatEventLog(
  occurrence: EventOccurrence,
  format: LogFormat = 'pretty',
): string {
  if (format === 'jsonl') {
    return JSON.stringify(occurrence);
  }

  const { data } = occurrence;
  const op = data.operation.toUpperCase();
  const changed =
    data.changedFields.length > 0 ? ` changed=[${data.changedFields.join(',')}]` : '';
  const beforeStr = data.before !== null ? ` before=${JSON.stringify(data.before)}` : '';
  const afterStr = data.after !== null ? ` after=${JSON.stringify(data.after)}` : '';

  return `[${occurrence.timestamp}] [${op}] ${data.table}#${data.rowId} (${occurrence.eventId})${changed}${beforeStr}${afterStr}`;
}

export class EventLogWriter {
  private readonly format: LogFormat;
  private readonly writeToStdout: boolean;
  private readonly fileStream?: WriteStream;

  constructor(options: EventLogWriterOptions = {}) {
    this.format = options.format ?? 'pretty';
    this.writeToStdout = options.stdout !== false;

    if (options.outputPath) {
      mkdirSync(dirname(options.outputPath), { recursive: true });
      this.fileStream = createWriteStream(options.outputPath, {
        flags: 'a',
        encoding: 'utf8',
      });
      this.fileStream.on('error', (err) => {
        if (options.onError) {
          options.onError(err);
        } else {
          console.error(`[mcp-log-writer] Error al escribir log: ${err.message}`);
        }
      });
    }
  }

  write(occurrence: EventOccurrence): void {
    const line = `${formatEventLog(occurrence, this.format)}\n`;
    if (this.writeToStdout) {
      process.stdout.write(line);
    }
    if (this.fileStream) {
      this.fileStream.write(line);
    }
  }

  async close(): Promise<void> {
    if (!this.fileStream) {
      return;
    }
    await new Promise<void>((resolve, reject) => {
      this.fileStream!.once('error', reject);
      this.fileStream!.end(() => {
        this.fileStream!.off('error', reject);
        resolve();
      });
    });
  }
}
