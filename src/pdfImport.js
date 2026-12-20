import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const pdfMod = require('pdf-parse');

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

function detectHeaderYear(text) {
  const full = text.match(/\(\s*\d{1,2}\s+[A-Za-z]{3}\s+(\d{4})\s*-/);
  if (full) return full[1];
  const any4 = text.match(/\b(20\d{2})\b/);
  if (any4) return any4[1];
  const shortYr = text.match(/[A-Za-z]{3}'(\d{2})\b/);
  if (shortYr) return `20${shortYr[1]}`;
  return String(new Date().getFullYear());
}

function normalizeDate(raw, defaultYear) {
  const s = String(raw || '').replace(/\s+/g, ' ').trim();
  let m = s.match(/^(\d{1,2})\s+([A-Za-z]{3})\s+(\d{4})$/);
  if (m) {
    const mon = MONTHS[m[2].toLowerCase()];
    if (mon) return `${m[3]}-${mon}-${m[1].padStart(2, '0')}`;
  }
  m = s.match(/^(\d{1,2})\s+([A-Za-z]{3})$/);
  if (m) {
    const mon = MONTHS[m[2].toLowerCase()];
    if (mon) return `${defaultYear}-${mon}-${m[1].padStart(2, '0')}`;
  }
  m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (m) return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  m = s.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/);
  if (m) return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  return null;
}

function parseNum(token) {
  const clean = String(token || '').replace(/,/g, '').replace(/₹/g, '').trim();
  if (!clean || !/^\d+(\.\d+)?$/.test(clean)) return 0;
  const n = Number(clean);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

function groupLinesByY(items) {
  const rows = [];
  const sorted = [...items]
    .filter((it) => it && typeof it.str === 'string' && it.str.trim() !== '')
    .sort((a, b) => {
      const dy = (b.transform?.[5] || 0) - (a.transform?.[5] || 0);
      if (Math.abs(dy) > 3.5) return dy;
      return (a.transform?.[4] || 0) - (b.transform?.[4] || 0);
    });

  for (const it of sorted) {
    const x = it.transform?.[4] || 0;
    const y = it.transform?.[5] || 0;
    const w = it.width || it.str.length * 4;
    const last = rows[rows.length - 1];
    if (last && Math.abs(last.y - y) <= 3.5) {
      last.items.push({ str: it.str.trim(), x, cx: x + w / 2, y });
    } else {
      rows.push({ y, items: [{ str: it.str.trim(), x, cx: x + w / 2, y }] });
    }
  }
  for (const r of rows) {
    r.items.sort((a, b) => a.x - b.x);
  }
  return rows;
}

async function parseWithCoordinates(doc, defaultYear, existingSet) {
  const entries = [];
  let colBounds = null; // { nameX, detailsX, debitX, creditX, splitDC }

  for (let p = 1; p <= doc.numPages; p++) {
    if (entries.length >= MAX_IMPORT_ROWS) break;
    const page = await doc.getPage(p);
    const content = await page.getTextContent();
    const rows = groupLinesByY(content.items || []);

    for (const r of rows) {
      if (entries.length >= MAX_IMPORT_ROWS) break;
      const lineText = r.items.map((i) => i.str).join(' ');

      // Detect table header row to calibrate column X-coordinates
      if (/date/i.test(lineText) && /debit/i.test(lineText) && /credit/i.test(lineText)) {
        const findCol = (re) => r.items.find((i) => re.test(i.str));
        const hName = findCol(/^name$/i);
        const hDet = findCol(/^(details|remark)/i);
        const hDeb = findCol(/^debit/i);
        const hCred = findCol(/^credit/i);
        if (hDeb && hCred) {
          colBounds = {
            nameX: hName ? hName.x - 10 : 80,
            detailsX: hDet ? hDet.x - 10 : (hName ? hName.x + 80 : 180),
            debitX: hDeb.x - 35,
            splitDC: (hDeb.cx + hCred.cx) / 2,
          };
        }
        continue;
      }

      if (!colBounds) continue;
      if (/^(grand\s+total|total\s+(debit|credit)|report\s+generated|start\s+using|page\s+\d+)/i.test(lineText)) {
        continue;
      }

      const dateItems = r.items.filter((i) => i.x < colBounds.nameX);
      const dateStr = dateItems.map((i) => i.str).join(' ').trim();
      const dateIso = dateStr ? normalizeDate(dateStr, defaultYear) : null;

      if (!dateIso) {
        // Check if wrapped continuation line for previous row's Details/Remark
        if (entries.length > 0 && !dateStr) {
          const contText = r.items
            .filter((i) => i.x >= colBounds.detailsX && i.x < colBounds.debitX)
            .map((i) => i.str)
            .join(' ')
            .trim();
          if (contText && !/^(help:|t&c|install)/i.test(contText)) {
            const prev = entries[entries.length - 1];
            prev.remark = `${prev.remark} ${contText}`.trim().slice(0, 240);
          }
        }
        continue;
      }

      const nameText = r.items
        .filter((i) => i.x >= colBounds.nameX && i.x < colBounds.detailsX)
        .map((i) => i.str)
        .join(' ')
        .trim();

      const detailsText = r.items
        .filter((i) => i.x >= colBounds.detailsX && i.x < colBounds.debitX)
        .map((i) => i.str)
        .join(' ')
        .trim();

      let debit = 0;
      let credit = 0;
      for (const it of r.items) {
        if (it.x >= colBounds.debitX) {
          const val = parseNum(it.str);
          if (val > 0) {
            if (it.cx < colBounds.splitDC) debit = val;
            else credit = val;
          }
        }
      }

      if (debit === 0 && credit === 0) continue;

      const type = credit > 0 ? 'jama' : 'udhar';
      const amount = credit > 0 ? credit : debit;
      const customerName = (nameText || 'Unknown').slice(0, 120);
      let remark = detailsText;
      if (remark === '-' || remark === '—') remark = '';

      entries.push({
        date: dateIso,
        customer_name: customerName,
        remark: remark.slice(0, 240),
        type,
        category: 'gold',
        fine: 0,
        weight: 0,
        amount,
        is_new_customer: !existingSet.has(customerName.toLowerCase()),
      });
    }
    page.cleanup?.();
  }

  return entries;
}

function parseFromText(text, defaultYear, existingCustomers, existingSet) {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter(Boolean);

  const sortedCustomerNames = existingCustomers
    .map((c) => c.name.trim())
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);

  const entries = [];
  for (const line of lines) {
    if (entries.length >= MAX_IMPORT_ROWS) break;
    if (
      /^(date\s+name|grand\s+total|total\s+(debit|credit)|net\s+balance|account\s+statement|no\.\s*of\s*entries|report\s+generated|start\s+using|page\s+\d+)/i.test(
        line
      )
    ) {
      continue;
    }

    const dateMatch = line.match(
      /^(\d{1,2}\s+[A-Za-z]{3}\s+\d{4}|\d{1,2}\s+[A-Za-z]{3}|\d{4}-\d{1,2}-\d{1,2}|\d{1,2}[/-]\d{1,2}[/-]\d{4})\s+(.+)$/
    );
    if (!dateMatch) continue;

    const dateIso = normalizeDate(dateMatch[1], defaultYear);
    if (!dateIso) continue;

    const rest = dateMatch[2].trim();
    const twoNums = rest.match(/^(.*?)\s+([\d,]+(?:\.\d+)?)\s+([\d,]+(?:\.\d+)?)$/);
    if (!twoNums) continue;

    const middle = twoNums[1].trim();
    const debit = parseNum(twoNums[2]);
    const credit = parseNum(twoNums[3]);
    if (debit === 0 && credit === 0) continue;

    const type = credit > 0 ? 'jama' : 'udhar';
    const amount = credit > 0 ? credit : debit;

    let customerName = '';
    let remark = '';
    const lowerMid = middle.toLowerCase();
    const matched = sortedCustomerNames.find(
      (cn) => lowerMid.startsWith(cn.toLowerCase() + ' ') || lowerMid === cn.toLowerCase()
    );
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
    if (!customerName) customerName = 'Unknown';

    entries.push({
      date: dateIso,
      customer_name: customerName.slice(0, 120),
      remark: remark.slice(0, 240),
      type,
      category: 'gold',
      fine: 0,
      weight: 0,
      amount,
      is_new_customer: !existingSet.has(customerName.toLowerCase()),
    });
  }
  return entries;
}

/**
 * Parses statement lines matching Khatabook / Kitaab PDF exports:
 *   Date | Name | Details (Remark) | Debit(-) | Credit(+)
 */
export async function parseStatementPdf(buffer, existingCustomers = []) {
  validatePdfBuffer(buffer);
  const existingSet = new Set(existingCustomers.map((c) => c.name.trim().toLowerCase()));

  let text = '';
  let entries = [];

  if (typeof pdfMod?.PDFParse === 'function') {
    const parser = new pdfMod.PDFParse({ data: buffer });
    try {
      const tRes = await parser.getText();
      text = String(tRes?.text || '');
      const defaultYear = detectHeaderYear(text);
      const doc = await parser.load();
      entries = await parseWithCoordinates(doc, defaultYear, existingSet);
      if (!entries.length) {
        entries = parseFromText(text, defaultYear, existingCustomers, existingSet);
      }
    } finally {
      await parser.destroy().catch(() => {});
    }
  } else {
    const fn = typeof pdfMod === 'function' ? pdfMod : pdfMod?.default;
    if (typeof fn !== 'function') throw new Error('PDF parser unavailable');
    const res = await fn(buffer, { max: 50 });
    text = String(res?.text || '');
    const defaultYear = detectHeaderYear(text);
    entries = parseFromText(text, defaultYear, existingCustomers, existingSet);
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
      skipped_lines: 0,
    },
  };
}
