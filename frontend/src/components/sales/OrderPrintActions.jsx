// Order actions for a saved Sales / Lens Order: the lifecycle status chip plus one menu with
// Confirm Order, Update Order Status, View Order History, View Prescription and the four prints
// (Lens Order Confirmation, Sales Order, Prescription, Order + Prescription).
//
// Used by Sales > Orders, Sales > Orders > Lenses and New Sale's saved panel. Status changes go
// through POST /api/sales/invoices/<id>/order-status/ (never a bill edit) and are kept in the
// order's history.
import React, { useState } from 'react';
import {
  Box, Button, Chip, Dialog, DialogActions, DialogContent, DialogTitle, Divider, ListItemIcon, ListItemText,
  Menu, MenuItem, Stack, TextField, Tooltip, Typography, CircularProgress, Table, TableBody, TableCell, TableHead,
  TableRow, IconButton,
} from '@mui/material';
import {
  Print as PrintIcon, CheckCircle as ConfirmIcon, History as HistoryIcon, Visibility as ViewIcon,
  SwapHoriz as StatusIcon, ArrowDropDown as DropIcon, Receipt as OrderIcon,
} from '@mui/icons-material';
import {
  ORDER_STATUSES, ORDER_PRINTS, orderStatusMeta, orderStatusOf, hasOrderLifecycle, printOrderAs,
  setOrderStatus, fetchOrderHistory, fetchOrderPrescription,
} from '../../utils/orderPrints';
import PrescriptionDetails from './PrescriptionDetails';
import { notify } from '../../utils/notify';

const isUuid = (v) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(v || ''));
const errText = (e, fallback) => e?.response?.data?.detail || fallback;

export function OrderStatusChip({ doc, size = 'small' }) {
  const meta = orderStatusMeta(orderStatusOf(doc));
  if (!meta) return null;
  return (
    <Chip size={size} label={meta.label} color={meta.color} variant={meta.value === 'COMPLETED' ? 'filled' : 'outlined'}
      data-order-status={meta.value} sx={{ fontWeight: 700, fontSize: '0.7rem' }} />
  );
}

/**
 * `order`: the saved document (API row or Orders-list row; needs `id`).
 * `onChanged(updatedApiInvoice)`: after a status change.
 * `variant`: 'menu' (one compact button) or 'buttons' (New Sale's saved panel: inline buttons).
 */
