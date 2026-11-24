// The default is always the small chat budget. Only owner entry points pass a different one.
import fs from 'node:fs';
import { boundedMedia, MediaTooBigError } from './media.js';

import { CHAT_DOCUMENT, DOCUMENT_BYTES, DOCUMENT_PAGES } from '../config/documentBudget.js';
export { DOCUMENT_BYTES, DOCUMENT_PAGES };
export class DocumentLimit extends Error {}

export function checkBytes(bytes, budget = CHAT_DOCUMENT) {
  if (bytes > budget.bytes) throw new DocumentLimit('byte_limit');
}

export async function readDocumentStream(stream, limit = DOCUMENT_BYTES) {
  try {
    return await boundedMedia(stream, limit);
  } catch (err) {
    if (err instanceof MediaTooBigError) throw new DocumentLimit('byte_limit');
    throw err;
  }
}

export async function readDocumentFile(file, budget = CHAT_DOCUMENT) {
  const fd = await fs.promises.open(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK).catch((err) => {
    if (err.code === 'ENOENT') throw Error(`File not found: ${file}`);
    throw err;
  });
  try {
    const stat = await fd.stat();
    if (!stat.isFile()) throw Error('Expected a regular file, not a folder or device.');
    checkBytes(stat.size, budget);
    // PDF/ZIP require random access. Allocate one bounded input buffer; do not
    // keep a list of file chunks and then allocate a second copy to concatenate.
    const bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await fd.read(bytes, offset, Math.min(65536, bytes.length - offset), offset);
      if (!bytesRead) throw Error('Document changed during import');
      offset += bytesRead;
    }
    const end = await fd.stat();
    checkBytes(end.size, budget);
    if (end.size !== stat.size || end.mtimeMs !== stat.mtimeMs) throw Error('Document changed during import');
    return bytes;
  } finally {
    await fd.close();
  }
}

// Flowing formats have no stable physical page layout. Respect explicit page
// breaks AND count a logical page per 3,000 characters or 60 lines, whichever
// fills first. Reject rather than summarize a misleading prefix of a book.
export function checkTextPages(text, budget = CHAT_DOCUMENT) {
  checkBytes(Buffer.byteLength(text), budget);
  let pages = 0;
  for (const section of text.split('\f', budget.pages + 1)) {
    pages += Math.max(
      1,
      Math.ceil(section.length / 3000),
      Math.ceil(section.split(/\r\n|\n|\r/, budget.pages * 60 + 1).length / 60),
    );
    if (pages > budget.pages) throw new DocumentLimit('page_limit');
  }
  return text;
}

// Only inflate the two XML entries needed for text and pagination. Do not
// trust a ZIP's advertised sizes or inflate embedded images/attachments.
export async function readWordDocument(buffer, budget = CHAT_DOCUMENT) {
  const { default: JSZip } = await import('jszip');
  const { DOMParser } = await import('@xmldom/xmldom');
  const zip = await JSZip.loadAsync(buffer);
  let remaining = budget.bytes;
  const readXml = async (name) => {
    const entry = zip.file(name);
    if (!entry) return null;
    const bytes = await new Promise((resolve, reject) => {
      const parts = [];
      const stream = entry.internalStream('nodebuffer');
      stream
        .on('error', reject)
        .on('data', (chunk) => {
          remaining -= chunk.length;
          if (remaining < 0) {
            stream.pause();
            reject(new DocumentLimit('byte_limit'));
          } else parts.push(chunk);
        })
        .on('end', () => resolve(Buffer.concat(parts)))
        .resume();
    });
    const xml = bytes.toString('utf8');
    if (/<!DOCTYPE/i.test(xml)) throw Error('unsupported_word_xml');
    const invalid = () => {
      throw Error('invalid_word_xml');
    };
    return new DOMParser({
      errorHandler: { warning: invalid, error: invalid, fatalError: invalid },
    }).parseFromString(xml, 'application/xml');
  };
  const props = await readXml('docProps/app.xml');
  if (Number(props?.getElementsByTagNameNS('*', 'Pages')[0]?.textContent) > budget.pages)
    throw new DocumentLimit('page_limit');
  const doc = await readXml('word/document.xml');
  if (!doc) return null;
  const out = [];
  let breaks = 0;
  // Iterative traversal, in reading order. Word can record manual breaks or
  // the breaks from its last render; treat both conservatively.
  for (let n = doc.documentElement; n; ) {
    if (n.nodeType === 1) {
      const tag = n.localName;
      if (tag === 't') out.push(n.textContent);
      if (tag === 'p') out.push('\n');
      if (tag === 'tab') out.push('\t');
      if (tag === 'cr' || tag === 'br') out.push('\n');
      if (
        tag === 'lastRenderedPageBreak' ||
        tag === 'pageBreakBefore' ||
        (tag === 'sectPr' && n.parentNode?.localName === 'pPr') ||
        (tag === 'br' && n.getAttributeNS(n.namespaceURI, 'type') === 'page')
      ) {
        if (++breaks >= budget.pages) throw new DocumentLimit('page_limit');
        out.push('\f');
      }
    }
    if (n.firstChild) {
      n = n.firstChild;
      continue;
    }
    while (n && !n.nextSibling) n = n.parentNode;
    n = n?.nextSibling;
  }
  return checkTextPages(out.join(''), budget);
}
