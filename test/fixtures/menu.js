// Generated business data only. Nothing from a customer's phone is needed.
import { once } from 'node:events';
import fs from 'node:fs';
import PDFDocument from 'pdfkit';
import initSqlJs from 'sql.js';

export async function menuPdf({ padded = false } = {}) {
  const pdf = new PDFDocument({
    autoFirstPage: false,
    info: { Title: 'Synthetic menu for offline import measurement' },
  });
  const parts = [];
  pdf.on('data', (part) => parts.push(part));
  const end = once(pdf, 'end');
  for (let p = 1; p <= 30; p++) {
    pdf.addPage().fontSize(14).text(`Menu section ${p} — sizes and prices`);
    for (let i = 1; i <= 18; i++)
      pdf
        .fontSize(11)
        .text(`SKU-${p}-${i}  Seasonal cake selection ${i}, serves four  PKR ${400 + p * 18 + i}`);
  }
  pdf.end();
  await end;
  const bytes = Buffer.concat(parts);
  if (!padded) return bytes;
  const footer = bytes.lastIndexOf('startxref');
  return Buffer.concat([bytes.subarray(0, footer), Buffer.alloc(4 * 1048576, 32), bytes.subarray(footer)]);
}

// Inspect the child learner's persisted rows, not just its HTTP/CLI status.
export async function storedLastPage(file) {
  const SQL = await initSqlJs(),
    db = new SQL.Database(fs.readFileSync(file));
  try {
    return db.exec("SELECT text FROM knowledge WHERE text LIKE '%SKU-30-18%' LIMIT 1")[0]?.values[0][0] || '';
  } finally {
    db.close();
  }
}
