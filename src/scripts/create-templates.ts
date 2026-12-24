/**
 * create-templates.ts
 *
 * Creates (or checks the status of) the WhatsApp message templates that
 * agent.yaml references, via the WhatsApp Business Management API.
 *
 * Why a script instead of the WhatsApp Manager UI:
 *   - Template names + variable COUNT + variable ORDER must match agent.yaml
 *     exactly, or sends fail at runtime even after Meta approves them.
 *   - Definitions live in the repo, version-controlled, re-runnable.
 *
 * Usage:
 *   npx tsx scripts/create-templates.ts            # create all templates
 *   npx tsx scripts/create-templates.ts --status   # list name + status + rejection reason
 *   npx tsx scripts/create-templates.ts --only demo_warm_intro_v1
 *
 * Requires in .env (already set during setup):
 *   WHATSAPP_BUSINESS_ACCOUNT_ID   (the WABA id, NOT the phone number id)
 *   WHATSAPP_ACCESS_TOKEN          (System User token with
 *                                   whatsapp_business_management permission)
 *
 * Requires Node 18+ (uses global fetch). Run from project root.
 *
 * `scripts/create-templates.ts` (top-level) is a thin CLI shim over this file
 * — the real implementation lives here (under src/) so it's covered by
 * `tsc --noEmit`, compiled to `dist/scripts/create-templates.js`, and
 * importable by `tests/unit/whatsapp-staging-golive.test.mjs` for unit coverage of the
 * env-check + status-reconciliation logic without hitting the network.
 */

import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

const GRAPH_VERSION = 'v21.0';

/**
 * Template definitions.
 *
 * IMPORTANT — the order of `example` values maps to {{1}}, {{2}}, ...
 * and MUST match the variable mapping in agent.yaml:
 *
 *   warm_intro : {{1}} business_name,  {{2}} decision_maker
 *   case_study : {{1}} business_name
 *   demo_ask   : {{1}} decision_maker, {{2}} business_name   <-- order flipped
 *   pain_point : {{1}} business_name,  {{2}} product_focus
 *   breakup    : {{1}} business_name
 *
 * Meta body-text rules baked in below:
 *   - body must NOT start or end with a variable
 *   - two variables must NOT sit adjacent (need text between them)
 *   - no promotional/hype language ("discount", "limited offer", "click here")
 *   - every variable needs a sample value in `example.body_text`
 */
export type Template = {
  name: string;
  language: string;
  category: 'MARKETING' | 'UTILITY' | 'AUTHENTICATION';
  header?: string;
  body: string;
  footer?: string;
  example: string[]; // sample values for {{1}}, {{2}}, ... in order
};

export const TEMPLATES: Template[] = [
  {
    name: 'demo_warm_intro_v1',
    language: 'en',
    category: 'MARKETING',
    body: 'Hello {{2}}, this is the team at Acme. We make bakery software for businesses like {{1}}, with billing, inventory, custom orders and an online store in one place. Would you like to see a short walkthrough?',
    footer: 'Acme (sample company)',
    // {{1}} business_name, {{2}} decision_maker
    example: ['Sample Bakery', 'Asha'],
  },
  {
    name: 'demo_case_study_v1',
    language: 'en',
    category: 'MARKETING',
    body: 'Hi from the team at Acme. We have written up a sample setup for a bakery like {{1}}, showing billing and inventory in one place. Would you like us to send it to you?',
    footer: 'Acme (sample company)',
    // {{1}} business_name
    example: ['Sample Bakery'],
  },
  {
    name: 'demo_demo_ask_v1',
    language: 'en',
    category: 'MARKETING',
    body: 'Hello {{1}}, this is the team at Acme. We make bakery software for billing, inventory and custom orders. Would a short demo for {{2}} be useful, at a time that suits you?',
    footer: 'Acme (sample company)',
    // {{1}} decision_maker, {{2}} business_name  (order flipped vs warm_intro)
    example: ['Asha', 'Sample Bakery'],
  },
  {
    name: 'demo_pain_point_v1',
    language: 'en',
    category: 'MARKETING',
    body: 'Hi from the team at Acme. Our bakery software keeps billing and stock in one record. How does {{1}} keep track of stock for {{2}} today? We are happy to show you a short example.',
    footer: 'Acme (sample company)',
    // {{1}} business_name, {{2}} product_focus
    example: ['Sample Bakery', 'celebration cakes'],
  },
  {
    name: 'demo_breakup_v1',
    language: 'en',
    category: 'MARKETING',
    body: 'Hi from the team at Acme. We wrote to {{1}} a little while ago about our bakery software and have not heard back, so this is our last message. If it is useful later, just reply here.',
    footer: 'Acme (sample company)',
    // {{1}} business_name
    example: ['Sample Bakery'],
  },
];

function graphBase(wabaId: string): string {
  return `https://graph.facebook.com/${GRAPH_VERSION}/${wabaId}/message_templates`;
}

export interface RequiredEnv {
  wabaId: string;
  token: string;
}

/** Reads + validates the WABA id + access token. Throws (never process.exit)
 *  so callers — including tests — can catch a clear message instead of the
 *  process dying mid-import. */
export function requireEnv(source: NodeJS.ProcessEnv = process.env): RequiredEnv {
  const wabaId = source.WHATSAPP_BUSINESS_ACCOUNT_ID;
  const token = source.WHATSAPP_ACCESS_TOKEN;
  if (!wabaId || !token) {
    throw new Error(
      'Missing env. Need WHATSAPP_BUSINESS_ACCOUNT_ID and WHATSAPP_ACCESS_TOKEN.\n' +
        "Load your .env first (e.g. `set -a; source .env; set +a` or run via your app's env loader).",
    );
  }
  return { wabaId, token };
}

