// Shared by the upload front doors and document readers; importing these
// constants must not load a worker profile, database or parser.
export const DOCUMENT_BYTES = 4 * 1024 * 1024;
export const DOCUMENT_PAGES = 8;
