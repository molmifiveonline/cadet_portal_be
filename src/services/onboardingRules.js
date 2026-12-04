const httpError = (status, message) => Object.assign(new Error(message), { status });

const LEGACY_DOCUMENTS = [
  { id: 'passport_verified', name: 'Passport' },
  { id: 'medical_cert_verified', name: 'Medical Certificate' },
  { id: 'bank_details_verified', name: 'Bank Details' },
  { id: 'agreement_signed', name: 'Agreement' },
];

const getChecklistDocuments = (value) => {
  if (value == null) return null;
  const documents = typeof value === 'string' ? JSON.parse(value) : value;
  return documents.map((document) => ({ ...document, verified: Number(document.verified) === 1 }));
};

const describeChecklist = (documentChecklist, finalClearance) => {
  const documents = getChecklistDocuments(documentChecklist);
  const verified = documents?.filter(({ verified }) => verified).length ?? 0;
  return {
    document_checklist: documents,
    completed_checks: documents === null ? 0 : verified + Number(Number(finalClearance) === 1),
    total_checks: documents === null ? 0 : documents.length + 1,
  };
};

const parseChecklistFlag = (value, key) => {
  if (value === true || value === 1 || value === '1') return true;
  if (value === false || value === 0 || value === '0') return false;
  throw httpError(400, `${key} must be true or false`);
};

const buildChecklistUpdate = (current, updates) => {
  const documents = getChecklistDocuments(current.document_checklist);
  if (documents === null) throw httpError(409, 'Choose the required documents before completing the checklist');
  if (!updates || typeof updates !== 'object' || Array.isArray(updates) || !Object.keys(updates).length) {
    throw httpError(400, 'Select a checklist item to update');
  }
  const allowed = new Set(['final_clearance', ...documents.map(({ id }) => id)]);
  if (Object.keys(updates).some((key) => !allowed.has(key))) {
    throw httpError(400, 'Only documents chosen for this cadet can be verified');
  }

  const next = documents.map((document) => Object.hasOwn(updates, document.id)
    ? { ...document, verified: parseChecklistFlag(updates[document.id], document.name) }
    : document);
  const finalClearance = Object.hasOwn(updates, 'final_clearance')
    ? parseChecklistFlag(updates.final_clearance, 'Final Clearance')
    : Number(current.final_clearance) === 1;
  if (finalClearance && next.some(({ verified }) => !verified)) {
    throw httpError(400, 'Verify all selected documents before Final Clearance');
  }

  return { ...describeChecklist(next, finalClearance), final_clearance: Number(finalClearance) };
};

const validateDocumentIds = (ids) => {
  if (!Array.isArray(ids) || ids.some((id) => typeof id !== 'string' || !id || id.length > 36) ||
    new Set(ids).size !== ids.length) {
    throw httpError(400, 'Select each document once from the document master');
  }
  return ids;
};

const selectChecklistDocuments = (current, documentIds, available) => {
  const existing = new Map((getChecklistDocuments(current) || []).map((document) => [document.id, document]));
  const choices = new Map(available.map((document) => [document.id, document]));
  return documentIds.map((id) => {
    const previous = existing.get(id);
    if (previous) return previous;

    const document = choices.get(id);
    if (!document || Number(document.is_active) !== 1) {
      throw httpError(409, 'A selected document is no longer active. Refresh the document list and try again');
    }
    return { id, name: document.name, verified: false };
  });
};

module.exports = {
  LEGACY_DOCUMENTS, httpError, describeChecklist, buildChecklistUpdate, validateDocumentIds, selectChecklistDocuments,
};
