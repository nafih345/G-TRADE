import React from 'react';
import { IconButton, Tooltip } from '@mui/material';
import { DeleteOutline as DeleteIcon } from '@mui/icons-material';
import { confirmDelete, confirmLocalDelete, isServerId } from '../../utils/deleteManager';

// The standard Delete action for a list row (same icon, colour and placement everywhere).
// Opens the confirmation dialog; nothing is deleted on click. Whether the record is deleted,
// voided or reversed — and whether this user may do it — is decided by the server.
//
//   <DeleteActionButton docType="sales.document" id={row.id} number={row.invoiceNumber}
//     party={row.customer} label="Sales Invoice" onDone={(result) => reload()} />
//
// onDone(result) runs after a successful action: result.removed = gone from the lists,
// otherwise result.new_status is the record's new status (e.g. CANCELLED / REVERSED).
// A row that only exists in this browser (no server id) calls onLocalDelete after confirmation.
export default function DeleteActionButton({
  docType, id, label = '', number = '', party = '', onDone, onLocalDelete, disabled = false,
  title = 'Delete', size = 'small',
}) {
  const handle = async (e) => {
    e?.stopPropagation?.();
    if (!isServerId(String(id || ''))) {
      if (!onLocalDelete) return;
      if (await confirmLocalDelete({ label, number, party })) onLocalDelete();
      return;
    }
    const result = await confirmDelete({ docType, id, label, number, party });
    if (result && onDone) onDone(result);
  };
  return (
    <Tooltip title={title}>
      <span>
        <IconButton size={size} color="error" onClick={handle} disabled={disabled}
          aria-label={title} data-delete-action={docType}>
          <DeleteIcon fontSize="small" />
        </IconButton>
      </span>
    </Tooltip>
  );
}
