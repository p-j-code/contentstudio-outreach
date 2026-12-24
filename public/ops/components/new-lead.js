/**
 * Adding one lead by hand.
 *
 * Extracted from the Review queue so it can also sit on the Leads tab. Typing a
 * shop into the console is the most common manual write there is, and it lived
 * behind a tab named after a completely different job — an operator looking for
 * "where do I add a lead" had no reason to open "Review queue" to find it.
 *
 * One component, two mount points, one code path: whichever tab you reach it
 * from, it POSTs the same /leads and queues the same paid enrichment.
 */

import { useState } from '../vendor/hooks.mjs';
import { html } from '../ui.js';
import { api } from '../api.js';

export function NewLeadForm({ onDone, onError, onCancel }) {
  const [form, setForm] = useState({
    business_name: '',
    owner_name: '',
    email: '',
    phone: '',
    ig_handle: '',
    website: '',
    city: '',
    area: '',
    notes: '',
  });
  const [busy, setBusy] = useState(false);
  const set = (k) => (e) => setForm({ ...form, [k]: e.currentTarget.value });

  const submit = async () => {
    setBusy(true);
    try {
      const r = await api.createLead(form);
      onDone(
        r.outcome === 'duplicate'
          ? 'That business already exists — opening the existing lead'
          : 'Lead created (enrichment queued)',
        r.lead_id,
      );
    } catch (err) {
      onError(err);
    } finally {
      setBusy(false);
    }
  };

  return html`
    <div class="composer">
      <div class="composer-head">
        <span>New lead — creating one queues paid enrichment for it</span>
        <button class="btn btn-sm btn-ghost" onClick=${onCancel}>Cancel</button>
      </div>
      <div class="form-grid">
        ${[
          ['business_name', 'Business name *'],
          ['owner_name', 'Owner name'],
          ['email', 'Email'],
          ['phone', 'Phone'],
          ['ig_handle', 'Instagram handle'],
          ['website', 'Website'],
          ['city', 'City'],
          ['area', 'Area'],
        ].map(
          ([key, label]) => html`
            <label class="field" key=${key}>
              <span>${label}</span>
              <input value=${form[key]} disabled=${busy} onInput=${set(key)} />
            </label>
          `,
        )}
      </div>
      <label class="field">
        <span>Notes</span>
        <input value=${form.notes} disabled=${busy} onInput=${set('notes')} />
      </label>
      <div class="draft-actions">
        <button class="btn btn-primary" disabled=${busy || !form.business_name.trim()} onClick=${submit}>
          ${busy ? 'Creating…' : 'Create lead'}
        </button>
      </div>
    </div>
  `;
}