function buildComponents(t: Template) {
  const components: any[] = [];

  if (t.header) {
    components.push({ type: 'HEADER', format: 'TEXT', text: t.header });
  }

  const body: any = { type: 'BODY', text: t.body };
  if (t.example.length > 0) {
    // body_text is an array of "rows"; one row, with one value per variable
    body.example = { body_text: [t.example] };
  }
  components.push(body);

  if (t.footer) {
    components.push({ type: 'FOOTER', text: t.footer });
  }

  return components;
}

async function createTemplate(t: Template, env: RequiredEnv): Promise<void> {
  const payload = {
    name: t.name,
    language: t.language,
    category: t.category,
    components: buildComponents(t),
  };

  const res = await fetch(graphBase(env.wabaId), {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${env.token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  });

  const data = (await res.json()) as any;

  if (res.ok) {
    console.log(`  ✅ ${t.name} → ${data.status ?? 'submitted'} (id ${data.id})`);
  } else {
    const err = data?.error;
    // Duplicate-name is the common, harmless "already exists" case.
    if (err?.error_subcode === 2388023 || /already exists/i.test(err?.message ?? '')) {
      console.log(`  ⏭  ${t.name} → already exists, skipping`);
    } else {
      // Surface Meta's specific reason — `message` is just the generic
      // "Invalid parameter"; the actionable detail is in these subfields.
      const detail =
        err?.error_user_msg ?? err?.error_user_title ?? err?.error_data?.details ?? JSON.stringify(err ?? data);
      console.log(`  ❌ ${t.name} → ${err?.message ?? 'error'} (subcode ${err?.error_subcode ?? '?'})`);
      console.log(`        ↳ ${detail}`);
    }
  }
}

export interface MetaTemplateRow {
  name: string;
  status: string;
  category: string;
  language: string;
  rejected_reason?: string;
}

export interface TemplateStatusRow {
  name: string;
  submitted: boolean;
  status?: string;
  language?: string;
  category?: string;
  rejectionReason?: string;
}

/**
 * Pure reconciliation — matches the 5 configured templates against whatever
 * Meta's template-list endpoint returned, by name. A configured template with
 * no matching row means it hasn't been submitted yet. Unit-tested without a
 * network call (tests/unit/whatsapp-staging-golive.test.mjs).
 */
export function reconcileTemplateStatuses(configured: Template[], metaRows: MetaTemplateRow[]): TemplateStatusRow[] {
  const byName = new Map(metaRows.map((r) => [r.name, r]));
  return configured.map((t) => {
    const r = byName.get(t.name);
    if (!r) return { name: t.name, submitted: false };
    const row: TemplateStatusRow = {
      name: r.name,
      submitted: true,
      status: r.status,
      language: r.language,
      category: r.category,
    };
    if (r.status === 'REJECTED' && r.rejected_reason && r.rejected_reason !== 'NONE') {
      row.rejectionReason = r.rejected_reason;
    }
    return row;
  });
}

export function formatStatusRow(row: TemplateStatusRow): string {
  if (!row.submitted) return `  ⬜ ${row.name} — NOT SUBMITTED YET`;
  const mark = row.status === 'APPROVED' ? '✅' : row.status === 'REJECTED' ? '❌' : '⏳';
  let line = `  ${mark} ${row.name} [${row.language}] — ${row.status} (${row.category})`;
  if (row.rejectionReason) line += ` — rejection reason: ${row.rejectionReason}`;
  return line;
}

async function fetchMetaTemplateRows(env: RequiredEnv): Promise<MetaTemplateRow[]> {
  const url = `${graphBase(env.wabaId)}?fields=name,status,category,language,rejected_reason&limit=100`;
  const res = await fetch(url, { headers: { Authorization: `Bearer ${env.token}` } });
  const data = (await res.json()) as any;
  if (!res.ok) {
    throw new Error(data?.error?.message ?? JSON.stringify(data));
  }
  return (data.data ?? []) as MetaTemplateRow[];
}

/** GET-only — never creates or resubmits anything. */
export async function listStatus(env: RequiredEnv): Promise<void> {
  const rows = await fetchMetaTemplateRows(env);
  const reconciled = reconcileTemplateStatuses(TEMPLATES, rows);
  console.log(`Status of the ${TEMPLATES.length} template(s) configured in this script:`);
  for (const row of reconciled) {
    console.log(formatStatusRow(row));
  }
}

export async function main(): Promise<void> {
  const env = requireEnv();
  const args = process.argv.slice(2);

  if (args.includes('--status')) {
    await listStatus(env);
    return;
  }

  let toCreate = TEMPLATES;
  const onlyIdx = args.indexOf('--only');
  if (onlyIdx !== -1 && args[onlyIdx + 1]) {
    const name = args[onlyIdx + 1];
    toCreate = TEMPLATES.filter((t) => t.name === name);
    if (toCreate.length === 0) {
      throw new Error(`No template named "${name}" defined in this script.`);
    }
  }

  console.log(`Submitting ${toCreate.length} template(s) to WABA ${env.wabaId}…`);
  for (const t of toCreate) {
    await createTemplate(t, env);
  }
  console.log(
    '\nDone. Approval takes ~1–24h (sometimes up to 2 days).\n' +
      'Check progress any time with:  npx tsx scripts/create-templates.ts --status',
  );
}

// Run only when invoked directly (never when imported by the test harness or
// by the top-level `scripts/create-templates.ts` CLI shim, which calls
// main() itself). Mirrors src/scripts/eval.ts's guard.
const invokedPath = process.argv[1];
if (invokedPath && fileURLToPath(import.meta.url) === resolve(invokedPath)) {
  main().catch((err) => {
    console.error((err as Error).message);
    process.exit(1);
  });
}
