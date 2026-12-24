import { Schema, model, type InferSchemaType, type Model } from 'mongoose';
import { defaultBrand } from '../../config/brand.js';
import { attachBrandGuard } from '../brand-scope.js';

/**
 * One Contact per PERSON at a business. Many Contacts can point at the same
 * Lead (the business). This is the unit that cross-channel identity resolves
 * to — Rakesh (emailed) and Ramesh (DMs from a different handle) are
 * two Contacts under the same `business_id`, not two Leads.
 *
 * Staging note: this model is introduced ADDITIVELY. In step 1 nothing
 * resolves inbound to a Contact yet — the orchestrator still resolves to Lead
 * exactly as before, and a migration backfills one primary Contact per Lead.
 * Resolution rewiring (orchestrator + IG webhook) and the Conversation unique
 * index flip to (contact_id, channel) land in later steps.
 *
 * Identifiers mirror `Lead.channels.*` so the same lookup shapes work. Note
 * `instagram.igsid` lives here too: it's a per-(person, our-IG-account) value,
 * so its long-term home is the Contact, not the Lead. During migration the IG
 * adapter/webhook still read it off the Lead; the move is completed in the
 * resolution step.
 */
const ContactSchema = new Schema(
  {
    /** Tenant boundary. Contacts are people *within a brand's CRM*, not a
     * global identity record: the same phone/handle may legitimately appear
     * under two brands without allowing either brand to resolve the other's
     * Lead. */
    brand: { type: String, default: () => defaultBrand() },
    /** FK to the business (Lead). No Mongoose populate dependency — we query by id. */
    business_id: { type: Schema.Types.ObjectId, ref: 'Lead', required: true },

    /** Person's name as we best know it ("Rakesh", "Mr Sharma"). */
    name: String,
    /** Free-text role at the business ("owner", "buyer", "nephew who answers the
     *  phone"). Intentionally not an enum — real roles are messy and operator-authored. */
    role: String,

    /** Per-person channel identifiers. Same shape as Lead.channels for the
     *  channels a person can be reached on. */
    channels: {
      whatsapp: { number: String },
      instagram: {
        handle: String,
        /** IG Scoped User ID — unique per (this person, our IG business account). */
        igsid: String,
      },
      email: { address: String },
    },

    /** Preferred conversation language ("hi", "en", "hinglish"). Read by the
     *  planner (later step) to bias register. */
    language_preference: String,

    /** Per-person persona/relationship memory. Supersedes the Lead-level
     *  `persona_notes` once resolution lands — that field is a
     *  per-business stopgap; this is the per-person home. */
    persona_notes: String,

    /** The migrated/primary contact for the business. Every Lead gets exactly
     *  one `is_primary: true` Contact at migration; additional people discovered
     *  via inbound are non-primary. */
    is_primary: { type: Boolean, default: false },

    first_seen_at: { type: Date, default: () => new Date() },
    /** How we first saw this person. 'migration' = backfilled from a pre-existing
     *  Lead; channels = first inbound on that channel; 'manual' = operator-added. */
    first_seen_via: {
      type: String,
      enum: ['whatsapp', 'instagram', 'email', 'migration', 'manual'],
    },
  },
  { timestamps: true },
);

// Resolution lookups (mirror Lead's identifier indexes), brand-fronted so a
// same-identifier person in another brand is never the first query result.
ContactSchema.index({ brand: 1, 'channels.whatsapp.number': 1 });
ContactSchema.index({ brand: 1, 'channels.instagram.handle': 1 });
ContactSchema.index({ brand: 1, 'channels.instagram.igsid': 1 });
ContactSchema.index({ brand: 1, 'channels.email.address': 1 });

// At most one primary per (brand,business). The application always creates a
// primary when the first Contact is attached; this unique partial constraint is
// the race-safe half of that invariant (two simultaneous first inbounds cannot
// both win). Non-primary siblings are excluded from the index.
ContactSchema.index(
  { brand: 1, business_id: 1 },
  {
    unique: true,
    partialFilterExpression: { is_primary: true },
    name: 'contact_primary_per_brand_business_unique',
  },
);
ContactSchema.index({ brand: 1, business_id: 1, is_primary: 1 });

attachBrandGuard(ContactSchema, 'Contact');

export type ContactDoc = InferSchemaType<typeof ContactSchema>;
export const Contact: Model<ContactDoc> = model<ContactDoc>('Contact', ContactSchema);
