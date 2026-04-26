import path from 'node:path';
import fs from 'node:fs/promises';
import { PassThrough } from 'node:stream';

import { zipSingleFile } from './zipSingleFile.js';
import PDFDocument from 'pdfkit';

function safeFolderName(input) {
  const raw = String(input || '').trim();
  if (!raw) return 'Cliente';

  // Remove diacritics and replace forbidden characters.
  const noMarks = raw.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  const cleaned = noMarks
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  return cleaned.slice(0, 80) || 'Cliente';
}

function money(n) {
  const v = Number(n);
  const x = Number.isFinite(v) ? Math.round(v * 100) / 100 : 0;
  return `S/ ${x.toFixed(2)}`;
}

function safeText(v) {
  return String(v ?? '').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
}

async function buildPdfBytes({
  company,
  type,
  code,
  issueDate,
  clientName,
  clientDocument,
  clientAddress,
  order,
  detail,
  subtotal,
  igv,
  total,
  sunat,
  creditNote
}) {
  const out = [];
  const doc = new PDFDocument({ size: 'A4', margin: 40 });
  const stream = new PassThrough();
  doc.pipe(stream);

  stream.on('data', (c) => out.push(c));

  const done = new Promise((resolve, reject) => {
    stream.on('end', () => resolve(Buffer.concat(out)));
    stream.on('error', reject);
    doc.on('error', reject);
  });

  const pageW = doc.page.width;
  const margin = doc.page.margins.left;

  const companyName = safeText(company?.name) || 'Empresa';
  const companyRuc = safeText(company?.ruc);
  const companyAddr = safeText(company?.address);
  const companyDist = safeText(company?.distrito);
  const companyProv = safeText(company?.provincia);
  const companyDep = safeText(company?.departamento);

  const docType = safeText(type) || 'Comprobante';
  const docCode = safeText(code);
  const docDate = safeText(issueDate);

  // Header: company block (left)
  let y = 40;
  doc.font('Helvetica-Bold').fontSize(14).text(companyName, margin, y, { width: 330 });
  y += 18;
  doc.font('Helvetica').fontSize(9);
  if (companyRuc) {
    doc.text(`RUC: ${companyRuc}`, margin, y, { width: 330 });
    y += 12;
  }
  if (companyAddr) {
    doc.text(companyAddr, margin, y, { width: 330 });
    y += 12;
  }
  const cityLine = [companyDist, companyProv, companyDep].filter(Boolean).join(' - ');
  if (cityLine) {
    doc.text(cityLine, margin, y, { width: 330 });
    y += 12;
  }

  // Header: document box (right)
  const boxW = 220;
  const boxX = pageW - margin - boxW;
  const boxY = 40;
  doc.rect(boxX, boxY, boxW, 80).lineWidth(1).stroke();
  doc.font('Helvetica-Bold').fontSize(11).text(docType.toUpperCase(), boxX + 8, boxY + 10, { width: boxW - 16, align: 'center' });
  doc.font('Helvetica-Bold').fontSize(12).text(docCode || '-', boxX + 8, boxY + 32, { width: boxW - 16, align: 'center' });
  doc.font('Helvetica').fontSize(9).text(`Fecha: ${docDate || '-'}`, boxX + 8, boxY + 58, { width: boxW - 16, align: 'center' });

  // Divider
  const headerBottom = Math.max(y, boxY + 80);
  doc.moveTo(margin, headerBottom + 12).lineTo(pageW - margin, headerBottom + 12).stroke();

  // Client block
  y = headerBottom + 22;
  doc.font('Helvetica-Bold').fontSize(10).text('Cliente', margin, y);
  y += 14;
  doc.font('Helvetica').fontSize(9);
  doc.text(`Nombre: ${safeText(clientName) || '-'}`, margin, y, { width: pageW - margin * 2 });
  y += 12;
  doc.text(`Documento: ${safeText(clientDocument) || '-'}`, margin, y, { width: pageW - margin * 2 });
  y += 12;
  if (safeText(clientAddress)) {
    doc.text(`Dirección: ${safeText(clientAddress)}`, margin, y, { width: pageW - margin * 2 });
    y += 12;
  }

  // Extra info for credit note (informative only)
  if (String(type || '').toLowerCase().includes('cr') || String(type || '').toLowerCase().includes('credito')) {
    const affected = safeText(creditNote?.affectedDocId);
    const reasonCode = safeText(creditNote?.reasonCode);
    const reason = safeText(creditNote?.reason);
    if (affected || reasonCode || reason) {
      y += 4;
      doc.font('Helvetica-Bold').text('Nota de crédito', margin, y);
      y += 12;
      doc.font('Helvetica');
      if (affected) {
        doc.text(`Documento afectado: ${affected}`, margin, y, { width: pageW - margin * 2 });
        y += 12;
      }
      if (reasonCode || reason) {
        doc.text(`Motivo: ${[reasonCode, reason].filter(Boolean).join(' - ')}`, margin, y, { width: pageW - margin * 2 });
        y += 12;
      }
    }
  }

  // Item table
  y += 10;
  const tableTop = y;
  const colX = {
    item: margin,
    desc: margin + 40,
    qty: pageW - margin - 220,
    unit: pageW - margin - 165,
    unitPrice: pageW - margin - 110,
    amount: pageW - margin - 10
  };
  doc.font('Helvetica-Bold').fontSize(9);
  doc.text('Item', colX.item, y, { width: 40 });
  doc.text('Descripción', colX.desc, y, { width: colX.qty - colX.desc - 10 });
  doc.text('Cant.', colX.qty, y, { width: 45, align: 'right' });
  doc.text('Und.', colX.unit, y, { width: 45, align: 'right' });
  doc.text('P.Unit', colX.unitPrice, y, { width: 70, align: 'right' });
  doc.text('Importe', colX.amount - 80, y, { width: 80, align: 'right' });

  y += 12;
  doc.moveTo(margin, y).lineTo(pageW - margin, y).stroke();
  y += 8;

  const o = order || null;
  const qty = o?.quantityM3 != null ? Number(o.quantityM3) : null;
  const unitPrice = o?.unitPrice != null ? Number(o.unitPrice) : null;
  const und = qty != null ? 'm3' : 'SERV';
  const qtyText = qty != null && Number.isFinite(qty) ? qty.toFixed(2) : '1.00';
  const unitPriceText = unitPrice != null && Number.isFinite(unitPrice) ? money(unitPrice) : money(subtotal);

  const orderLine = (() => {
    if (!o) return '';
    const parts = [
      safeText(o.serviceType),
      safeText(o.zone) ? `Zona: ${safeText(o.zone)}` : '',
      safeText(o.deliveryAddress) ? `Dirección: ${safeText(o.deliveryAddress)}` : '',
      safeText(o.deliveryDate) ? `Fecha entrega: ${safeText(o.deliveryDate)}` : ''
    ].filter(Boolean);
    return parts.length ? ` (${parts.join(' | ')})` : '';
  })();

  const desc = safeText(detail) + orderLine;
  doc.font('Helvetica').fontSize(9);
  doc.text('1', colX.item, y, { width: 40 });
  doc.text(desc || '-', colX.desc, y, { width: colX.qty - colX.desc - 10 });
  doc.text(qtyText, colX.qty, y, { width: 45, align: 'right' });
  doc.text(und, colX.unit, y, { width: 45, align: 'right' });
  doc.text(unitPriceText, colX.unitPrice, y, { width: 70, align: 'right' });
  doc.text(money(subtotal), colX.amount - 80, y, { width: 80, align: 'right' });

  // Totals
  y = Math.max(y + 44, tableTop + 110);
  doc.moveTo(margin, y).lineTo(pageW - margin, y).stroke();
  y += 12;
  const totalsX = pageW - margin - 220;
  const labelW = 120;
  const valueW = 100;
  doc.font('Helvetica').fontSize(10);
  doc.text('Subtotal:', totalsX, y, { width: labelW, align: 'right' });
  doc.text(money(subtotal), totalsX + labelW + 10, y, { width: valueW, align: 'right' });
  y += 14;
  doc.text('IGV:', totalsX, y, { width: labelW, align: 'right' });
  doc.text(money(igv), totalsX + labelW + 10, y, { width: valueW, align: 'right' });
  y += 14;
  doc.font('Helvetica-Bold');
  doc.text('Total:', totalsX, y, { width: labelW, align: 'right' });
  doc.text(money(total), totalsX + labelW + 10, y, { width: valueW, align: 'right' });

  // SUNAT status
  y += 26;
  doc.font('Helvetica-Bold').fontSize(9).text('Estado SUNAT', margin, y);
  y += 12;
  doc.font('Helvetica').fontSize(9);
  const sunatStatus = safeText(sunat?.status) || '-';
  const sunatChannel = safeText(sunat?.channel);
  const sunatMsg = safeText(sunat?.response);
  doc.text(`Estado: ${sunatStatus}`, margin, y, { width: pageW - margin * 2 });
  y += 12;
  if (sunatChannel) {
    doc.text(`Canal: ${sunatChannel}`, margin, y, { width: pageW - margin * 2 });
    y += 12;
  }
  if (sunatMsg) {
    doc.text(`Respuesta: ${sunatMsg}`, margin, y, { width: pageW - margin * 2 });
    y += 12;
  }

  // Footer
  doc.fontSize(8).fillColor('gray').text('Representación impresa del comprobante generado por el sistema.', margin, doc.page.height - 60, {
    width: pageW - margin * 2,
    align: 'center'
  });
  doc.fillColor('black');

  doc.end();
  return done;
}

