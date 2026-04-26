import fs from 'node:fs/promises';
import forge from 'node-forge';

function toDerB64FromPem(pem) {
  const lines = String(pem || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .filter((l) => !l.startsWith('-----'));
  return lines.join('');
}

export async function loadPfxAsPem(pfxPath, password) {
  const p = String(pfxPath || '').trim();
  const pw = String(password || '');
  if (!p) throw new Error('PFX path vacío');

  const bytes = await fs.readFile(p);
  const der = forge.util.createBuffer(bytes.toString('binary'));
  const asn1 = forge.asn1.fromDer(der);
  const p12 = forge.pkcs12.pkcs12FromAsn1(asn1, false, pw);

  const keyBags = p12.getBags({ bagType: forge.pki.oids.pkcs8ShroudedKeyBag })[forge.pki.oids.pkcs8ShroudedKeyBag] || [];
  const certBags = p12.getBags({ bagType: forge.pki.oids.certBag })[forge.pki.oids.certBag] || [];

  const key = keyBags[0]?.key;
  const cert = certBags[0]?.cert;
  if (!key || !cert) throw new Error('No se encontró llave privada o certificado en el PFX');

  const privateKeyPem = forge.pki.privateKeyToPem(key);
  const certPem = forge.pki.certificateToPem(cert);

  return {
    privateKeyPem,
    certPem,
    certDerBase64: toDerB64FromPem(certPem)
  };
}
