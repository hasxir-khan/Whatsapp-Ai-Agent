// One budget for chat downloads, the simulator and deliberate knowledge imports.
import fs from 'node:fs';
import { boundedMedia, MediaTooBigError } from './media.js';

import { DOCUMENT_BYTES, DOCUMENT_PAGES } from '../config/documentBudget.js';
export { DOCUMENT_BYTES, DOCUMENT_PAGES };
export class DocumentLimit extends Error {}

export function checkBytes(bytes) {
  if (bytes > DOCUMENT_BYTES) throw new DocumentLimit('byte_limit');
}

export async function readDocumentStream(stream, limit = DOCUMENT_BYTES) {
  try {
    return await boundedMedia(stream, limit);
  } catch (err) {
    if (err instanceof MediaTooBigError) throw new DocumentLimit('byte_limit');
    throw err;
  }
}

export async function readDocumentFile(file) {
  const stat = await fs.promises.stat(file);
  if (!stat.isFile()) throw Error('Expected a regular file, not a folder or device.');
  checkBytes(stat.size);
  // The file can grow between stat and read. Never read past the overflow sentinel.
  return readDocumentStream(fs.createReadStream(file, { end: DOCUMENT_BYTES }));
}

// Flowing formats have no stable physical page layout. Respect explicit page
// breaks AND count a logical page per 3,000 characters or 60 lines, whichever
// fills first. Reject rather than summarize a misleading prefix of a book.
export function checkTextPages(text) {
  checkBytes(Buffer.byteLength(text));
  let pages = 0;
  for (const section of text.split('\f', DOCUMENT_PAGES + 1)) {
    pages += Math.max(
      1,
      Math.ceil(section.length / 3000),
      Math.ceil(section.split(/\r\n|\n|\r/, 481).length / 60),
    );
    if (pages > DOCUMENT_PAGES) throw new DocumentLimit('page_limit');
  }
  return text;
}

// Only inflate the two XML entries needed for text and pagination. Do not
// trust a ZIP's advertised sizes or inflate embedded images/attachments.
export async function readWordDocument(buffer) {
  const { default: JSZip } = await import('jszip');
  const { DOMParser } = await import('@xmldom/xmldom');
  const zip = await JSZip.loadAsync(buffer);
  let remaining = DOCUMENT_BYTES;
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
  if (Number(props?.getElementsByTagNameNS('*', 'Pages')[0]?.textContent) > DOCUMENT_PAGES)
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
        if (++breaks >= DOCUMENT_PAGES) throw new DocumentLimit('page_limit');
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
  return checkTextPages(out.join(''));
}
