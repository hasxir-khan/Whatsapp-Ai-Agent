// src/services/knowledge.js
// The business's own documents — menus, price sheets, policies, catalogues,
// anything the owner can point at.
//
// Phase 1 (this file): read the document, pull the text out, split it into
// chunks and store them in SQLite with a stable source name. Phase 2 adds
// embeddings to the same rows and retrieves top-k chunks per message.
//
// No network except when the owner explicitly passes a URL.

import path from 'node:path';
import { config } from '../config/env.js';
import { ownerDocumentBudget } from '../config/documentBudget.js';
import { extractText, isPdf, pdfPages } from './documents.js';
import {
  replaceKnowledgeSource,
  knowledgeSources,
  knowledgeStats,
  searchKnowledge,
  deleteKnowledgeSource,
} from '../utils/db.js';

import { readDocumentFile, readDocumentStream, checkBytes, checkTextPages } from './documentLimits.js';

const CHUNK_SIZE = 900;
const CHUNK_OVERLAP = 120;

/** Split text into overlapping chunks on paragraph boundaries where possible. */
export function chunkText(text, { size = CHUNK_SIZE, overlap = CHUNK_OVERLAP } = {}) {
  const clean = String(text || '')
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
  if (!clean) return [];
  if (clean.length <= size) return [clean];

  const paragraphs = clean.split(/\n\n+/);
  const chunks = [];
  let current = '';

  const flush = () => {
    if (current.trim()) chunks.push(current.trim());
    // start the next chunk with a tail of the previous one for continuity
    current = current.length > overlap ? current.slice(-overlap) : '';
  };

  for (const para of paragraphs) {
    if ((current + '\n\n' + para).length <= size) {
      current = current ? `${current}\n\n${para}` : para;
      continue;
    }
    if (current) flush();
    if (para.length <= size) {
      current = current ? `${current}\n\n${para}` : para;
      continue;
    }
    // a single huge paragraph: hard-split it
    let rest = para;
    while (rest.length > size) {
      chunks.push(rest.slice(0, size).trim());
      rest = rest.slice(size - overlap);
    }
    current = rest;
  }
  if (current.trim()) chunks.push(current.trim());

  return chunks.filter(Boolean); // a final SKU or one-line policy still matters
}

const ENTITIES = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
  '&nbsp;': ' ',
  '&rsquo;': '’',
  '&lsquo;': '‘',
  '&mdash;': '—',
  '&ndash;': '–',
};

/** Readable text from an HTML page — good enough for price lists and menus. */
export function htmlToText(html) {
  return String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<\/(p|div|li|tr|h[1-6]|section|article)>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&[a-z#0-9]+;/gi, (m) => ENTITIES[m.toLowerCase()] ?? ' ')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function isUrl(value) {
  return /^https?:\/\//i.test(String(value || '').trim());
}

const ownerBudget = () => ownerDocumentBudget(config.owner.profile.business?.knowledgeImport);
const rules = { chunkSize: CHUNK_SIZE, overlap: CHUNK_OVERLAP };

/** Ingest raw text under a named source. */
export function ingestText(text, { source = 'text:untitled', title = null } = {}) {
  const clean = checkTextPages(String(text), ownerBudget());
  return storeSource(source, title, chunkText(clean), clean.length);
}

function storeSource(source, title, chunks, chars) {
  if (!chunks.length) throw Error('That document had no readable text.');
  return { source, title, chunks: replaceKnowledgeSource(source, chunks, { title, rules }), chars };
}

async function ingestDocument(buffer, { source, title, fileName, mimetype, budget }) {
  if (isPdf(buffer, mimetype, fileName)) {
    // Finish validating ALL pages before replacing a previous good import.
    // Keep final index chunks, not a second joined document or parser per page.
    const chunks = [];
    let chars = 0;
    for await (const text of pdfPages(buffer, budget)) {
      chars += text.length;
      for (const chunk of chunkText(text)) chunks.push(chunk);
    }
    return storeSource(source, title, chunks, chars);
  }
  const text =
    mimetype.includes('html') && buffer.subarray(0, 2).toString() !== 'PK'
      ? checkTextPages(htmlToText(buffer.toString('utf8')), budget)
      : await extractText(buffer, { mimetype, fileName }, budget);
  if (!text?.trim()) throw Error('No readable text. For scans, export a text PDF first.');
  return storeSource(source, title, chunkText(text), text.length);
}

/** A deliberate import. Customer chat and simulator paths never call this. */
export async function ingestFile(filePath, { title = null, budget = ownerBudget() } = {}) {
  const abs = path.resolve(filePath),
    name = path.basename(abs);
  const buffer = await readDocumentFile(abs, budget);
  return ingestDocument(buffer, {
    source: `file:${name}`,
    title: title || name,
    fileName: name,
    mimetype: '',
    budget,
  });
}

/** Ingest a web page (menu, services page, policy page). */
export async function ingestUrl(url, { title = null } = {}) {
  const clean = String(url || '').trim();
  if (!isUrl(clean)) throw new Error('That does not look like a URL (needs http:// or https://).');
  const res = await fetch(clean, {
    signal: AbortSignal.timeout(15000),
    headers: { 'User-Agent': 'WhatsApp-AI-Agent/9 (+business knowledge import)' },
  });
  if (!res.ok) throw new Error(`Could not fetch ${clean} (HTTP ${res.status}).`);
  const type = res.headers.get('content-type') || 'text/plain';
  const budget = ownerBudget();
  try {
    checkBytes(Number(res.headers.get('content-length')), budget);
  } catch (err) {
    await res.body?.cancel();
    throw err;
  }
  const body = await readDocumentStream(res.body, budget.bytes);
  const file = new URL(clean);
  return ingestDocument(body, {
    source: `url:${clean}`,
    title: title || file.hostname,
    fileName: file.pathname,
    mimetype: type,
    budget,
  });
}

/** One entry point: URL or file, decided by the string. */
export async function ingest(target, options = {}) {
  return isUrl(target) ? ingestUrl(target, options) : ingestFile(target, options);
}

export function listSources() {
  return knowledgeSources();
}

export function stats() {
  return knowledgeStats();
}

export function remove(source) {
  return deleteKnowledgeSource(source);
}

/** Phase-1 preview: substring search (Phase 2 swaps in vectors). */
export function preview(query, limit = 3) {
  return searchKnowledge(query, limit);
}

export default {
  ingest,
  ingestText,
  ingestFile,
  ingestUrl,
  chunkText,
  htmlToText,
  listSources,
  stats,
  remove,
  preview,
  isUrl,
};
