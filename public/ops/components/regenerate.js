/**
 * Regenerate controls — shared by the approval queue and the thread editor so
 * a draft behaves identically wherever it is being worked on.
 *
 * "Different angle" is the cheap path: when the draft came from a KB intent
 * with an unused variant letter it is a free swap, and only falls back to an AI
 * call when there is no alternate. A persona rewrite is always an AI call. The
 * result reports what was actually spent, so the toast tells the truth instead
 * of warning generically every time.
 */

import { useState } from '../vendor/hooks.mjs';
import { html, useAsync } from '../ui.js';
import { api } from '../api.js';

export function RegenerateControls({ draftId, updatedAt, disabled, onDone, onError }) {
  const personas = useAsync(() => api.personas(), []);
  const [busy, setBusy] = useState(false);
  const [showPersonas, setShowPersonas] = useState(false);

  const run = async (mode, personaKey) => {
    setBusy(true);
    setShowPersonas(false);
    try {
      const r = await api.regenerateDraft(draftId, mode, personaKey, updatedAt);
      onDone(
        r.ai_cost_inr > 0
          ? `Regenerated (₹${r.ai_cost_inr.toFixed(3)})`
          : 'Regenerated from an unused KB variant — no AI cost',
      );
    } catch (err) {
      onError(err);
    } finally {
      setBusy(false);
    }
  };

  const list = personas.data?.personas ?? [];

  return html`
    <span class="regen">
      <button
        class="btn btn-sm"
        disabled=${disabled || busy}
        title="Swaps to an unused KB variant when one exists, otherwise one AI rewrite"
        onClick=${() => run('redraft')}
      >
        ${busy ? 'Working…' : 'Different angle'}
      </button>

      <button
        class="btn btn-sm"
        disabled=${disabled || busy || list.length === 0}
        title="Rewrite in a different tone — always one AI call"
        onClick=${() => setShowPersonas(!showPersonas)}
      >
        Change tone ▾
      </button>

      ${showPersonas &&
      html`<span class="persona-menu">
        ${list.map(
          (p) => html`
            <button
              key=${p.key}
              class="btn btn-sm btn-ghost"
              title=${p.instruction}
              disabled=${busy}
              onClick=${() => run('persona', p.key)}
            >
              ${p.label}
            </button>
          `,
        )}
      </span>`}
    </span>
  `;
}
