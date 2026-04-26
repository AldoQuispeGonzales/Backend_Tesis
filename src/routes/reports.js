import { Router } from 'express';
import PDFDocument from 'pdfkit';
import { PassThrough } from 'node:stream';

import { asyncHandler } from '../middleware/asyncHandler.js';
import { badRequest } from '../util/httpError.js';
import { withClient } from '../db/pool.js';
import { zipFiles } from '../util/zipFiles.js';

function isIsoDate(s) {
  return /^\d{4}-\d{2}-\d{2}$/.test(String(s || '').trim());
}

function normalizeDateRange(q) {
  const from = String(q.from || '').trim();
  const to = String(q.to || '').trim();

  const today = new Date().toISOString().slice(0, 10);
  const defaultFrom = `${today.slice(0, 4)}-01-01`;
  const defaultTo = `${today.slice(0, 4)}-12-31`;

  const outFrom = from && isIsoDate(from) ? from : defaultFrom;
  const outTo = to && isIsoDate(to) ? to : defaultTo;
  if (outFrom > outTo) throw badRequest('Rango de fechas inválido (from > to)');
  return { from: outFrom, to: outTo };
}

function toCsv(rows, headers) {
  const esc = (v) => {
    const s = String(v ?? '');
    // Excel-friendly: always quote and escape quotes.
    return `"${s.replace(/"/g, '""')}"`;
  };

  const bom = '\ufeff';
  const lines = [];
  lines.push(headers.map((h) => esc(h.label)).join(','));
  for (const r of rows) {
    lines.push(headers.map((h) => esc(r[h.key])).join(','));
  }
  return bom + lines.join('\r\n') + '\r\n';
}

function jsonBytes(v) {
  return Buffer.from(JSON.stringify(v, null, 2) + '\n', 'utf8');
}

async function pdfBytes({ title, subtitle, columns, rows }) {
  const chunks = [];
  const doc = new PDFDocument({ size: 'A4', margin: 40 });
  const stream = new PassThrough();
  doc.pipe(stream);
  stream.on('data', (c) => chunks.push(c));

  const done = new Promise((resolve, reject) => {
    stream.on('end', () => resolve(Buffer.concat(chunks)));
    stream.on('error', reject);
    doc.on('error', reject);
  });

  doc.font('Helvetica-Bold').fontSize(16).text(title, { align: 'left' });
  if (subtitle) {
    doc.moveDown(0.2);
    doc.font('Helvetica').fontSize(10).fillColor('#334155').text(subtitle);
    doc.fillColor('black');
  }

  doc.moveDown(0.8);

  const pageW = doc.page.width;
  const margin = doc.page.margins.left;
  const usableW = pageW - doc.page.margins.left - doc.page.margins.right;
  const colW = Math.max(60, Math.floor(usableW / Math.max(1, columns.length)));

  const drawHeader = () => {
    doc.font('Helvetica-Bold').fontSize(9);
    let x = margin;
    const y = doc.y;
    for (const c of columns) {
      doc.text(String(c.label), x, y, { width: colW - 8, lineBreak: false });
      x += colW;
    }
    doc.moveDown(0.6);
    doc.moveTo(margin, doc.y).lineTo(margin + usableW, doc.y).stroke();
    doc.moveDown(0.6);
  };

  const ensureSpace = () => {
    if (doc.y > doc.page.height - doc.page.margins.bottom - 70) {
      doc.addPage();
      drawHeader();
    }
  };

  drawHeader();
  doc.font('Helvetica').fontSize(9);
  for (const r of rows) {
    ensureSpace();
    let x = margin;
    const y = doc.y;
    for (const c of columns) {
      const raw = r[c.key];
      const text = raw == null ? '' : String(raw);
      doc.text(text, x, y, { width: colW - 8, lineBreak: false });
      x += colW;
    }
    doc.moveDown(0.8);
  }

  doc.end();
  return done;
}