function xmlPlaceholder({ code, type, clientName, clientDocument, detail, subtotal, igv, total }) {
  const safe = (v) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return `<?xml version="1.0" encoding="UTF-8"?>
<Comprobante>
  <Codigo>${safe(code)}</Codigo>
  <Tipo>${safe(type)}</Tipo>
  <Cliente>
    <Documento>${safe(clientDocument)}</Documento>
    <Nombre>${safe(clientName)}</Nombre>
  </Cliente>
  <Detalle>${safe(detail)}</Detalle>
  <Totales>
    <Subtotal>${safe(subtotal)}</Subtotal>
    <IGV>${safe(igv)}</IGV>
    <Total>${safe(total)}</Total>
  </Totales>
</Comprobante>
`;
}

function cdrPlaceholder({ code }) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<CDR>
  <Documento>${code}</Documento>
  <Estado>PENDIENTE</Estado>
  <Mensaje>Pendiente de envio a SUNAT</Mensaje>
</CDR>
`;
}

export async function createBillingArtifacts({
  baseDir,
  company,
  clientName,
  clientDocument,
  clientAddress,
  code,
  fileBaseName,
  type,
  issueDate,
  order,
  sunat,
  creditNote,
  detail,
  subtotal,
  igv,
  total
}) {
  const systemDir = baseDir || 'C:\\Sunat - Sistema';
  const clientFolder = safeFolderName(`${clientName} (${clientDocument})`);
  const docFolder = safeFolderName(code);

  const outDir = path.join(systemDir, clientFolder, docFolder);
  await fs.mkdir(outDir, { recursive: true });

  const base = String(fileBaseName || code || '').trim() || String(code || '').trim();
  const xmlName = `${base}.xml`;
  const zipName = `${base}.zip`;
  const pdfName = `${base}.pdf`;
  const cdrName = `CDR-${base}.xml`;

  const xmlPath = path.join(outDir, xmlName);
  const zipPath = path.join(outDir, zipName);
  const pdfPath = path.join(outDir, pdfName);
  const cdrPath = path.join(outDir, cdrName);

  const xml = xmlPlaceholder({ code: base, type, clientName, clientDocument, detail, subtotal, igv, total });
  const cdr = cdrPlaceholder({ code: base });
  const pdfBytes = await buildPdfBytes({
    company,
    type,
    code,
    issueDate,
    clientName,
    clientDocument,
    clientAddress,
    order,
    detail,
    subtotal,
    igv,
    total,
    sunat,
    creditNote
  });

  await fs.writeFile(xmlPath, xml, 'utf8');
  await fs.writeFile(cdrPath, cdr, 'utf8');
  await fs.writeFile(pdfPath, pdfBytes);

  const zipBytes = zipSingleFile(xmlName, Buffer.from(xml, 'utf8'));
  await fs.writeFile(zipPath, zipBytes);

  return {
    outDir,
    xmlPath,
    zipPath,
    pdfPath,
    cdrPath
  };
}
