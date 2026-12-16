// Read-only view of one prescription (OD / OS grid + PDs, doctor, dates, notes) — the same values
// the Prescription print shows. Takes any shape prescriptionFromDoc understands: a Prescription
// History record, an eye-test history row, or a saved order / bill.
import React from 'react';
import { Box, Table, TableBody, TableCell, TableHead, TableRow, Typography, Stack } from '@mui/material';
import { prescriptionFromDoc } from '../../billing/prescriptionBox';

const COLS = [['sph', 'SPH'], ['cyl', 'CYL'], ['axis', 'AXIS'], ['add', 'ADD'], ['prism', 'PRISM'], ['base', 'BASE'], ['va', 'VA'], ['pd', 'PD']];
const day = (v) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(v || ''));
  return m ? `${m[3]}-${m[2]}-${m[1]}` : (v || '');
};

export default function PrescriptionDetails({ doc, dense = false }) {
  const rx = prescriptionFromDoc(doc || {});
  const cell = { border: '1px solid #cbd5e1', textAlign: 'center', py: dense ? 0.25 : 0.5, px: 0.75, fontSize: dense ? 12 : 13 };
  const info = [
    ['Distance PD', rx.distancePd || rx.pd], ['Near PD', rx.nearPd],
    ['Doctor / Optometrist', rx.doctor], ['Rx Date', day(rx.date)],
    ['Next Review', day(rx.nextReview)], ['Lens Type', rx.lens],
  ].filter(([, v]) => v);
  return (
    <Box data-rx-view="1">
      <Table size="small" sx={{ borderCollapse: 'collapse', mb: 1 }}>
        <TableHead>
          <TableRow sx={{ bgcolor: '#e2e8f0' }}>
            <TableCell sx={{ ...cell, fontWeight: 700 }}>Eye</TableCell>
            {COLS.map(([k, h]) => <TableCell key={k} sx={{ ...cell, fontWeight: 700 }}>{h}</TableCell>)}
          </TableRow>
        </TableHead>
        <TableBody>
          {[['RE (OD)', rx.re], ['LE (OS)', rx.le]].map(([name, e]) => (
            <TableRow key={name}>
              <TableCell sx={{ ...cell, fontWeight: 700, whiteSpace: 'nowrap' }}>{name}</TableCell>
              {COLS.map(([k]) => <TableCell key={k} sx={cell}>{e?.[k] || ''}</TableCell>)}
            </TableRow>
          ))}
        </TableBody>
      </Table>
      {info.length > 0 && (
        <Stack direction="row" flexWrap="wrap" columnGap={3} rowGap={0.5}>
          {info.map(([k, v]) => (
            <Typography key={k} variant="body2"><strong>{k}:</strong> {v}</Typography>
          ))}
        </Stack>
      )}
      {rx.notes && <Typography variant="body2" sx={{ mt: 0.5, whiteSpace: 'pre-line' }}><strong>Notes:</strong> {rx.notes}</Typography>}
    </Box>
  );
}
