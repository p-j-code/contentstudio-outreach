/**
 * Fills the blanks in ready-made copy, such as {{first_name}}.
 *
 * Everything that turns a template from config/kb into a draft goes through
 * renderTemplate(). A blank without a value stays in the text on purpose: only
 * a person can fill it, and unfilledBlanks() is how grounding-check.ts notices
 * and holds the draft for review.
 */

/** A lead made from a first message has no name yet: "Unknown (<address>)". */
export const PROVISIONAL_NAME_PREFIX = 'Unknown (';

export interface NamedLead {
  owner_name?: string | null;
  business_name?: string | null;
}

const TITLE = /^(mr|mrs|ms|miss|dr|prof|shri|sri|smt)\.?$/i;
const BLANK = /\{\{\s*\w+\s*\}\}|\{[a-z]\w*\}/gi;

export function renderTemplate(template: string, vars: Record<string, string>): string {
  return template.replace(/\{\{(\w+)\}\}/g, (blank: string, key: string) => vars[key] ?? blank);
}

/** The blanks still in a text, each one once. Also finds single braces, which
 *  renderTemplate() does not fill. */
export function unfilledBlanks(text: string): string[] {
  return [...new Set(text.match(BLANK) ?? [])];
}

function knownBusinessName(lead: NamedLead): string | undefined {
  const name = lead.business_name?.trim();
  return name && !name.startsWith(PROVISIONAL_NAME_PREFIX) ? name : undefined;
}

/** The owner's first name ("Mr Sharma" stays whole), else the business, else "there". */
export function leadFirstName(lead: NamedLead): string {
  const [first, second] = (lead.owner_name ?? '').trim().split(/\s+/);
  if (first) return second && TITLE.test(first) ? `${first} ${second}` : first;
  return knownBusinessName(lead) ?? 'there';
}

export function leadTemplateVars(lead: NamedLead): Record<string, string> {
  return {
    first_name: leadFirstName(lead),
    business_name: knownBusinessName(lead) ?? 'your business',
  };
}
