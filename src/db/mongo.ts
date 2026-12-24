import mongoose from 'mongoose';
import { env } from '../utils/env.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('mongo');

export async function connectMongo(): Promise<void> {
  const e = env();
  mongoose.set('strictQuery', true);
  // disable autoIndex in every NON-local env so a
  // model-loading boot can NEVER build a brand-fronted unique over un-branded
  // rows (the O2 `{brand,date}` / `{brand,intent_key,variant_letter}` uniques
  // would E11000). The brand-fronted indexes are built explicitly by
  // `migrate-add-brand.ts` (buildBrandIndexes) at migrate time instead.
  //
  // CONDITIONAL on purpose — do NOT rewrite as the unconditional
  // `mongoose.set('autoIndex', e.AGENT_ENV === 'local')`. The migration sets
  // autoIndex=false at the top of main() BEFORE calling connectMongo(); an
  // unconditional set here would, in `local`, flip it back to true and silently
  // undo the migration's stale-unique drop-protection mid-run. Leaving `local`
  // untouched keeps Mongoose's default (true) for normal local boot/tests while
  // letting the migration's explicit `false` survive in every env.
  if (e.AGENT_ENV !== 'local') mongoose.set('autoIndex', false);

  mongoose.connection.on('connected', () => log.info('MongoDB connected'));
  mongoose.connection.on('error', (err) => log.error({ err }, 'MongoDB error'));
  mongoose.connection.on('disconnected', () => log.warn('MongoDB disconnected'));

  await mongoose.connect(e.MONGODB_URI, {
    dbName: e.MONGODB_DB_NAME,
    serverSelectionTimeoutMS: 10_000,
    retryWrites: true,
  });
}

export async function disconnectMongo(): Promise<void> {
  await mongoose.disconnect();
}
