/**
 * Bulk CSV lead import — preview, then commit.
 *
 * Creating a lead fires a paid enrichment run, so a 500-row file is the single
 * most expensive gesture in the console. The preview is not decoration: it says
 * exactly how many rows will be created, which are duplicates (checked against
 * the live collection AND against earlier rows in the same file), and which are
 * invalid — all without writing anything. Commit is only offered once a preview
 * has been seen.
 *
 * The file is read in the browser and posted as text, so nothing is uploaded
 * that the operator has not already had summarised back to them.
 */

import { useState } from '../vendor/hooks.mjs';
import { html, Badge, Empty, ConfirmButton } from '../ui.js';
import { api } from '../api.js';

const TEMPLATE = 'business_name,owner_name,email,phone,ig_handle,website,city,area,notes\n';

const OUTCOME_KIND = { create: 'good', duplicate: 'muted', invalid: 'bad' };

export function ImportView({ onToast, onImported }) {
  const [csv, setCsv] = useState('');
  const [fileName, setFileName] = useState('');
  const [preview, setPreview] = useState(null);
  const [busy, setBusy] = useState(false);
  const [showAll, setShowAll] = useState(false);

  const readFile = async (file) => {
    if (!file) return;
    setFileName(file.name);
    const text = await file.text();
    setCsv(text);
    // A new file invalidates the previous preview — committing against a stale
    // summary is precisely the mistake this screen exists to prevent.
    setPreview(null);
  };

  const runPreview = async () => {
    setBusy(true);
    try {
      const r = await api.previewImport(csv);
      setPreview(r);
      if (r.fatal_errors?.length) onToast({ kind: 'bad', text: r.fatal_errors[0] });
    } catch (err) {
      onToast({ kind: 'bad', text: err.message });
    } finally {
      setBusy(false);
    }
  };

  const commit = async () => {
    setBusy(true);
    try {
      const r = await api.commitImport(csv);
      onToast({
        kind: 'good',
        text: `Imported ${r.created} lead${r.created === 1 ? '' : 's'} (${r.duplicates} duplicate, ${r.invalid} invalid)`,
      });
      setCsv('');
      setFileName('');
      setPreview(null);
      onImported?.();
    } catch (err) {
      onToast({ kind: 'bad', text: err.message });
    } finally {
      setBusy(false);
    }
  };

  const rows = preview?.rows ?? [];
  const shown = showAll ? rows : rows.slice(0, 25);
  const blocked = preview?.fatal_errors?.length > 0;

  return html`
    <section>
      <header class="section-head">
        <div>
          <h2>Bulk import</h2>
          <div class="sub">
            Every created lead queues a paid enrichment run. Preview first — the numbers below are real, not estimates.
          </div>
        </div>
        <a
          class="btn btn-sm btn-ghost"
          download="acme-leads-template.csv"
          href=${`data:text/csv;charset=utf-8,${encodeURIComponent(TEMPLATE)}`}
        >
          Download template
        </a>
      </header>

      <div class="panel">
        <div class="form-grid">
          <label class="field">
            <span>CSV file</span>
            <input type="file" accept=".csv,text/csv" disabled=${busy} onChange=${(e) => readFile(e.currentTarget.files?.[0])} />
          </label>
        </div>
        ${fileName && html`<div class="sub">${fileName} · ${csv.length.toLocaleString()} characters</div>`}

        <textarea
          class="draft-body"
          rows="6"
          placeholder="…or paste CSV here. First row must be a header containing business_name."
          value=${csv}
          disabled=${busy}
          onInput=${(e) => {
            setCsv(e.currentTarget.value);
            setPreview(null);
          }}
        ></textarea>

        <div class="draft-actions">
          <button class="btn btn-primary" disabled=${busy || !csv.trim()} onClick=${runPreview}>
            ${busy && !preview ? 'Checking…' : 'Preview'}
          </button>
          ${preview &&
          !blocked &&
          preview.will_create > 0 &&
          html`<${ConfirmButton}
            label=${`Import ${preview.will_create} lead${preview.will_create === 1 ? '' : 's'} (spends money)`}
            confirmLabel="Click again to import"
            className="btn btn-danger"
            disabled=${busy}
            onConfirm=${commit}
          />`}
        </div>
      </div>

      ${blocked &&
      html`<div class="error-box">
        <strong>${preview.fatal_errors.join(' · ')}</strong>
      </div>`}

      ${preview &&
      !blocked &&
      html`
        <div class="panel">
          <h3 style="margin-top:0">Preview</h3>
          <div class="kv-grid">
            <div class="kv"><span class="kv-k">Rows</span><span class="kv-v">${preview.total_rows}</span></div>
            <div class="kv">
              <span class="kv-k">Will create</span><span class="kv-v">${preview.will_create}</span>
            </div>
            <div class="kv"><span class="kv-k">Duplicates</span><span class="kv-v">${preview.duplicates}</span></div>
            <div class="kv"><span class="kv-k">Invalid</span><span class="kv-v">${preview.invalid}</span></div>
          </div>

          ${preview.headers?.ignored?.length > 0 &&
          html`<div class="notice-inline">
            Ignored column${preview.headers.ignored.length === 1 ? '' : 's'}: ${preview.headers.ignored.join(', ')}
          </div>`}

          ${preview.will_create === 0 &&
          html`<div class="notice-inline">Nothing to import — every row is a duplicate or invalid.</div>`}

          ${rows.length === 0 && html`<${Empty}>No rows.<//>`}
          <div class="rows" style="margin-top:10px">
            ${shown.map(
              (r) => html`
                <div class="activity-row" key=${r.row_number}>
                  <span class="activity-when">row ${r.row_number}</span>
                  <${Badge} kind=${OUTCOME_KIND[r.outcome] ?? 'neutral'}>${r.outcome}<//>
                  <span class="activity-what">${r.business_name || '(no name)'}</span>
                  <span class="activity-body muted">
                    ${r.detail || [r.email, r.phone, r.city].filter(Boolean).join(' · ')}
                  </span>
                </div>
              `,
            )}
          </div>
          ${rows.length > shown.length &&
          html`<button class="btn btn-sm btn-ghost" onClick=${() => setShowAll(true)}>
            Show all ${rows.length} rows
          </button>`}
        </div>
      `}
    </section>
  `;
}