export default function OrderPrintActions({ order, onChanged, variant = 'menu', showChip = true, size = 'small' }) {
  const [anchor, setAnchor] = useState(null);
  const [statusOpen, setStatusOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [rxOpen, setRxOpen] = useState(false);
  const saved = isUuid(order?.id);
  const lifecycle = hasOrderLifecycle(order);
  const current = orderStatusOf(order);
  const canConfirm = saved && lifecycle && (!current || current === 'DRAFT');

  const close = () => setAnchor(null);
  const print = (type) => {
    close();
    printOrderAs(order, type, {
      onError: () => notify('Could not load the saved order from the server — printing the copy on screen.', 'warning'),
    });
  };
  const confirmOrder = async () => {
    close();
    try {
      const updated = await setOrderStatus(order.id, 'ORDER_CONFIRMED', 'Order confirmed');
      notify(`Order ${updated.invoice_number || ''} confirmed.`, 'success');
      onChanged?.(updated);
    } catch (e) {
      notify(errText(e, 'Could not confirm the order.'), 'error');
    }
  };

  const dialogs = (
    <>
      {statusOpen && <OrderStatusDialog order={order} onClose={() => setStatusOpen(false)} onSaved={(u) => { setStatusOpen(false); onChanged?.(u); }} />}
      {historyOpen && <OrderHistoryDialog order={order} onClose={() => setHistoryOpen(false)} />}
      {rxOpen && <OrderPrescriptionDialog order={order} onClose={() => setRxOpen(false)} onPrint={() => print('PRESCRIPTION')} />}
    </>
  );

  if (variant === 'buttons') {
    return (
      <Box data-order-actions="buttons">
        <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap alignItems="center">
          {showChip && <OrderStatusChip doc={order} size={size} />}
          {canConfirm && (
            <Button size={size} variant="contained" color="success" startIcon={<ConfirmIcon />} onClick={confirmOrder}
              data-action="confirm-order">Confirm Order</Button>
          )}
          {ORDER_PRINTS.map((p) => (
            <Button key={p.key} size={size} variant="outlined" startIcon={<PrintIcon />} onClick={() => print(p.key)}
              data-print-as={p.key}>{p.short}</Button>
          ))}
          <Button size={size} variant="text" startIcon={<ViewIcon />} onClick={() => setRxOpen(true)}>View Rx</Button>
          {saved && lifecycle && (
            <>
              <Button size={size} variant="text" startIcon={<StatusIcon />} onClick={() => setStatusOpen(true)}>Status</Button>
              <Button size={size} variant="text" startIcon={<HistoryIcon />} onClick={() => setHistoryOpen(true)}>History</Button>
            </>
          )}
        </Stack>
        {dialogs}
      </Box>
    );
  }

  return (
    <>
      <Stack direction="row" spacing={0.5} alignItems="center" data-order-actions="menu">
        {showChip && <OrderStatusChip doc={order} />}
        <Tooltip title="Order & prescription: confirm, update status, history, print order / Rx">
          <Button size="small" variant="outlined" onClick={(e) => setAnchor(e.currentTarget)} endIcon={<DropIcon />}
            startIcon={<OrderIcon fontSize="small" />} data-order-menu={order?.id}
            sx={{ minWidth: 'auto', px: 1, fontWeight: 700, textTransform: 'none', fontSize: '0.72rem' }}>
            Order / Rx
          </Button>
        </Tooltip>
      </Stack>
      <Menu anchorEl={anchor} open={Boolean(anchor)} onClose={close}>
        {canConfirm && (
          <MenuItem onClick={confirmOrder} data-action="confirm-order">
            <ListItemIcon><ConfirmIcon fontSize="small" color="success" /></ListItemIcon>
            <ListItemText>Confirm Order</ListItemText>
          </MenuItem>
        )}
        {saved && lifecycle && (
          <MenuItem onClick={() => { close(); setStatusOpen(true); }} data-action="update-status">
            <ListItemIcon><StatusIcon fontSize="small" /></ListItemIcon>
            <ListItemText>Update Order Status…</ListItemText>
          </MenuItem>
        )}
        {saved && lifecycle && (
          <MenuItem onClick={() => { close(); setHistoryOpen(true); }} data-action="order-history">
            <ListItemIcon><HistoryIcon fontSize="small" /></ListItemIcon>
            <ListItemText>View Order History</ListItemText>
          </MenuItem>
        )}
        <MenuItem onClick={() => { close(); setRxOpen(true); }} data-action="view-rx">
          <ListItemIcon><ViewIcon fontSize="small" /></ListItemIcon>
          <ListItemText>View Prescription</ListItemText>
        </MenuItem>
        <Divider />
        {ORDER_PRINTS.map((p) => (
          <MenuItem key={p.key} onClick={() => print(p.key)} data-print-as={p.key}>
            <ListItemIcon><PrintIcon fontSize="small" /></ListItemIcon>
            <ListItemText>{p.label}</ListItemText>
          </MenuItem>
        ))}
      </Menu>
      {dialogs}
    </>
  );
}

export function OrderStatusDialog({ order, onClose, onSaved }) {
  const current = orderStatusOf(order);
  const [status, setStatus] = useState(current && current !== 'DRAFT' ? current : 'ORDER_CONFIRMED');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const reopening = ['COMPLETED', 'CANCELLED'].includes(current) && status !== current;
  const save = async () => {
    if (reopening && !note.trim()) { notify('Add a note explaining why this order is being reopened.', 'warning'); return; }
    setBusy(true);
    try {
      const updated = await setOrderStatus(order.id, status, note.trim());
      notify(`Order status: ${orderStatusMeta(status)?.label || status}.`, 'success');
      onSaved?.(updated);
    } catch (e) {
      notify(errText(e, 'Could not update the order status.'), 'error');
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog open onClose={onClose} maxWidth="xs" fullWidth>
      <DialogTitle sx={{ fontWeight: 700 }}>Update Order Status — {order?.invoiceNumber || order?.invoice_number}</DialogTitle>
      <DialogContent dividers>
        <Stack spacing={2}>
          <Typography variant="body2">Current: <strong>{orderStatusMeta(current)?.label || 'Not set'}</strong></Typography>
          <TextField select label="New status" value={status} onChange={(e) => setStatus(e.target.value)} size="small" fullWidth
            SelectProps={{ native: true }} inputProps={{ 'data-field': 'order-status' }}>
            {ORDER_STATUSES.map((s) => <option key={s.value} value={s.value}>{s.label}</option>)}
          </TextField>
          <TextField label={reopening ? 'Note (required to reopen)' : 'Note (optional)'} value={note}
            onChange={(e) => setNote(e.target.value)} size="small" fullWidth multiline minRows={2}
            inputProps={{ maxLength: 255, 'data-field': 'order-status-note' }} />
          <Typography variant="caption" color="text.secondary">
            Stock Ordered / Received / Ready for Delivery also update on their own when the lens is ordered,
            received and stocked; billing or delivery completes the order.
          </Typography>
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose}>Cancel</Button>
        <Button variant="contained" onClick={save} disabled={busy || status === current} data-action="save-order-status">Save</Button>
      </DialogActions>
    </Dialog>
  );
}

export function OrderHistoryDialog({ order, onClose }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  React.useEffect(() => {
    let live = true;
    fetchOrderHistory(order.id).then((d) => live && setData(d)).catch((e) => live && setError(errText(e, 'Could not load the order history.')));
    return () => { live = false; };
  }, [order.id]);
  return (
    <Dialog open onClose={onClose} maxWidth="md" fullWidth>
      <DialogTitle sx={{ fontWeight: 700 }}>Order History — {order?.invoiceNumber || order?.invoice_number}</DialogTitle>
      <DialogContent dividers>
        {!data && !error && <CircularProgress size={24} />}
        {error && <Typography color="error">{error}</Typography>}
        {data && (
          <>
            <Typography variant="body2" sx={{ mb: 1 }}>
              Current status: <strong>{data.order_status_label || '—'}</strong>
              {data.fulfillment_status ? <> · Lab stage: <strong>{data.fulfillment_status}</strong></> : null}
            </Typography>
            {data.events.length === 0 ? (
              <Typography variant="body2" color="text.secondary">No status changes recorded yet.</Typography>
            ) : (
              <Table size="small" data-order-history="1">
                <TableHead>
                  <TableRow>
                    <TableCell sx={{ fontWeight: 700 }}>When</TableCell>
                    <TableCell sx={{ fontWeight: 700 }}>From</TableCell>
                    <TableCell sx={{ fontWeight: 700 }}>To</TableCell>
                    <TableCell sx={{ fontWeight: 700 }}>How</TableCell>
                    <TableCell sx={{ fontWeight: 700 }}>By</TableCell>
                    <TableCell sx={{ fontWeight: 700 }}>Note</TableCell>
                  </TableRow>
                </TableHead>
                <TableBody>
                  {data.events.map((e) => (
                    <TableRow key={e.id}>
                      <TableCell sx={{ whiteSpace: 'nowrap' }}>{new Date(e.at).toLocaleString()}</TableCell>
                      <TableCell>{e.from_label || '—'}</TableCell>
                      <TableCell><strong>{e.to_label}</strong></TableCell>
                      <TableCell>{{ MANUAL: 'Manual', AUTO: 'Automatic', CREATED: 'Saved' }[e.source] || e.source}</TableCell>
                      <TableCell>{e.actor || '—'}</TableCell>
                      <TableCell>{e.note}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </>
        )}
      </DialogContent>
      <DialogActions><Button onClick={onClose}>Close</Button></DialogActions>
    </Dialog>
  );
}

export function OrderPrescriptionDialog({ order, onClose, onPrint }) {
  const [state, setState] = useState(null);
  React.useEffect(() => {
    let live = true;
    fetchOrderPrescription(order).then((r) => live && setState(r)).catch(() => live && setState({ source: 'screen', doc: order }));
    return () => { live = false; };
  }, [order]);
  return (
    <Dialog open onClose={onClose} maxWidth="md" fullWidth>
      <DialogTitle sx={{ fontWeight: 700, display: 'flex', alignItems: 'center', gap: 1 }}>
        Prescription — {order?.invoiceNumber || order?.invoice_number}
        <Box sx={{ flex: 1 }} />
        <IconButton onClick={onPrint} title="Print Prescription"><PrintIcon /></IconButton>
      </DialogTitle>
      <DialogContent dividers>
        {!state ? <CircularProgress size={24} /> : (
          <>
            <Typography variant="body2" sx={{ mb: 1 }}>
              <strong>{state.doc?.customer_name || order?.customerName || order?.customer || ''}</strong>
              {(state.doc?.customer_code || order?.customerCode) ? ` · ${state.doc?.customer_code || order?.customerCode}` : ''}
              {state.source === 'bill' && ' · from the bill (no separate prescription record)'}
            </Typography>
            <PrescriptionDetails doc={state.doc} />
          </>
        )}
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose}>Close</Button>
        <Button variant="contained" startIcon={<PrintIcon />} onClick={onPrint}>Print Prescription</Button>
      </DialogActions>
    </Dialog>
  );
}
