'use strict';

// Turns raw extraction into the fields shown in the review screen, each with a status:
//   verified  an independent check passed (container check digit, real calendar date,
//             container weights add up to the printed total)
//   confirm   found with a clear label and readable text, but nothing independent can check it
//             (names, ports, reference numbers). A person glances at it and confirms.
//   review    something is wrong or uncertain: failed check, ambiguous, conflicting, low OCR confidence
//   missing   a required field was not found
//   empty     optional field not on the document
// The lane is "deep" if any field needs review or is missing, otherwise "fast".

const OCR_MIN_CONF = 75;
// One shaky word is enough to flag a field, even when the rest of it reads well ("TechCorp P Inc").
// 85 was chosen from the dev set: every wrong OCR field there had a word below 90, and 85 keeps the extra flags modest.
const OCR_MIN_WORD_CONF = 85;
const WEIGHT_TOLERANCE = 0.005; // 0.5%

function makeField(props) {
  return { source: { method: 'rules', via: 'table row' }, value: null, display: '', status: 'empty', reasons: [], evidence: [], conf: null, alternatives: [], human: null, editable: true, ...props };
}

function overlaps(a, b) {
  if (a.page !== b.page) return false;
  const width = Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0);
  const height = Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0);
  if (width <= 0 || height <= 0) return false;
  const smaller = Math.min((a.x1 - a.x0) * (a.y1 - a.y0), (b.x1 - b.x0) * (b.y1 - b.y0));
  return (width * height) / smaller > 0.5;
}

function documentFields(schema, extraction) {
  const vessel = extraction.vessel;
  const voyageFromVessel = vessel && vessel.found && vessel.splitVoyage;

  return schema.fields.map((field) => {
    let result = extraction[field.key];
    if (field.key === 'voyage' && !result.found && voyageFromVessel) {
      result = { found: true, ok: true, value: voyageFromVessel, display: voyageFromVessel, evidence: vessel.evidence, conf: vessel.conf, via: 'below' };
    }
    const base = makeField({ key: field.key, label: field.label, group: 'Document', kind: field.kind, required: field.required });

    if (!result.found) {
      return { ...base, status: field.required ? 'missing' : 'empty', reasons: field.required ? ['Not found on the document'] : [] };
    }

    const out = {
      ...base, value: result.ok ? result.value : null, display: result.display, evidence: result.evidence,
      conf: result.conf, minConf: result.minConf, alternatives: result.alternatives || [],
      source: { method: 'rules', via: result.via, raw: result.raw || result.display },
    };
    if (!result.ok) return { ...out, status: 'review', reasons: [result.problem] };
    if (result.conflict) return { ...out, status: 'review', reasons: [`The document shows different values: ${out.alternatives.join(' / ')}`] };
    if (result.weakReason) return { ...out, status: 'review', reasons: [result.weakReason] };
    if (result.suspicion) return { ...out, status: 'review', reasons: [result.suspicion] };
    if (result.conf < OCR_MIN_CONF) return { ...out, status: 'review', reasons: [`Low OCR confidence (${Math.round(result.conf)}%): check against the page`] };
    if (result.minConf < OCR_MIN_WORD_CONF) return { ...out, status: 'review', reasons: [`A word was read with low confidence (${Math.round(result.minConf)}%): check against the page`] };
    if (field.kind === 'money' && !result.currency) return { ...out, status: 'review', reasons: ['No currency found next to the amount'] };
    if (field.kind === 'date') return { ...out, status: 'verified', reasons: ['Valid calendar date'] };
    if (field.crossCheck) return { ...out, status: 'review', reasons: [`Not yet checked against the ${field.crossCheck}: confirm the arithmetic on the page`] };
    return { ...out, status: 'confirm' };
  });
}

