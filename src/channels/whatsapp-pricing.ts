/**
 * Shared WhatsApp Cloud API conversation-category cost table (India, ~2024).
 * Single source for both the adapter's send-time estimate
 * (whatsapp-adapter.ts's inferCostInr — the category is unknown until the
 * delivery webhook lands, so it assumes 'marketing', the priciest category)
 * and the webhook's authoritative post-delivery cost (webhooks/whatsapp.ts's
 * handleStatus, keyed off Meta's real `pricing.category`). Do not fork
 * another copy — P2 collapsed two identical tables into this one.
 */
export const WA_CATEGORY_COST_INR: Record<string, number> = {
  marketing: 0.85,
  utility: 0.13,
  authentication: 0.13,
  service: 0, // service replies inside the customer-service window are free
};
