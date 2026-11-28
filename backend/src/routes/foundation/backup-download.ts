import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { logAuditEvent } from '../../core/services/audit-service.js';
import { consumeBackupExportTicket } from '../../core/services/backup-export-ticket.js';
import {
  BackupDumpError,
  BackupDumpStartError,
  BackupLockError,
  createEncryptedBackupStream,
  type EncryptedBackupStream,
} from '../../core/services/backup-service.js';
import { logger } from '../../core/utils/logger.js';

const TICKET_PATTERN = /^[0-9a-f]{64}$/;
const DUMP_FAILED = 'pg_dump failed during export';
const EXPORT_FAILED = 'Backup export failed';
const DISCONNECTED = 'Download client disconnected';

function unavailable(reply: FastifyReply, message: string) {
  reply.code(503).send({ error: 'Service Unavailable', message, statusCode: 503 });
}

async function waitForStart({ ready, stream }: EncryptedBackupStream, disconnect: AbortSignal) {
  let onError!: (err: Error) => void;
  const interrupted = new Promise<never>((_resolve, reject) => { onError = reject; });
  const onClose = () => onError(stream.errored ?? new Error('Backup stream closed before download'));
  const onDisconnect = () => onError(disconnect.reason);
  if (disconnect.aborted) onDisconnect();
  else if (stream.destroyed || stream.errored) onClose();
  else {
    stream.once('error', onError);
    stream.once('close', onClose);
    disconnect.addEventListener('abort', onDisconnect, { once: true });
  }
  try {
    // Prefer the classified start error if both signals failed before the factory returned.
    await Promise.race([ready, interrupted]);
  } finally {
    stream.off('error', onError);
    stream.off('close', onClose);
    disconnect.removeEventListener('abort', onDisconnect);
  }
}

type Outcome = 'BACKUP_EXPORTED' | 'BACKUP_EXPORT_FAILED';
type RecordOutcome = (action: Outcome, error?: string) => Promise<void> | undefined;

export async function backupDownloadRoutes(fastify: FastifyInstance) {
  const outcomes = new WeakMap<FastifyRequest, RecordOutcome>();
  fastify.get('/backup/download/:ticket', {
    exposeHeadRoute: false,
    errorHandler(error, request, reply) {
      if (!reply.raw.headersSent) {
        const dumpFailed = error instanceof BackupDumpError;
        void outcomes.get(request)?.('BACKUP_EXPORT_FAILED', dumpFailed ? DUMP_FAILED : EXPORT_FAILED);
        reply.removeHeader('Content-Type').removeHeader('Content-Disposition');
        if (dumpFailed) {
          logger.error({ err: error }, 'Backup download failed before response headers');
          unavailable(reply, DUMP_FAILED);
          return;
        }
      }
      throw error;
    },
  }, async (request, reply) => {
    const { ticket } = request.params as { ticket: string };
    if (!TICKET_PATTERN.test(ticket)) {
      return reply.code(404).send({
        error: 'Not Found',
        message: 'Backup export ticket not found',
        statusCode: 404,
      });
    }

    reply.header('Referrer-Policy', 'no-referrer');
    reply.header('Cache-Control', 'no-store');
    const disconnect = new AbortController();
    reply.raw.once('close', () => disconnect.abort());
    if (reply.raw.destroyed) disconnect.abort();

    const exportTicket = await consumeBackupExportTicket(ticket);
    if (disconnect.signal.aborted) reply.hijack();
    if (!exportTicket) {
      if (disconnect.signal.aborted) return;
      return reply.code(404).send({
        error: 'Not Found',
        message: 'Backup export ticket not found',
        statusCode: 404,
      });
    }

    let backup: EncryptedBackupStream | undefined;
    let recorded = false;
    const record: RecordOutcome = (action, error) => {
      if (recorded) return;
      recorded = true;
      const filename = backup?.filename;
      return logAuditEvent(exportTicket.userId, action, 'backup', filename, {
        ...(filename && { filename }), ...(error && { error }),
      });
    };
    outcomes.set(request, record);
    if (disconnect.signal.aborted) {
      await record('BACKUP_EXPORT_FAILED', DISCONNECTED);
      return;
    }

    try {
      backup = await createEncryptedBackupStream(exportTicket.secret);
    } catch (err) {
      await record('BACKUP_EXPORT_FAILED', disconnect.signal.aborted ? DISCONNECTED
        : err instanceof Error ? err.message : EXPORT_FAILED);
      if (disconnect.signal.aborted) {
        logger.error({ err }, 'Backup creation failed after client disconnect');
        return reply.hijack();
      }
      if (err instanceof BackupLockError) {
        return reply.code(409).send({
          error: 'Conflict',
          message: err.message,
          statusCode: 409,
        });
      }
      if (err instanceof BackupDumpError) {
        unavailable(reply, err.message);
        return reply;
      }
      throw err;
    }

    const { filename, stream } = backup;
    try {
      await waitForStart(backup, disconnect.signal);
      if (stream.errored) throw stream.errored;
      disconnect.signal.throwIfAborted();
      if (stream.destroyed) throw new Error('Backup stream closed before download');
    } catch (err) {
      const message = disconnect.signal.aborted ? DISCONNECTED
        : err instanceof BackupDumpStartError ? err.message
        : err instanceof BackupDumpError ? DUMP_FAILED : EXPORT_FAILED;
      const audit = record('BACKUP_EXPORT_FAILED', message);
      // The factory owns member teardown, release and cleanup-error logging on close.
      stream.destroy();
      await audit;
      if (disconnect.signal.aborted) {
        if (err !== disconnect.signal.reason) logger.error({ err }, 'Backup download failed after client disconnect');
        return reply.hijack();
      }
      if (err instanceof BackupDumpStartError || err instanceof BackupDumpError) {
        logger.error({ err }, 'Backup download failed before response headers');
        unavailable(reply, message);
        return reply;
      }
      throw err;
    }

    stream.once('error', (err) => {
      if (reply.raw.headersSent) {
        logger.error({ err }, 'Backup download interrupted');
        void record('BACKUP_EXPORT_FAILED');
      }
    });
    reply.raw.once('finish', () => {
      void record(stream.readableEnded ? 'BACKUP_EXPORTED' : 'BACKUP_EXPORT_FAILED');
    });
    reply.raw.once('close', () => {
      if (!reply.raw.writableFinished) void record('BACKUP_EXPORT_FAILED');
    });
    reply.header('Content-Type', 'application/octet-stream');
    reply.header('Content-Disposition', `attachment; filename="${filename}"`);
    return reply.send(stream);
  });
}
