// Cheap keyword-based red-flag detection. These are hints handed to the LLM
// evaluator (labelled as heuristic), not a score or a verdict.

const DEFECT_KEYWORDS = ['Displaybruch', 'Bastler', 'defekt', 'Ersatzteil', 'Riss'];

export const detectShippingOnly = (text) => /nur\s+versand/i.test(text);

export function detectPaymentRedFlags(text) {
  const lowered = text.toLowerCase();
  const flags = [];
  if (lowered.includes('nachnahme')) flags.push('Nachnahme');
  if (lowered.includes('freunde und familie') || lowered.includes('friends and family')) {
    flags.push('PayPal Freunde und Familie');
  }
  return flags;
}

export function detectDefectKeywords(text) {
  const lowered = text.toLowerCase();
  return DEFECT_KEYWORDS.filter((keyword) => lowered.includes(keyword.toLowerCase()));
}

export function hints(text) {
  return [...(detectShippingOnly(text) ? ['shipping only'] : []), ...detectPaymentRedFlags(text), ...detectDefectKeywords(text)];
}
