/**
 * Apply + alert — the shared "upsert then alert on divergence" step used by
 * BOTH the webhook events worker and the reconcile job, so push and pull behave
 * identically. Reads the prior doc, upserts (last-write-wins), re-reads, and
 * fires the appropriate change alert.
 */

import {
  alertNumberChange,
  alertTemplateChange,
  alertWabaChange,
} from './alerts.js';
import {
  getPhoneNumberState,
  getTemplateState,
  getWabaState,
  templateKey,
  upsertPhoneNumber,
  upsertTemplate,
  upsertWaba,
  type PhoneNumberUpsert,
  type TemplateUpsert,
  type WabaUpsert,
} from './store.js';

type Source = 'webhook' | 'reconcile';

export async function applyTemplate(
  u: TemplateUpsert,
  stateUpdatedAt: Date,
  source: Source,
): Promise<boolean> {
  const prev = await getTemplateState(u.name, u.language);
  await upsertTemplate(u, stateUpdatedAt, source);
  const next = await getTemplateState(u.name, u.language);
  return alertTemplateChange(prev, next);
}

export async function applyPhoneNumber(
  u: PhoneNumberUpsert,
  stateUpdatedAt: Date,
  source: Source,
): Promise<boolean> {
  const prev = await getPhoneNumberState(u.phone_number_id);
  await upsertPhoneNumber(u, stateUpdatedAt, source);
  const next = await getPhoneNumberState(u.phone_number_id);
  return alertNumberChange(prev, next);
}

export async function applyWaba(u: WabaUpsert, stateUpdatedAt: Date, source: Source): Promise<boolean> {
  const prev = await getWabaState(u.waba_id);
  await upsertWaba(u, stateUpdatedAt, source);
  const next = await getWabaState(u.waba_id);
  return alertWabaChange(prev, next);
}

export { templateKey };
