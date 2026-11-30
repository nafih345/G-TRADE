import React, { useEffect, useMemo, useState } from 'react';
import axios from 'axios';
import {
  Alert, Box, Button, Checkbox, Chip, CircularProgress, Dialog, DialogActions, DialogContent, DialogTitle,
  Grid, IconButton, InputAdornment, LinearProgress, Paper, Stack, Table, TableBody, TableCell, TableContainer,
  TableHead, TableRow, TextField, ToggleButton, ToggleButtonGroup, Tooltip, Typography, useMediaQuery,
} from '@mui/material';
import { useTheme } from '@mui/material/styles';
import {
  WhatsApp as WhatsAppIcon, Search as SearchIcon, Add as AddIcon, CheckCircle as DoneIcon,
  Refresh as ResetIcon, Groups as GroupIcon, SkipNext as SkipIcon,
} from '@mui/icons-material';
import { notify } from '../../../utils/notify';
import { apiErrorMessage } from '../../../utils/apiError';
import { formatCurrency, formatDate } from '../../../utils/localeFormat.js';
import { storeIdentityForMessages } from '../../../utils/whatsappInvoice';
import {
  CONTACTS_API, NAME_TOKEN, buildOfferMessage, displayPhone, normaliseTypedPhone, personalise,
  shareableOffers, whatsappLink, discountPercent,
} from '../../../utils/offerWhatsApp';

const WA_GREEN = '#25D366';
const waButtonSx = { bgcolor: WA_GREEN, color: '#fff', fontWeight: 800, '&:hover': { bgcolor: '#1ebe5a' } };

// Numbers already messaged for this set of offers, so closing the dialog half-way and coming back
// doesn't message the same customer twice. Per browser only; a convenience, not a record.
const sentKey = (offerIds) => `offer_wa_sent:${[...offerIds].sort().join(',')}`;
const loadSent = (offerIds) => {
  try { return new Set(JSON.parse(localStorage.getItem(sentKey(offerIds)) || '[]')); } catch { return new Set(); }
};
const saveSent = (offerIds, set) => {
  try { localStorage.setItem(sentKey(offerIds), JSON.stringify([...set])); } catch { /* storage blocked */ }
};

const SOURCES = ['ALL', 'Sales', 'Eye Test'];

/**
 * Settings → Pricing Rules & Offers → Share on WhatsApp.
 * Pick offers → edit the generated message → pick customer numbers (Sales customers + Eye Test
 * patients, or typed in) → open each customer's WhatsApp chat with the message filled in.
 * wa.me opens one chat per click and the user presses Send in WhatsApp.
 */
