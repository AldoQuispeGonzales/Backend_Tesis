import { SignedXml } from 'xml-crypto';

export function signUblXml({ xml, privateKeyPem, certDerBase64, signatureId }) {
  const rawXml = String(xml || '');
  if (!rawXml.trim()) throw new Error('XML vacío');

  const sig = new SignedXml({ privateKey: privateKeyPem });
  sig.signatureAlgorithm = 'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256';
  sig.addReference({
    xpath: "/*",
    isEmptyUri: true,
    transforms: [
      'http://www.w3.org/2000/09/xmldsig#enveloped-signature',
      // SUNAT validators tend to accept inclusive c14n 1.0 widely.
      'http://www.w3.org/TR/2001/REC-xml-c14n-20010315'
    ],
    digestAlgorithm: 'http://www.w3.org/2001/04/xmlenc#sha256'
  });
  sig.canonicalizationAlgorithm = 'http://www.w3.org/TR/2001/REC-xml-c14n-20010315';

  // Use ds: prefix explicitly in KeyInfo content for compatibility.
  sig.getKeyInfoContent = () =>
    `<ds:X509Data><ds:X509Certificate>${certDerBase64}</ds:X509Certificate></ds:X509Data>`;

  // Insert ds:Signature in UBL extension content.
  sig.computeSignature(rawXml, {
    prefix: 'ds',
    attrs: signatureId ? { Id: signatureId } : {},
    location: {
      // namespace-safe XPath
      reference: "//*[local-name()='ExtensionContent']",
      action: 'append'
    }
  });

  return sig.getSignedXml();
}
