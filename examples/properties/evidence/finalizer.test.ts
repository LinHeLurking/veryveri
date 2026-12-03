import { v } from 'veryveri';
import { finalizeEvidence } from '../../../src/evidence/index.js';
import { config, evidenceRows, gradesMatch, graphCases, inputOrderMatches, pathsMatch, policiesMatch, type GraphCase } from './graphs.js';

// Separate registrations let each assertion reach all tuples even if another
// assertion fails. Each generator traverses the same finite domain.
v.property('finalizer grades', (input: GraphCase) => {
  const rows = finalizeEvidence(evidenceRows(input), config(input));
  v.ensure(gradesMatch(rows, input));
}, { finite: graphCases() });

v.property('finalizer policies', (input: GraphCase) => {
  const rows = finalizeEvidence(evidenceRows(input), config(input));
  v.ensure(policiesMatch(rows, input));
}, { finite: graphCases() });

v.property('finalizer risk paths', (input: GraphCase) => {
  const rows = finalizeEvidence(evidenceRows(input), config(input));
  v.ensure(pathsMatch(rows, input));
}, { finite: graphCases() });

v.property('finalizer input order', (input: GraphCase) => {
  const rows = finalizeEvidence(evidenceRows(input), config(input));
  v.ensure(inputOrderMatches(rows, input));
}, { finite: graphCases() });
