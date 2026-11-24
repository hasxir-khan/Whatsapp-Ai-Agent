// Untrusted chat attachments never inherit the larger, owner-only budget.
export const DOCUMENT_BYTES = 4 * 1024 * 1024;
export const DOCUMENT_PAGES = 8;
export const CHAT_DOCUMENT = Object.freeze({ bytes: DOCUMENT_BYTES, pages: DOCUMENT_PAGES });

// Used by the CLI, the worker and the control plane without loading a parser.
export function ownerDocumentBudget(settings = {}) {
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
    throw Error('business.knowledgeImport must be an object');
  }
  const { maxMiB = 16, maxPages = 64 } = settings;
  for (const [key, n, ceiling] of [
    ['maxMiB', maxMiB, 64],
    ['maxPages', maxPages, 256],
  ]) {
    if (!Number.isInteger(n) || n < 1 || n > ceiling)
      throw Error(`business.knowledgeImport.${key} must be an integer from 1 to ${ceiling}`);
  }
  return { bytes: maxMiB * 1024 * 1024, pages: maxPages };
}
