import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const pdfMod = require('pdf-parse');

async function extractPdfText(buffer) {
  if (typeof pdfMod?.PDFParse === 'function') {
    const parser = new pdfMod.PDFParse({ data: buffer });
    try {
      const res = await parser.getText();
      return String(res?.text || '');
    } finally {
      await parser.destroy().catch(() => {});
    }
  }
  const fn = typeof pdfMod === 'function' ? pdfMod : pdfMod?.default;
  if (typeof fn === 'function') {
    const res = await fn(buffer, { max: 50 });
    return String(res?.text || '');
  }
  throw new Error('PDF parser unavailable');
}

const MONTHS = {
  jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06',
  jul: '07', aug: '08', sep: '09', oct: '10', nov: '11', dec: '12',
};

const MAX_PDF_BYTES = 5 * 1024 * 1024;
const MAX_IMPORT_ROWS = 1000;

export function validatePdfBuffer(buf) {
  if (!buf || !Buffer.isBuffer(buf) || buf.length < 8) {
    throw new Error('Empty or invalid file');
  }
  if (buf.length > MAX_PDF_BYTES) {
    throw new Error('PDF exceeds 5 MB limit');
  }
  const header = buf.subarray(0, 5).toString('ascii');
  if (header !== '%PDF-') {
    throw new Error('File is not a valid PDF');
  }
}

function normalizeDate(raw) {
  const s = raw.trim();
  // 09 Dec 2026
  let m = s.match(/^(\d{1,2})\s+([A-Za-z]{3})\s+(\d{4})$/);
  if (m) {
    const mon = MONTHS[m[2].toLowerCase()];
    if (mon) return `${m[3]}-${mon}-${m[1].padStart(2, '0')}`;
  }
  // 2026-12-09
  m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (m) return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  // 09/12/2026 or 09-12-2026
  m = s.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/);
  if (m) return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  return null;
}

function parseNum(token) {
  const clean = String(token || '').replace(/,/g, '').replace(/₹/g, '').trim();
  if (!clean) return 0;
  const n = Number(clean);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

/**
 * Parses statement lines matching Khatabook / Kitaab PDF exports:
 *   Date | Name | Details (Remark) | Debit(-) | Credit(+)
 */
export async function parseStatementPdf(buffer, existingCustomers = []) {
  validatePdfBuffer(buffer);
  const text = await extractPdfText(buffer);
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter(Boolean);

  const sortedCustomerNames = existingCustomers
    .map((c) => c.name.trim())
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);

  const entries = [];
  const skipped = [];

  for (const line of lines) {
    if (entries.length >= MAX_IMPORT_ROWS) break;

    if (
      /^(date\s+name|grand\s+total|total\s+(debit|credit)|net\s+balance|account\s+statement|no\.\s*of\s*entries|report\s+generated|start\s+using)/i.test(
        line
      )
    ) {
      continue;
    }

    const dateMatch = line.match(
      /^(\d{1,2}\s+[A-Za-z]{3}\s+\d{4}|\d{4}-\d{1,2}-\d{1,2}|\d{1,2}[/-]\d{1,2}[/-]\d{4})\s+(.+)$/
    );
    if (!dateMatch) continue;

    const dateIso = normalizeDate(dateMatch[1]);
    if (!dateIso) continue;

    const rest = dateMatch[2].trim();
    // Expect trailing numeric columns: ... Debit(-) Credit(+)
    const numMatch = rest.match(/^(.*?)\s+([\d,]+(?:\.\d+)?)\s+([\d,]+(?:\.\d+)?)$/);
    if (!numMatch) {
      skipped.push(line.slice(0, 120));
      continue;
    }

    const middle = numMatch[1].trim();
    const debit = parseNum(numMatch[2]);
    const credit = parseNum(numMatch[3]);
    if (debit === 0 && credit === 0) {
      skipped.push(line.slice(0, 120));
      continue;
    }

    const type = credit > 0 ? 'jama' : 'udhar';
    const amount = credit > 0 ? credit : debit;

    // Match against existing customer names first (longest prefix match), else first token
    let customerName = '';
    let remark = '';
    const lowerMid = middle.toLowerCase();
    const matched = sortedCustomerNames.find((cn) => lowerMid.startsWith(cn.toLowerCase() + ' ') || lowerMid === cn.toLowerCase());
    if (matched) {
      customerName = matched;
      remark = middle.slice(matched.length).trim();
    } else if (middle.includes(' - ')) {
      const idx = middle.indexOf(' - ');
      customerName = middle.slice(0, idx).trim();
      remark = middle.slice(idx + 3).trim();
    } else {
      const parts = middle.split(' ');
      customerName = parts[0] || 'Unknown';
      remark = parts.slice(1).join(' ').trim();
    }

    if (remark === '-' || remark === '—') remark = '';
    if (!customerName || customerName.length < 1) customerName = 'Unknown';

    entries.push({
      date: dateIso,
      customer_name: customerName.slice(0, 120),
      remark: remark.slice(0, 240),
      type,
      category: 'gold',
      fine: 0,
      weight: 0,
      amount,
      is_new_customer: !existingCustomers.some(
        (c) => c.name.trim().toLowerCase() === customerName.toLowerCase()
      ),
    });
  }

  const totalDebit = entries
    .filter((e) => e.type === 'udhar')
    .reduce((a, b) => a + b.amount, 0);
  const totalCredit = entries
    .filter((e) => e.type === 'jama')
    .reduce((a, b) => a + b.amount, 0);

  return {
    entries,
    summary: {
      total_entries: entries.length,
      total_debit: totalDebit,
      total_credit: totalCredit,
      net_amount: totalCredit - totalDebit,
      new_customers: [...new Set(entries.filter((e) => e.is_new_customer).map((e) => e.customer_name))],
      skipped_lines: skipped.length,
    },
  };
}
