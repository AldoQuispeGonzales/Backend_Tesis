import { badRequest } from '../util/httpError.js';

const COMPANY_RUC = (process.env.COMPANY_RUC || '').trim();

export async function getCompanyId(client, companyRuc) {
  const ruc = (companyRuc || COMPANY_RUC || '').trim();
  if (ruc) {
    const byRuc = await client.query('SELECT id FROM company WHERE ruc = $1 LIMIT 1', [ruc]);
    if (byRuc.rows[0]?.id) return byRuc.rows[0].id;
  }

  const first = await client.query('SELECT id FROM company ORDER BY id ASC LIMIT 1');
  if (!first.rows[0]?.id) throw badRequest('No existe company en la BD. Inserta una empresa primero.', 'NO_COMPANY');
  return first.rows[0].id;
}