function containerFields(containers) {
  const fields = [];
  containers.forEach((container, index) => {
    const n = index + 1;
    const group = `Container ${n}`;
    const lowConf = (conf) => conf < OCR_MIN_CONF;

    const number = makeField({ key: `container.${n}.number`, label: 'Container number', group, kind: 'container', value: container.number, display: container.number, evidence: [container.evidence], conf: container.conf, required: true });
    if (!container.valid) {
      number.status = 'review';
      number.reasons = [`Check digit does not match (expected ${container.expected}). Possible typo or misread digit.`];
    } else if (container.repaired) {
      number.status = 'confirm';
      number.reasons = [`OCR misread a character (printed as "${container.printed}"); the corrected number passes the check digit. Please glance at the page.`];
    } else if (lowConf(container.conf)) {
      number.status = 'review';
      number.reasons = [`Low OCR confidence (${Math.round(container.conf)}%): check against the page`];
    } else {
      number.status = 'verified';
      number.reasons = ['ISO 6346 check digit matches'];
    }
    fields.push(number);

    const seal = makeField({ key: `container.${n}.seal`, label: 'Seal number', group, kind: 'text' });
    if (container.seal) Object.assign(seal, { value: container.seal.value, display: container.seal.value, evidence: [container.seal.evidence], status: 'confirm' });
    fields.push(seal);

    const packages = makeField({ key: `container.${n}.packages`, label: 'Packages', group, kind: 'number' });
    if (container.packages) {
      const p = container.packages;
      const shown = p.unit ? `${p.value} ${p.unit}` : `${p.value}`;
      const suggested = p.ambiguous && p.repeated;
      Object.assign(packages, { value: p.ambiguous && !suggested ? null : p.value, display: p.ambiguous && !suggested ? `${p.unit}` : shown, evidence: [p.evidence], conf: p.conf });
      if (p.ambiguous) { packages.status = 'review'; packages.reasons = [suggested ? `The count appears twice (${p.value} ${p.value}); confirm it is ${p.value}` : 'Package count could be read two ways']; }
      else if (p.source === 'order') { packages.status = 'review'; packages.reasons = ['Matched to this container by order, not by its row; check it against the page']; }
      else if (lowConf(p.conf)) { packages.status = 'review'; packages.reasons = [`Low OCR confidence (${Math.round(p.conf)}%)`]; }
      else packages.status = 'confirm';
    }
    fields.push(packages);

    const weight = makeField({ key: `container.${n}.gross_weight`, label: 'Gross weight', group, kind: 'weight' });
    if (container.weight) {
      const w = container.weight;
      Object.assign(weight, { value: w.ambiguous ? null : w.kg, display: w.ambiguous ? w.text : `${w.kg} kg`, evidence: [w.evidence], conf: w.conf });
      if (w.ambiguous) { weight.status = 'review'; weight.reasons = ['Weight or unit is unclear (tons? 1.200?)']; }
      else if (w.repaired) { weight.status = 'review'; weight.reasons = [`A digit looks misread (printed "${w.printed}"); check it against the page`]; }
      else if (w.multiple) { weight.status = 'review'; weight.reasons = ['This row shows more than one weight (for example net and gross); check which one is the gross weight']; }
      else if (w.source === 'order') { weight.status = 'review'; weight.reasons = ['Matched to this container by order, not by its row; check it against the page']; }
      else if (lowConf(w.conf)) { weight.status = 'review'; weight.reasons = [`Low OCR confidence (${Math.round(w.conf)}%)`]; }
      else {
        weight.status = 'confirm';
        if (w.unitFromHeader) weight.reasons = [`The unit (${w.unitFromHeader}) comes from the column header`];
      }
    }
    fields.push(weight);
  });
  return fields;
}

// If the document prints a total gross weight in its own place (not the same table cell as a
// container's weight), the container weights must add up to it.
function reconcileWeights(fields) {
  const total = fields.find((f) => f.key === 'gross_weight' && f.group === 'Document' && f.value != null && f.status === 'confirm');
  const containerWeights = fields.filter((f) => /^container\.\d+\.gross_weight$/.test(f.key));
  if (!total || containerWeights.length === 0) return;
  if (containerWeights.some((f) => f.value == null)) return;
  if (containerWeights.some((f) => total.evidence.some((a) => f.evidence.some((b) => overlaps(a, b))))) return; // same cell, proves nothing

  const sum = Math.round(containerWeights.reduce((s, f) => s + f.value, 0) * 1000) / 1000;
  const matches = Math.abs(sum - total.value) <= total.value * WEIGHT_TOLERANCE;
  if (matches) {
    for (const f of [total, ...containerWeights.filter((c) => c.status === 'confirm')]) {
      f.status = 'verified';
      f.reasons = [`Container weights add up to the printed total (${sum} kg)`];
    }
  } else {
    // A sum BELOW the total often means a whole container row was not read (a crooked or faded photo), and then
    // the container list looks fine on its own. Say so, so the reviewer counts the rows on the page.
    const missedRow = sum < total.value ? '. A container row may have been missed: compare the container list with the page' : '';
    for (const f of [total, ...containerWeights]) {
      f.status = 'review';
      f.reasons = [`Container weights add up to ${sum} kg but the document total is ${total.value} kg${missedRow}`];
    }
  }
}

// schema: from schemas.js. extraction: from extractFields. containers: from extractContainers.
function evaluate(schema, extraction, containers) {
  const fields = documentFields(schema, extraction);
  if (schema.hasContainers) {
    if (containers.length === 0) {
      fields.push(makeField({
        key: 'container.1.number', label: 'Container number', group: 'Container 1', kind: 'container', required: true,
        status: 'review', reasons: ['No container number found. Enter one, or confirm there is none.'],
      }));
    } else {
      fields.push(...containerFields(containers));
    }
    for (const warning of containers.warnings || []) {
      fields.push(makeField({ key: `container.check.${fields.length}`, label: 'Container check', group: 'Containers', kind: 'note', status: 'review', reasons: [warning], editable: false }));
    }
  }
  reconcileWeights(fields);

  const blocking = fields.filter((f) => f.status === 'review' || f.status === 'missing');
  return {
    fields,
    lane: blocking.length === 0 ? 'fast' : 'deep',
    laneReasons: blocking.slice(0, 6).map((f) => `${f.label}${f.group !== 'Document' ? ` (${f.group})` : ''}: ${f.reasons[0]}`),
  };
}

module.exports = { evaluate, OCR_MIN_CONF, OCR_MIN_WORD_CONF };