export function reportsRouter() {
  const r = Router();

  r.get(
    '/reports/sales',
    asyncHandler(async (req, res) => {
      const { from, to } = normalizeDateRange(req.query);
      const out = await withClient(async (client) => {
        const q = await client.query(
          `SELECT
             o.delivery_date::text AS date,
             COUNT(*)::int AS "orderCount",
             COALESCE(SUM(o.quantity_m3 * o.unit_price), 0)::numeric(12,2) AS "totalSales"
           FROM orders o
           WHERE o.delivery_date >= $1::date AND o.delivery_date <= $2::date
           GROUP BY o.delivery_date
           ORDER BY o.delivery_date ASC`,
          [from, to]
        );
        return q.rows;
      });
      res.json({ from, to, rows: out });
    })
  );

  r.get(
    '/reports/orders',
    asyncHandler(async (req, res) => {
      const { from, to } = normalizeDateRange(req.query);
      const clientId = req.query.clientId == null ? null : Number(req.query.clientId);
      if (req.query.clientId != null && !Number.isFinite(clientId)) throw badRequest('clientId inválido');

      const out = await withClient(async (client) => {
        const params = [from, to];
        const where = ['o.delivery_date >= $1::date', 'o.delivery_date <= $2::date'];
        if (clientId != null) {
          params.push(clientId);
          where.push(`o.client_id = $${params.length}`);
        }

        const q = await client.query(
          `SELECT
             c.name AS "clientName",
             c.document_number AS "clientDocument",
             COUNT(*)::int AS "orderCount",
             COALESCE(SUM(o.quantity_m3 * o.unit_price), 0)::numeric(12,2) AS "totalAmount"
           FROM orders o
           JOIN clients c ON c.id = o.client_id
           WHERE ${where.join(' AND ')}
           GROUP BY c.id
           ORDER BY "totalAmount" DESC, "orderCount" DESC`,
          params
        );
        return q.rows;
      });

      res.json({ from, to, clientId, rows: out });
    })
  );

  r.get(
    '/reports/drivers',
    asyncHandler(async (req, res) => {
      const { from, to } = normalizeDateRange(req.query);
      const driverId = req.query.driverId == null ? null : Number(req.query.driverId);
      if (req.query.driverId != null && !Number.isFinite(driverId)) throw badRequest('driverId inválido');

      const out = await withClient(async (client) => {
        const params = [from, to];
        const where = ['o.delivery_date >= $1::date', 'o.delivery_date <= $2::date'];
        if (driverId != null) {
          params.push(driverId);
          where.push(`d.id = $${params.length}`);
        }

        const q = await client.query(
          `SELECT
             d.name AS "driverName",
             COUNT(o.id)::int AS "totalDeliveries",
             COALESCE(SUM(CASE WHEN o.status = 'Entregado'::order_status THEN 1 ELSE 0 END), 0)::int AS "completedOrders",
             CASE
               WHEN COUNT(o.id) = 0 THEN 0
               ELSE ROUND((SUM(CASE WHEN o.status = 'Entregado'::order_status THEN 1 ELSE 0 END) * 100.0) / COUNT(o.id))::int
             END AS "onTimePercentage",
             CASE
               WHEN COUNT(o.id) = 0 THEN 0
               ELSE ROUND((SUM(CASE WHEN o.status = 'Entregado'::order_status THEN 1 ELSE 0 END) * 5.0) / COUNT(o.id), 1)
             END AS rating
           FROM drivers d
           LEFT JOIN order_assignments oa ON oa.driver_id = d.id
           LEFT JOIN orders o ON o.id = oa.order_id AND ${where.join(' AND ')}
           ${driverId != null ? 'WHERE d.id = $3' : ''}
           GROUP BY d.id
           ORDER BY "completedOrders" DESC, "totalDeliveries" DESC, d.name ASC`,
          driverId != null ? [from, to, driverId] : params
        );
        return q.rows;
      });

      res.json({ from, to, driverId, rows: out });
    })
  );

  r.get(
    '/reports/income',
    asyncHandler(async (req, res) => {
      const { from, to } = normalizeDateRange(req.query);
      const out = await withClient(async (client) => {
        const q = await client.query(
          `SELECT
             to_char(date_trunc('month', o.delivery_date), 'YYYY-MM') AS month,
             COALESCE(SUM(o.quantity_m3 * o.unit_price), 0)::numeric(12,2) AS income
           FROM orders o
           WHERE o.delivery_date >= $1::date AND o.delivery_date <= $2::date
           GROUP BY 1
           ORDER BY 1 ASC`,
          [from, to]
        );
        return q.rows;
      });
      res.json({ from, to, rows: out });
    })
  );

  r.get(
    '/reports/export',
    asyncHandler(async (req, res) => {
      const report = String(req.query.report || '').trim();
      const format = String(req.query.format || '').trim();
      if (!report) throw badRequest('report es requerido');
      if (format !== 'csv' && format !== 'pdf') throw badRequest('format inválido (csv|pdf)');

      const { from, to } = normalizeDateRange(req.query);
      const clientId = req.query.clientId == null ? null : Number(req.query.clientId);
      const driverId = req.query.driverId == null ? null : Number(req.query.driverId);

      if (req.query.clientId != null && !Number.isFinite(clientId)) throw badRequest('clientId inválido');
      if (req.query.driverId != null && !Number.isFinite(driverId)) throw badRequest('driverId inválido');

      const now = new Date();
      const stamp = now.toISOString().replace(/[:.]/g, '-').slice(0, 19);

      const titleBase = (name) => `Reporte - ${name}`;
      const subtitle = `Rango: ${from} a ${to} | Generado: ${now.toISOString().slice(0, 19).replace('T', ' ')}`;

      let rows = [];
      let columns = [];
      let fileBase = '';

      if (report === 'sales') {
        const q = await withClient(async (client) =>
          client.query(
            `SELECT
               o.delivery_date::text AS date,
               COUNT(*)::int AS "orderCount",
               COALESCE(SUM(o.quantity_m3 * o.unit_price), 0)::numeric(12,2) AS "totalSales"
             FROM orders o
             WHERE o.delivery_date >= $1::date AND o.delivery_date <= $2::date
             GROUP BY o.delivery_date
             ORDER BY o.delivery_date ASC`,
            [from, to]
          )
        );
        rows = q.rows;
        columns = [
          { key: 'date', label: 'Fecha' },
          { key: 'orderCount', label: 'Pedidos' },
          { key: 'totalSales', label: 'Total ventas (PEN)' }
        ];
        fileBase = `ventas-${from}-a-${to}`;
      } else if (report === 'orders') {
        const params = [from, to];
        const where = ['o.delivery_date >= $1::date', 'o.delivery_date <= $2::date'];
        if (clientId != null) {
          params.push(clientId);
          where.push(`o.client_id = $${params.length}`);
        }
        const q = await withClient(async (client) =>
          client.query(
            `SELECT
               c.name AS "clientName",
               c.document_number AS "clientDocument",
               COUNT(*)::int AS "orderCount",
               COALESCE(SUM(o.quantity_m3 * o.unit_price), 0)::numeric(12,2) AS "totalAmount"
             FROM orders o
             JOIN clients c ON c.id = o.client_id
             WHERE ${where.join(' AND ')}
             GROUP BY c.id
             ORDER BY "totalAmount" DESC, "orderCount" DESC`,
            params
          )
        );
        rows = q.rows;
        columns = [
          { key: 'clientName', label: 'Cliente' },
          { key: 'clientDocument', label: 'Documento' },
          { key: 'orderCount', label: 'Pedidos' },
          { key: 'totalAmount', label: 'Total (PEN)' }
        ];
        fileBase = `pedidos-por-cliente-${from}-a-${to}`;
      } else if (report === 'drivers') {
        const params = [from, to];
        const where = ['o.delivery_date >= $1::date', 'o.delivery_date <= $2::date'];
        if (driverId != null) {
          params.push(driverId);
        }

        const q = await withClient(async (client) =>
          client.query(
            `SELECT
               d.name AS "driverName",
               COUNT(o.id)::int AS "totalDeliveries",
               COALESCE(SUM(CASE WHEN o.status = 'Entregado'::order_status THEN 1 ELSE 0 END), 0)::int AS "completedOrders",
               CASE
                 WHEN COUNT(o.id) = 0 THEN 0
                 ELSE ROUND((SUM(CASE WHEN o.status = 'Entregado'::order_status THEN 1 ELSE 0 END) * 100.0) / COUNT(o.id))::int
               END AS "onTimePercentage",
               CASE
                 WHEN COUNT(o.id) = 0 THEN 0
                 ELSE ROUND((SUM(CASE WHEN o.status = 'Entregado'::order_status THEN 1 ELSE 0 END) * 5.0) / COUNT(o.id), 1)
               END AS rating
             FROM drivers d
             LEFT JOIN order_assignments oa ON oa.driver_id = d.id
             LEFT JOIN orders o ON o.id = oa.order_id AND ${where.join(' AND ')}
             ${driverId != null ? 'WHERE d.id = $3' : ''}
             GROUP BY d.id
             ORDER BY "completedOrders" DESC, "totalDeliveries" DESC, d.name ASC`,
            driverId != null ? [from, to, driverId] : [from, to]
          )
        );
        rows = q.rows;
        columns = [
          { key: 'driverName', label: 'Chofer' },
          { key: 'completedOrders', label: 'Completados' },
          { key: 'totalDeliveries', label: 'Total entregas' },
          { key: 'rating', label: 'Rating' },
          { key: 'onTimePercentage', label: '% Entregado' }
        ];
        fileBase = `rendimiento-choferes-${from}-a-${to}`;
      } else if (report === 'income') {
        const q = await withClient(async (client) =>
          client.query(
            `SELECT
               to_char(date_trunc('month', o.delivery_date), 'YYYY-MM') AS month,
               COALESCE(SUM(o.quantity_m3 * o.unit_price), 0)::numeric(12,2) AS income
             FROM orders o
             WHERE o.delivery_date >= $1::date AND o.delivery_date <= $2::date
             GROUP BY 1
             ORDER BY 1 ASC`,
            [from, to]
          )
        );
        rows = q.rows;
        columns = [
          { key: 'month', label: 'Mes' },
          { key: 'income', label: 'Ingreso (PEN)' }
        ];
        fileBase = `ingresos-${from}-a-${to}`;
      } else {
        throw badRequest('report inválido (sales|orders|drivers|income)');
      }

      if (format === 'csv') {
        const csv = toCsv(rows, columns);
        const name = `${fileBase}-${stamp}.csv`;
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
        res.send(csv);
        return;
      }

      const pdf = await pdfBytes({
        title: titleBase(
          report === 'sales'
            ? 'Ventas por fecha'
            : report === 'orders'
              ? 'Pedidos por cliente'
              : report === 'drivers'
                ? 'Rendimiento de choferes'
                : 'Ingresos'
        ),
        subtitle,
        columns,
        rows
      });

      const name = `${fileBase}-${stamp}.pdf`;
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
      res.send(pdf);
    })
  );

  r.get(
    '/reports/export-bundle',
    asyncHandler(async (req, res) => {
      const { from, to } = normalizeDateRange(req.query);
      const clientId = req.query.clientId == null ? null : Number(req.query.clientId);
      const driverId = req.query.driverId == null ? null : Number(req.query.driverId);
      if (req.query.clientId != null && !Number.isFinite(clientId)) throw badRequest('clientId inválido');
      if (req.query.driverId != null && !Number.isFinite(driverId)) throw badRequest('driverId inválido');

      const now = new Date();
      const stamp = now.toISOString().replace(/[:.]/g, '-').slice(0, 19);
      const subtitle = `Rango: ${from} a ${to} | Generado: ${now.toISOString().slice(0, 19).replace('T', ' ')}`;

      const make = async ({ report, name, columns, rows, base }) => {
        const csv = toCsv(rows, columns);
        const pdf = await pdfBytes({ title: `Reporte - ${name}`, subtitle, columns, rows });
        return [
          { name: `${report}/${base}.csv`, bytes: Buffer.from(csv, 'utf8') },
          { name: `${report}/${base}.pdf`, bytes: Buffer.isBuffer(pdf) ? pdf : Buffer.from(pdf) }
        ];
      };

      // Query all reports (using same filters as the UI).
      const salesQ = await withClient((c) =>
        c.query(
          `SELECT
             o.delivery_date::text AS date,
             COUNT(*)::int AS "orderCount",
             COALESCE(SUM(o.quantity_m3 * o.unit_price), 0)::numeric(12,2) AS "totalSales"
           FROM orders o
           WHERE o.delivery_date >= $1::date AND o.delivery_date <= $2::date
           GROUP BY o.delivery_date
           ORDER BY o.delivery_date ASC`,
          [from, to]
        )
      );

      const ordersParams = [from, to];
      const ordersWhere = ['o.delivery_date >= $1::date', 'o.delivery_date <= $2::date'];
      if (clientId != null) {
        ordersParams.push(clientId);
        ordersWhere.push(`o.client_id = $${ordersParams.length}`);
      }
      const ordersQ = await withClient((c) =>
        c.query(
          `SELECT
             c.name AS "clientName",
             c.document_number AS "clientDocument",
             COUNT(*)::int AS "orderCount",
             COALESCE(SUM(o.quantity_m3 * o.unit_price), 0)::numeric(12,2) AS "totalAmount"
           FROM orders o
           JOIN clients c ON c.id = o.client_id
           WHERE ${ordersWhere.join(' AND ')}
           GROUP BY c.id
           ORDER BY "totalAmount" DESC, "orderCount" DESC`,
          ordersParams
        )
      );

      const driversQ = await withClient((c) =>
        c.query(
          `SELECT
             d.name AS "driverName",
             COUNT(o.id)::int AS "totalDeliveries",
             COALESCE(SUM(CASE WHEN o.status = 'Entregado'::order_status THEN 1 ELSE 0 END), 0)::int AS "completedOrders",
             CASE
               WHEN COUNT(o.id) = 0 THEN 0
               ELSE ROUND((SUM(CASE WHEN o.status = 'Entregado'::order_status THEN 1 ELSE 0 END) * 100.0) / COUNT(o.id))::int
             END AS "onTimePercentage",
             CASE
               WHEN COUNT(o.id) = 0 THEN 0
               ELSE ROUND((SUM(CASE WHEN o.status = 'Entregado'::order_status THEN 1 ELSE 0 END) * 5.0) / COUNT(o.id), 1)
             END AS rating
           FROM drivers d
           LEFT JOIN order_assignments oa ON oa.driver_id = d.id
           LEFT JOIN orders o ON o.id = oa.order_id AND o.delivery_date >= $1::date AND o.delivery_date <= $2::date
           ${driverId != null ? 'WHERE d.id = $3' : ''}
           GROUP BY d.id
           ORDER BY "completedOrders" DESC, "totalDeliveries" DESC, d.name ASC`,
          driverId != null ? [from, to, driverId] : [from, to]
        )
      );

      const incomeQ = await withClient((c) =>
        c.query(
          `SELECT
             to_char(date_trunc('month', o.delivery_date), 'YYYY-MM') AS month,
             COALESCE(SUM(o.quantity_m3 * o.unit_price), 0)::numeric(12,2) AS income
           FROM orders o
           WHERE o.delivery_date >= $1::date AND o.delivery_date <= $2::date
           GROUP BY 1
           ORDER BY 1 ASC`,
          [from, to]
        )
      );

      const files = [];
      files.push({
        name: 'manifest.json',
        bytes: jsonBytes({
          generatedAt: now.toISOString(),
          filters: { from, to, clientId, driverId },
          reports: ['sales', 'orders', 'drivers', 'income']
        })
      });

      files.push(
        ...(await make({
          report: 'sales',
          name: 'Ventas por fecha',
          columns: [
            { key: 'date', label: 'Fecha' },
            { key: 'orderCount', label: 'Pedidos' },
            { key: 'totalSales', label: 'Total ventas (PEN)' }
          ],
          rows: salesQ.rows,
          base: `ventas-${from}-a-${to}`
        }))
      );

      files.push(
        ...(await make({
          report: 'orders',
          name: 'Pedidos por cliente',
          columns: [
            { key: 'clientName', label: 'Cliente' },
            { key: 'clientDocument', label: 'Documento' },
            { key: 'orderCount', label: 'Pedidos' },
            { key: 'totalAmount', label: 'Total (PEN)' }
          ],
          rows: ordersQ.rows,
          base: `pedidos-por-cliente-${from}-a-${to}`
        }))
      );

      files.push(
        ...(await make({
          report: 'drivers',
          name: 'Rendimiento de choferes',
          columns: [
            { key: 'driverName', label: 'Chofer' },
            { key: 'completedOrders', label: 'Completados' },
            { key: 'totalDeliveries', label: 'Total entregas' },
            { key: 'rating', label: 'Rating' },
            { key: 'onTimePercentage', label: '% Entregado' }
          ],
          rows: driversQ.rows,
          base: `rendimiento-choferes-${from}-a-${to}`
        }))
      );

      files.push(
        ...(await make({
          report: 'income',
          name: 'Ingresos',
          columns: [
            { key: 'month', label: 'Mes' },
            { key: 'income', label: 'Ingreso (PEN)' }
          ],
          rows: incomeQ.rows,
          base: `ingresos-${from}-a-${to}`
        }))
      );

      const zip = zipFiles(files);
      const name = `reportes-${from}-a-${to}-${stamp}.zip`;
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
      res.send(zip);
    })
  );

  return r;
}
