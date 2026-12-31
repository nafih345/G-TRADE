// Millimetre rulers along the page. Drag from a ruler onto the page to make a guide line; elements
// snap to it. Drag a guide off the page to remove it. Guides are for the screen and never print.
import React from 'react';
import { Box } from '@mui/material';

const T = 18;
export const RULER = T;

function Ticks({ mm, k, vertical }) {
  const step = k * 5 >= 6 ? 5 : 10;
  const marks = [];
  for (let v = 0; v <= mm; v += step) {
    const big = v % 10 === 0;
    const p = v * k;
    marks.push(vertical
      ? <line key={v} x1={big ? 8 : 13} x2={T} y1={p} y2={p} stroke="#64748b" strokeWidth="1" />
      : <line key={v} y1={big ? 8 : 13} y2={T} x1={p} x2={p} stroke="#64748b" strokeWidth="1" />);
    if (v % (k >= 2.6 ? 10 : 20) === 0 && v) {
      marks.push(vertical
        ? <text key={`t${v}`} x={1} y={p - 2} fontSize="8" fill="#475569">{v}</text>
        : <text key={`t${v}`} x={p + 2} y={8} fontSize="8" fill="#475569">{v}</text>);
    }
  }
  return marks;
}

export default function Rulers({ pageW, pageH, k, onStartGuide }) {
  const w = pageW * k;
  const h = pageH * k;
  const common = { position: 'absolute', bgcolor: '#f8fafc', border: '1px solid #cbd5e1', touchAction: 'none' };
  return (
    <>
      <Box data-testid="ruler-x" title="Drag down onto the page for a guide line" onPointerDown={(e) => onStartGuide(e, 'y')} sx={{ ...common, left: 0, top: -T - 4, width: w, height: T, cursor: 'row-resize' }}>
        <svg width={w} height={T} style={{ display: 'block' }}><Ticks mm={pageW} k={k} /></svg>
      </Box>
      <Box data-testid="ruler-y" title="Drag right onto the page for a guide line" onPointerDown={(e) => onStartGuide(e, 'x')} sx={{ ...common, top: 0, left: -T - 4, height: h, width: T, cursor: 'col-resize' }}>
        <svg width={T} height={h} style={{ display: 'block' }}><Ticks mm={pageH} k={k} vertical /></svg>
      </Box>
    </>
  );
}
