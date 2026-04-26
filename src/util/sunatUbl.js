function esc(v) {
  return String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function money(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return '0.00';
  return (Math.round(v * 100) / 100).toFixed(2);
}

function docSchemeIdFromDoc(doc) {
  const d = String(doc || '').trim();
  if (/^\d{11}$/.test(d)) return '6';
  if (/^\d{8}$/.test(d)) return '1';
  return '0';
}

export function buildUblInvoiceXml({
  ruc,
  supplierName,
  supplierUbigeo,
  supplierAddress,
  supplierDistrict,
  supplierProvince,
  supplierDepartment,
  customerDoc,
  customerName,
  issueDate,
  id,
  invoiceTypeCode, // '01' factura, '03' boleta
  signatureId,
  currency = 'PEN',
  lineDescription,
  subtotal,
  igv,
  total,
  igvPercent = 18
}) {
  const supplierDoc = String(ruc || '').trim();
  const supplierReg = String(supplierName || '').trim() || 'EMPRESA';
  const customerDocN = String(customerDoc || '').trim();
  const customerReg = String(customerName || '').trim() || 'CLIENTE';
  const schemeId = docSchemeIdFromDoc(customerDocN);
  const date = String(issueDate || '').slice(0, 10);
  const docId = String(id || '').trim();
  const sigId = String(signatureId || '').trim() || `SIG-${docId}`;

  // SUNAT expects UBL 2.1 and Customization 2.0.
  return `<?xml version="1.0" encoding="UTF-8"?>
<Invoice
  xmlns="urn:oasis:names:specification:ubl:schema:xsd:Invoice-2"
  xmlns:cac="urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2"
  xmlns:cbc="urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2"
  xmlns:ext="urn:oasis:names:specification:ubl:schema:xsd:CommonExtensionComponents-2">
  <ext:UBLExtensions>
    <ext:UBLExtension>
      <ext:ExtensionContent></ext:ExtensionContent>
    </ext:UBLExtension>
  </ext:UBLExtensions>

  <cbc:UBLVersionID>2.1</cbc:UBLVersionID>
  <cbc:CustomizationID>2.0</cbc:CustomizationID>
  <cbc:ID>${esc(docId)}</cbc:ID>
  <cbc:IssueDate>${esc(date)}</cbc:IssueDate>
  <cbc:InvoiceTypeCode listID="0101" listAgencyName="PE:SUNAT">${esc(invoiceTypeCode)}</cbc:InvoiceTypeCode>
  <cbc:DocumentCurrencyCode listID="ISO 4217 Alpha" listAgencyName="United Nations Economic Commission for Europe">${esc(currency)}</cbc:DocumentCurrencyCode>
  <cbc:LineCountNumeric>1</cbc:LineCountNumeric>

  <cac:Signature>
    <cbc:ID>${esc(sigId)}</cbc:ID>
    <cac:SignatoryParty>
      <cac:PartyIdentification>
        <cbc:ID>${esc(supplierDoc)}</cbc:ID>
      </cac:PartyIdentification>
      <cac:PartyName>
        <cbc:Name><![CDATA[${supplierReg}]]></cbc:Name>
      </cac:PartyName>
    </cac:SignatoryParty>
    <cac:DigitalSignatureAttachment>
      <cac:ExternalReference>
        <cbc:URI>#${esc(sigId)}</cbc:URI>
      </cac:ExternalReference>
    </cac:DigitalSignatureAttachment>
  </cac:Signature>

  <cac:AccountingSupplierParty>
    <cac:Party>
      <cac:PartyIdentification>
        <cbc:ID schemeID="6" schemeAgencyName="PE:SUNAT">${esc(supplierDoc)}</cbc:ID>
      </cac:PartyIdentification>
      <cac:PartyLegalEntity>
        <cbc:RegistrationName><![CDATA[${supplierReg}]]></cbc:RegistrationName>
        <cac:RegistrationAddress>
          <cbc:ID schemeAgencyName="PE:INEI">${esc(supplierUbigeo || '')}</cbc:ID>
          <cbc:AddressTypeCode>0000</cbc:AddressTypeCode>
          <cbc:CityName><![CDATA[${String(supplierProvince || '').trim()}]]></cbc:CityName>
          <cbc:CountrySubentity><![CDATA[${String(supplierDepartment || '').trim()}]]></cbc:CountrySubentity>
          <cbc:District><![CDATA[${String(supplierDistrict || '').trim()}]]></cbc:District>
          <cac:AddressLine>
            <cbc:Line><![CDATA[${String(supplierAddress || '').trim()}]]></cbc:Line>
          </cac:AddressLine>
          <cac:Country>
            <cbc:IdentificationCode>PE</cbc:IdentificationCode>
          </cac:Country>
        </cac:RegistrationAddress>
      </cac:PartyLegalEntity>
    </cac:Party>
  </cac:AccountingSupplierParty>

  <cac:AccountingCustomerParty>
    <cac:Party>
      <cac:PartyIdentification>
        <cbc:ID schemeID="${esc(schemeId)}" schemeAgencyName="PE:SUNAT">${esc(customerDocN)}</cbc:ID>
      </cac:PartyIdentification>
      <cac:PartyLegalEntity>
        <cbc:RegistrationName><![CDATA[${customerReg}]]></cbc:RegistrationName>
      </cac:PartyLegalEntity>
    </cac:Party>
  </cac:AccountingCustomerParty>

  <cac:PaymentTerms>
    <cbc:ID>FormaPago</cbc:ID>
    <cbc:PaymentMeansID>Contado</cbc:PaymentMeansID>
  </cac:PaymentTerms>

  <cac:TaxTotal>
    <cbc:TaxAmount currencyID="${esc(currency)}">${money(igv)}</cbc:TaxAmount>
    <cac:TaxSubtotal>
      <cbc:TaxableAmount currencyID="${esc(currency)}">${money(subtotal)}</cbc:TaxableAmount>
      <cbc:TaxAmount currencyID="${esc(currency)}">${money(igv)}</cbc:TaxAmount>
      <cac:TaxCategory>
        <cbc:ID schemeAgencyName="PE:SUNAT">S</cbc:ID>
        <cbc:Percent>${esc(String(igvPercent))}</cbc:Percent>
        <cbc:TaxExemptionReasonCode listAgencyName="PE:SUNAT">10</cbc:TaxExemptionReasonCode>
        <cac:TaxScheme>
          <cbc:ID schemeAgencyName="PE:SUNAT">1000</cbc:ID>
          <cbc:Name>IGV</cbc:Name>
          <cbc:TaxTypeCode>VAT</cbc:TaxTypeCode>
        </cac:TaxScheme>
      </cac:TaxCategory>
    </cac:TaxSubtotal>
  </cac:TaxTotal>

  <cac:LegalMonetaryTotal>
    <cbc:LineExtensionAmount currencyID="${esc(currency)}">${money(subtotal)}</cbc:LineExtensionAmount>
    <cbc:TaxInclusiveAmount currencyID="${esc(currency)}">${money(total)}</cbc:TaxInclusiveAmount>
    <cbc:PayableAmount currencyID="${esc(currency)}">${money(total)}</cbc:PayableAmount>
  </cac:LegalMonetaryTotal>

  <cac:InvoiceLine>
    <cbc:ID>1</cbc:ID>
    <cbc:InvoicedQuantity unitCode="NIU">1</cbc:InvoicedQuantity>
    <cbc:LineExtensionAmount currencyID="${esc(currency)}">${money(subtotal)}</cbc:LineExtensionAmount>
    <cac:PricingReference>
      <cac:AlternativeConditionPrice>
        <cbc:PriceAmount currencyID="${esc(currency)}">${money(total)}</cbc:PriceAmount>
        <cbc:PriceTypeCode listAgencyName="PE:SUNAT">01</cbc:PriceTypeCode>
      </cac:AlternativeConditionPrice>
    </cac:PricingReference>
    <cac:TaxTotal>
      <cbc:TaxAmount currencyID="${esc(currency)}">${money(igv)}</cbc:TaxAmount>
      <cac:TaxSubtotal>
        <cbc:TaxableAmount currencyID="${esc(currency)}">${money(subtotal)}</cbc:TaxableAmount>
        <cbc:TaxAmount currencyID="${esc(currency)}">${money(igv)}</cbc:TaxAmount>
        <cac:TaxCategory>
          <cbc:Percent>${esc(String(igvPercent))}</cbc:Percent>
          <cbc:TaxExemptionReasonCode listAgencyName="PE:SUNAT">10</cbc:TaxExemptionReasonCode>
          <cac:TaxScheme>
            <cbc:ID schemeAgencyName="PE:SUNAT">1000</cbc:ID>
            <cbc:Name>IGV</cbc:Name>
            <cbc:TaxTypeCode>VAT</cbc:TaxTypeCode>
          </cac:TaxScheme>
        </cac:TaxCategory>
      </cac:TaxSubtotal>
    </cac:TaxTotal>
    <cac:Item>
      <cbc:Description><![CDATA[${String(lineDescription || '').trim()}]]></cbc:Description>
    </cac:Item>
    <cac:Price>
      <cbc:PriceAmount currencyID="${esc(currency)}">${money(subtotal)}</cbc:PriceAmount>
    </cac:Price>
  </cac:InvoiceLine>
</Invoice>`;
}

export function buildUblCreditNoteXml({
  ruc,
  supplierName,
  supplierUbigeo,
  supplierAddress,
  supplierDistrict,
  supplierProvince,
  supplierDepartment,
  customerDoc,
  customerName,
  issueDate,
  id,
  currency = 'PEN',
  signatureId,
  affectedDocTypeCode, // '01' o '03'
  affectedDocId, // 'F001-0001'
  discrepancyCode, // '01', '02', ...
  discrepancyDescription,
  lineDescription,
  subtotal,
  igv,
  total,
  igvPercent = 18
}) {
  const supplierDoc = String(ruc || '').trim();
  const supplierReg = String(supplierName || '').trim() || 'EMPRESA';
  const customerDocN = String(customerDoc || '').trim();
  const customerReg = String(customerName || '').trim() || 'CLIENTE';
  const schemeId = docSchemeIdFromDoc(customerDocN);
  const date = String(issueDate || '').slice(0, 10);
  const docId = String(id || '').trim();
  const sigId = String(signatureId || '').trim() || `SIG-${docId}`;

  const refType = String(affectedDocTypeCode || '').trim();
  const refId = String(affectedDocId || '').trim();
  const discCode = String(discrepancyCode || '').trim();
  const discDesc = String(discrepancyDescription || '').trim();

  return `<?xml version="1.0" encoding="UTF-8"?>
<CreditNote
  xmlns="urn:oasis:names:specification:ubl:schema:xsd:CreditNote-2"
  xmlns:cac="urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2"
  xmlns:cbc="urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2"
  xmlns:ext="urn:oasis:names:specification:ubl:schema:xsd:CommonExtensionComponents-2">
  <ext:UBLExtensions>
    <ext:UBLExtension>
      <ext:ExtensionContent></ext:ExtensionContent>
    </ext:UBLExtension>
  </ext:UBLExtensions>

  <cbc:UBLVersionID>2.1</cbc:UBLVersionID>
  <cbc:CustomizationID>2.0</cbc:CustomizationID>
  <cbc:ID>${esc(docId)}</cbc:ID>
  <cbc:IssueDate>${esc(date)}</cbc:IssueDate>
  <cbc:CreditNoteTypeCode listAgencyName="PE:SUNAT">07</cbc:CreditNoteTypeCode>
  <cbc:DocumentCurrencyCode>${esc(currency)}</cbc:DocumentCurrencyCode>

  <cac:DiscrepancyResponse>
    <cbc:ReferenceID>${esc(refId)}</cbc:ReferenceID>
    <cbc:ResponseCode listAgencyName="PE:SUNAT">${esc(discCode)}</cbc:ResponseCode>
    <cbc:Description><![CDATA[${discDesc}]]></cbc:Description>
  </cac:DiscrepancyResponse>

  <cac:BillingReference>
    <cac:InvoiceDocumentReference>
      <cbc:ID>${esc(refId)}</cbc:ID>
      <cbc:DocumentTypeCode listAgencyName="PE:SUNAT">${esc(refType)}</cbc:DocumentTypeCode>
    </cac:InvoiceDocumentReference>
  </cac:BillingReference>

  <cac:Signature>
    <cbc:ID>${esc(sigId)}</cbc:ID>
    <cac:SignatoryParty>
      <cac:PartyIdentification>
        <cbc:ID>${esc(supplierDoc)}</cbc:ID>
      </cac:PartyIdentification>
      <cac:PartyName>
        <cbc:Name><![CDATA[${supplierReg}]]></cbc:Name>
      </cac:PartyName>
    </cac:SignatoryParty>
    <cac:DigitalSignatureAttachment>
      <cac:ExternalReference>
        <cbc:URI>#${esc(sigId)}</cbc:URI>
      </cac:ExternalReference>
    </cac:DigitalSignatureAttachment>
  </cac:Signature>

  <cac:AccountingSupplierParty>
    <cac:Party>
      <cac:PartyIdentification>
        <cbc:ID schemeID="6" schemeAgencyName="PE:SUNAT">${esc(supplierDoc)}</cbc:ID>
      </cac:PartyIdentification>
      <cac:PartyLegalEntity>
        <cbc:RegistrationName><![CDATA[${supplierReg}]]></cbc:RegistrationName>
        <cac:RegistrationAddress>
          <cbc:ID schemeAgencyName="PE:INEI">${esc(supplierUbigeo || '')}</cbc:ID>
          <cbc:AddressTypeCode>0000</cbc:AddressTypeCode>
          <cbc:CityName><![CDATA[${String(supplierProvince || '').trim()}]]></cbc:CityName>
          <cbc:CountrySubentity><![CDATA[${String(supplierDepartment || '').trim()}]]></cbc:CountrySubentity>
          <cbc:District><![CDATA[${String(supplierDistrict || '').trim()}]]></cbc:District>
          <cac:AddressLine>
            <cbc:Line><![CDATA[${String(supplierAddress || '').trim()}]]></cbc:Line>
          </cac:AddressLine>
          <cac:Country>
            <cbc:IdentificationCode>PE</cbc:IdentificationCode>
          </cac:Country>
        </cac:RegistrationAddress>
      </cac:PartyLegalEntity>
    </cac:Party>
  </cac:AccountingSupplierParty>

  <cac:AccountingCustomerParty>
    <cac:Party>
      <cac:PartyIdentification>
        <cbc:ID schemeID="${esc(schemeId)}" schemeAgencyName="PE:SUNAT">${esc(customerDocN)}</cbc:ID>
      </cac:PartyIdentification>
      <cac:PartyLegalEntity>
        <cbc:RegistrationName><![CDATA[${customerReg}]]></cbc:RegistrationName>
      </cac:PartyLegalEntity>
    </cac:Party>
  </cac:AccountingCustomerParty>

  <cac:TaxTotal>
    <cbc:TaxAmount currencyID="${esc(currency)}">${money(igv)}</cbc:TaxAmount>
    <cac:TaxSubtotal>
      <cbc:TaxableAmount currencyID="${esc(currency)}">${money(subtotal)}</cbc:TaxableAmount>
      <cbc:TaxAmount currencyID="${esc(currency)}">${money(igv)}</cbc:TaxAmount>
      <cac:TaxCategory>
        <cbc:ID schemeAgencyName="PE:SUNAT">S</cbc:ID>
        <cbc:Percent>${esc(String(igvPercent))}</cbc:Percent>
        <cbc:TaxExemptionReasonCode listAgencyName="PE:SUNAT">10</cbc:TaxExemptionReasonCode>
        <cac:TaxScheme>
          <cbc:ID schemeAgencyName="PE:SUNAT">1000</cbc:ID>
          <cbc:Name>IGV</cbc:Name>
          <cbc:TaxTypeCode>VAT</cbc:TaxTypeCode>
        </cac:TaxScheme>
      </cac:TaxCategory>
    </cac:TaxSubtotal>
  </cac:TaxTotal>

  <cac:LegalMonetaryTotal>
    <cbc:LineExtensionAmount currencyID="${esc(currency)}">${money(subtotal)}</cbc:LineExtensionAmount>
    <cbc:TaxInclusiveAmount currencyID="${esc(currency)}">${money(total)}</cbc:TaxInclusiveAmount>
    <cbc:PayableAmount currencyID="${esc(currency)}">${money(total)}</cbc:PayableAmount>
  </cac:LegalMonetaryTotal>

  <cac:CreditNoteLine>
    <cbc:ID>1</cbc:ID>
    <cbc:CreditedQuantity unitCode="NIU">1</cbc:CreditedQuantity>
    <cbc:LineExtensionAmount currencyID="${esc(currency)}">${money(subtotal)}</cbc:LineExtensionAmount>
    <cac:TaxTotal>
      <cbc:TaxAmount currencyID="${esc(currency)}">${money(igv)}</cbc:TaxAmount>
      <cac:TaxSubtotal>
        <cbc:TaxableAmount currencyID="${esc(currency)}">${money(subtotal)}</cbc:TaxableAmount>
        <cbc:TaxAmount currencyID="${esc(currency)}">${money(igv)}</cbc:TaxAmount>
        <cac:TaxCategory>
          <cbc:Percent>${esc(String(igvPercent))}</cbc:Percent>
          <cbc:TaxExemptionReasonCode listAgencyName="PE:SUNAT">10</cbc:TaxExemptionReasonCode>
          <cac:TaxScheme>
            <cbc:ID schemeAgencyName="PE:SUNAT">1000</cbc:ID>
            <cbc:Name>IGV</cbc:Name>
            <cbc:TaxTypeCode>VAT</cbc:TaxTypeCode>
          </cac:TaxScheme>
        </cac:TaxCategory>
      </cac:TaxSubtotal>
    </cac:TaxTotal>
    <cac:Item>
      <cbc:Description><![CDATA[${String(lineDescription || '').trim()}]]></cbc:Description>
    </cac:Item>
    <cac:Price>
      <cbc:PriceAmount currencyID="${esc(currency)}">${money(subtotal)}</cbc:PriceAmount>
    </cac:Price>
  </cac:CreditNoteLine>
</CreditNote>`;
}