export default function ShareOffersWhatsAppDialog({ open, onClose, offers, initialOfferIds }) {
  const theme = useTheme();
  const fullScreen = useMediaQuery(theme.breakpoints.down('md'));
  const available = useMemo(() => shareableOffers(offers), [offers]);
  const [offerIds, setOfferIds] = useState(() => new Set(initialOfferIds || []));
  const chosen = useMemo(() => available.filter((o) => offerIds.has(o.id)), [available, offerIds]);
  const store = useMemo(() => storeIdentityForMessages(), []);

  const [message, setMessage] = useState('');
  const [edited, setEdited] = useState(false);

  const [contacts, setContacts] = useState([]);
  const [callingCode, setCallingCode] = useState('');
  const [skipped, setSkipped] = useState(0);
  const [loading, setLoading] = useState(true);
  const [query, setQuery] = useState('');
  const [source, setSource] = useState('ALL');
  const [picked, setPicked] = useState(() => new Set());
  const [manual, setManual] = useState('');
  const [manualName, setManualName] = useState('');
  const [sent, setSent] = useState(() => loadSent(initialOfferIds || []));
  const [queue, setQueue] = useState(null); // null | {phones: [], index}

  // Regenerate the message from the chosen offers until the user types in it.
  useEffect(() => {
    if (!edited) setMessage(chosen.length ? buildOfferMessage(chosen, store) : '');
  }, [chosen, edited, store]);

  useEffect(() => { setSent(loadSent(offerIds)); }, [offerIds]);

  useEffect(() => {
    if (!open) return;
    let alive = true;
    setLoading(true);
    axios.get(CONTACTS_API)
      .then((res) => {
        if (!alive) return;
        setContacts(res.data.results || []);
        setCallingCode(res.data.calling_code || '');
        setSkipped(res.data.skipped || 0);
      })
      .catch((err) => notify(`Could not load customer numbers — ${apiErrorMessage(err)}`, 'error'))
      .finally(() => alive && setLoading(false));
    return () => { alive = false; };
  }, [open]);

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    const qDigits = q.replace(/\D/g, '');
    return contacts.filter((c) => (source === 'ALL' || c.sources.includes(source))
      && (!q || c.names.some((n) => n.toLowerCase().includes(q))
        || (c.patient_code || '').toLowerCase().includes(q)
        || (qDigits.length >= 3 && c.phone.includes(qDigits))));
  }, [contacts, query, source]);

  const counts = useMemo(() => ({
    ALL: contacts.length,
    Sales: contacts.filter((c) => c.sources.includes('Sales')).length,
    'Eye Test': contacts.filter((c) => c.sources.includes('Eye Test')).length,
  }), [contacts]);

  const byPhone = useMemo(() => new Map(contacts.map((c) => [c.phone, c])), [contacts]);
  const allShownPicked = shown.length > 0 && shown.every((c) => picked.has(c.phone));
  const someShownPicked = shown.some((c) => picked.has(c.phone));

  const togglePick = (phone) => setPicked((s) => {
    const next = new Set(s);
    if (next.has(phone)) next.delete(phone); else next.add(phone);
    return next;
  });
  const toggleAllShown = () => setPicked((s) => {
    const next = new Set(s);
    if (allShownPicked) shown.forEach((c) => next.delete(c.phone));
    else shown.forEach((c) => next.add(c.phone));
    return next;
  });
  const pickUnsent = () => setPicked(new Set(shown.filter((c) => !sent.has(c.phone)).map((c) => c.phone)));

  const addManual = () => {
    const phone = normaliseTypedPhone(manual, callingCode);
    if (!phone) { notify('Enter a valid mobile number.', 'warning'); return; }
    if (!byPhone.has(phone)) {
      setContacts((list) => [{
        phone, raw_phone: manual.trim(), name: manualName.trim(), names: manualName.trim() ? [manualName.trim()] : [],
        patient_code: '', customer_id: null, sources: ['Typed'], last_seen: null,
      }, ...list]);
    }
    setPicked((s) => new Set(s).add(phone));
    setManual(''); setManualName('');
  };

  const markSent = (phone) => setSent((s) => {
    const next = new Set(s).add(phone);
    saveSent(offerIds, next);
    return next;
  });

  const openChat = (phone) => {
    if (!message.trim()) { notify('Choose at least one offer first.', 'warning'); return false; }
    const c = byPhone.get(phone);
    window.open(whatsappLink(phone, personalise(message, c?.name)), '_blank', 'noopener');
    markSent(phone);
    return true;
  };

  // Share without a number: WhatsApp opens and the user picks a group, broadcast list or contact.
  const shareToAny = () => {
    if (!message.trim()) { notify('Choose at least one offer first.', 'warning'); return; }
    window.open(whatsappLink('', personalise(message, '')), '_blank', 'noopener');
  };

  const startQueue = () => {
    const phones = contacts.filter((c) => picked.has(c.phone)).map((c) => c.phone);
    if (!phones.length) { notify('Select at least one customer number.', 'warning'); return; }
    if (!message.trim()) { notify('Choose at least one offer first.', 'warning'); return; }
    setQueue({ phones, index: 0 });
  };
  const queuePhone = queue ? queue.phones[queue.index] : null;
  const queueContact = queuePhone ? byPhone.get(queuePhone) : null;
  const advance = () => setQueue((q) => (q && q.index + 1 < q.phones.length ? { ...q, index: q.index + 1 } : null));
  const sendCurrent = () => { if (queuePhone && openChat(queuePhone)) advance(); };

  const toggleOffer = (id) => setOfferIds((s) => {
    const next = new Set(s);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });

  const pickedCount = picked.size;
  const sentAmongPicked = [...picked].filter((p) => sent.has(p)).length;

  return (
    <Dialog open={open} onClose={onClose} maxWidth="lg" fullWidth fullScreen={fullScreen}>
      <DialogTitle sx={{ fontWeight: 800, display: 'flex', alignItems: 'center', gap: 1 }}>
        <WhatsAppIcon sx={{ color: WA_GREEN }} /> Share Offers on WhatsApp
      </DialogTitle>
      <DialogContent dividers>
        <Grid container spacing={3}>
          {/* 1 · Offers + message */}
          <Grid item xs={12} md={5}>
            <Typography variant="subtitle2" fontWeight={800} sx={{ mb: 1 }}>1. Offers to share</Typography>
            {!available.length && (
              <Alert severity="info" sx={{ borderRadius: 2 }}>No running or upcoming offers. Add or resume an offer first.</Alert>
            )}
            <Paper variant="outlined" sx={{ borderRadius: 2, maxHeight: 220, overflowY: 'auto', mb: 2 }}>
              {available.map((o) => {
                const pct = o.scope === 'PRODUCT' ? discountPercent(o.retail_price, o.offer_price) : null;
                return (
                  <Box key={o.id} onClick={() => toggleOffer(o.id)} data-share-offer={o.id}
                    sx={{ display: 'flex', alignItems: 'center', gap: 1, px: 1, py: 0.5, cursor: 'pointer',
                      borderBottom: '1px solid', borderColor: 'divider', '&:hover': { bgcolor: 'action.hover' } }}>
                    <Checkbox size="small" color="success" checked={offerIds.has(o.id)} tabIndex={-1} />
                    <Box sx={{ flex: 1, minWidth: 0 }}>
                      <Typography variant="body2" fontWeight={700} noWrap>
                        {o.scope === 'PRODUCT' ? o.product_name : `All ${o.category_name}`}
                      </Typography>
                      <Typography variant="caption" color="text.secondary">
                        {o.scope === 'PRODUCT' && Number(o.retail_price) > 0 ? `MRP ${formatCurrency(o.retail_price)} → ` : ''}
                        {o.offer_price != null ? `Offer ${formatCurrency(o.offer_price)}` : 'Special price'}
                        {pct ? ` · ${pct}% off` : ''}
                        {o.end_date ? ` · till ${formatDate(o.end_date)}` : ''}
                      </Typography>
                    </Box>
                    {o.state === 'SCHEDULED' && <Chip size="small" label="Upcoming" color="info" variant="outlined" />}
                  </Box>
                );
              })}
            </Paper>

            <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', mb: 1 }}>
              <Typography variant="subtitle2" fontWeight={800}>2. Message</Typography>
              {edited && (
                <Button size="small" startIcon={<ResetIcon />} onClick={() => setEdited(false)}>Rebuild from offers</Button>
              )}
            </Box>
            <TextField
              multiline minRows={10} maxRows={18} fullWidth value={message}
              onChange={(e) => { setMessage(e.target.value); setEdited(true); }}
              placeholder="Pick an offer above to build the message."
              inputProps={{ 'data-field': 'offer-message', style: { fontFamily: 'inherit', fontSize: 13 } }}
              helperText={`${NAME_TOKEN} becomes each customer's first name. *bold*  ~strike~ work in WhatsApp.`}
            />
          </Grid>

          {/* 3 · Customer numbers */}
          <Grid item xs={12} md={7}>
            <Typography variant="subtitle2" fontWeight={800} sx={{ mb: 1 }}>
              3. Customer numbers
              <Typography component="span" variant="caption" color="text.secondary" sx={{ ml: 1 }}>
                from Sales customers and Eye Test patients
              </Typography>
            </Typography>

            <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1} sx={{ mb: 1 }}>
              <TextField
                size="small" placeholder="Search name, patient ID or number" value={query}
                onChange={(e) => setQuery(e.target.value)} sx={{ flex: 1 }}
                InputProps={{ startAdornment: <InputAdornment position="start"><SearchIcon fontSize="small" /></InputAdornment> }}
              />
              <ToggleButtonGroup exclusive size="small" value={source} onChange={(e, v) => v && setSource(v)}>
                {SOURCES.map((s) => (
                  <ToggleButton key={s} value={s} sx={{ textTransform: 'none', fontWeight: 700 }}>
                    {s === 'ALL' ? 'All' : s} ({counts[s] ?? 0})
                  </ToggleButton>
                ))}
              </ToggleButtonGroup>
            </Stack>

            <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1} sx={{ mb: 1 }}>
              <TextField size="small" label="Add a number" value={manual} sx={{ flex: 1 }}
                onChange={(e) => setManual(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); addManual(); } }}
                inputProps={{ inputMode: 'tel', 'data-field': 'manual-number' }} />
              <TextField size="small" label="Name (optional)" value={manualName} sx={{ flex: 1 }}
                onChange={(e) => setManualName(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); addManual(); } }} />
              <Button variant="outlined" color="success" startIcon={<AddIcon />} onClick={addManual} disabled={!manual.trim()}>
                Add
              </Button>
            </Stack>

            <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap', mb: 1 }}>
              <Typography variant="caption" fontWeight={700}>
                {pickedCount} selected{sentAmongPicked ? ` · ${sentAmongPicked} already sent` : ''}
              </Typography>
              <Button size="small" onClick={pickUnsent} disabled={!shown.length}>Select all not yet sent</Button>
              <Button size="small" onClick={() => setPicked(new Set())} disabled={!pickedCount}>Clear</Button>
              {skipped > 0 && (
                <Typography variant="caption" color="text.secondary" sx={{ ml: 'auto' }}>
                  {skipped} record(s) without a usable number left out
                </Typography>
              )}
            </Box>

            <TableContainer component={Paper} variant="outlined" sx={{ borderRadius: 2, maxHeight: 380 }}>
              <Table size="small" stickyHeader>
                <TableHead>
                  <TableRow sx={{ '& th': { fontWeight: 800 } }}>
                    <TableCell padding="checkbox">
                      <Checkbox size="small" color="success" checked={allShownPicked}
                        indeterminate={!allShownPicked && someShownPicked} onChange={toggleAllShown}
                        inputProps={{ 'aria-label': 'Select all shown numbers' }} />
                    </TableCell>
                    <TableCell>Customer</TableCell>
                    <TableCell>Mobile</TableCell>
                    <TableCell>From</TableCell>
                    <TableCell align="right">Send</TableCell>
                  </TableRow>
                </TableHead>
                <TableBody>
                  {loading && (
                    <TableRow><TableCell colSpan={5} align="center" sx={{ py: 4 }}><CircularProgress size={24} /></TableCell></TableRow>
                  )}
                  {!loading && !shown.length && (
                    <TableRow><TableCell colSpan={5} align="center" sx={{ py: 4, color: 'text.secondary' }}>
                      {contacts.length ? 'No numbers match the search.' : 'No customer numbers saved yet.'}
                    </TableCell></TableRow>
                  )}
                  {!loading && shown.map((c) => (
                    <TableRow key={c.phone} hover selected={picked.has(c.phone)} data-contact={c.phone}>
                      <TableCell padding="checkbox">
                        <Checkbox size="small" color="success" checked={picked.has(c.phone)} onChange={() => togglePick(c.phone)} />
                      </TableCell>
                      <TableCell>
                        <Typography variant="body2" fontWeight={700}>{c.name || '—'}</Typography>
                        <Typography variant="caption" color="text.secondary">
                          {[c.patient_code, c.names.length > 1 ? `also: ${c.names.slice(1).join(', ')}` : ''].filter(Boolean).join(' · ')}
                        </Typography>
                      </TableCell>
                      <TableCell sx={{ whiteSpace: 'nowrap' }}>{displayPhone(c.phone, callingCode)}</TableCell>
                      <TableCell>
                        <Stack direction="row" spacing={0.5}>
                          {c.sources.map((s) => (
                            <Chip key={s} size="small" label={s} variant="outlined"
                              color={s === 'Eye Test' ? 'info' : s === 'Sales' ? 'success' : 'default'} />
                          ))}
                        </Stack>
                      </TableCell>
                      <TableCell align="right" sx={{ whiteSpace: 'nowrap' }}>
                        {sent.has(c.phone) && (
                          <Tooltip title="Chat already opened for these offers">
                            <DoneIcon fontSize="small" color="success" sx={{ verticalAlign: 'middle', mr: 0.5 }} />
                          </Tooltip>
                        )}
                        <Tooltip title={`Open WhatsApp chat with ${c.name || displayPhone(c.phone, callingCode)}`}>
                          <span>
                            <IconButton size="small" onClick={() => openChat(c.phone)} disabled={!message.trim()}
                              sx={{ color: WA_GREEN }} data-action="send-one">
                              <WhatsAppIcon fontSize="small" />
                            </IconButton>
                          </span>
                        </Tooltip>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </TableContainer>
          </Grid>
        </Grid>

        {queue && (
          <Paper variant="outlined" sx={{ mt: 2, p: 2, borderRadius: 2, borderColor: WA_GREEN }} data-send-queue>
            <Box sx={{ display: 'flex', alignItems: 'center', gap: 2, flexWrap: 'wrap' }}>
              <Box sx={{ flex: 1, minWidth: 220 }}>
                <Typography variant="body2" fontWeight={800}>
                  Sending {queue.index + 1} of {queue.phones.length}: {queueContact?.name || 'Customer'} · {displayPhone(queuePhone, callingCode)}
                  {sent.has(queuePhone) ? ' (already sent once)' : ''}
                </Typography>
                <Typography variant="caption" color="text.secondary">
                  Each click opens the chat with the message filled in. Press Send in WhatsApp, then come back here for the next one.
                </Typography>
                <LinearProgress variant="determinate" value={(queue.index / queue.phones.length) * 100}
                  sx={{ mt: 1, height: 6, borderRadius: 3, '& .MuiLinearProgress-bar': { bgcolor: WA_GREEN } }} />
              </Box>
              <Button startIcon={<SkipIcon />} onClick={advance}>Skip</Button>
              <Button variant="contained" startIcon={<WhatsAppIcon />} onClick={sendCurrent} sx={waButtonSx} data-action="send-next" autoFocus>
                Open chat
              </Button>
              <Button onClick={() => setQueue(null)}>Stop</Button>
            </Box>
          </Paper>
        )}
      </DialogContent>
      <DialogActions sx={{ px: 3, py: 2, flexWrap: 'wrap', gap: 1 }}>
        <Tooltip title="Opens WhatsApp without a number so you can pick a group, broadcast list or contact">
          <span>
            <Button startIcon={<GroupIcon />} onClick={shareToAny} disabled={!message.trim()} sx={{ mr: 'auto', fontWeight: 700 }}>
              Share to group / broadcast list
            </Button>
          </span>
        </Tooltip>
        <Button onClick={onClose}>Close</Button>
        <Button variant="contained" startIcon={<WhatsAppIcon />} onClick={startQueue} sx={waButtonSx}
          disabled={!pickedCount || !message.trim() || !!queue} data-action="start-send">
          Send to {pickedCount || ''} selected
        </Button>
      </DialogActions>
    </Dialog>
  );
}
