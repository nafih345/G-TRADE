import React, { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Alert, Box, Button, CircularProgress, Link, Stack, Typography } from '@mui/material';
import { WhatsApp as WhatsAppIcon, PictureAsPdf as PdfIcon } from '@mui/icons-material';
import { callingCodeForCountry, displayPhone } from '../../utils/offerWhatsApp';
import { getBusinessPrefs } from '../../utils/localeFormat';
import { downloadFile, fetchWhatsAppApiStatus, openWhatsAppChat } from '../../utils/whatsappPdfShare';
import { notify } from '../../utils/notify';

const WA_GREEN = '#25D366';
const WA_DARK = '#128C7E';
const SETTINGS_LINK = '/settings?tab=store&section=whatsapp';
// A button-element link that flows inside the sentence (MUI's default is a centred inline-block).
const INLINE_LINK_SX = {
  font: 'inherit', display: 'inline', textAlign: 'left', verticalAlign: 'baseline', fontWeight: 700, p: 0,
};

export const shownPhone = (p) => displayPhone(p, callingCodeForCountry(getBusinessPrefs()?.country));

/**
 * The green "Send to WhatsApp" used by Eye Test and Sales (Order / Invoice / Quotation). Always
 * downloads the PDF; then sends it with the caption straight to the customer through the shop's
 * WhatsApp Integration (Settings) — or, when that is not set up / refuses, opens the share sheet
 * (phones) or the customer's chat (desktop) to attach it by hand (utils/whatsappPdfShare.js).
 *
 *  phone       international digits of the recipient ('' = pick the contact in WhatsApp)
 *  serverSaved the record exists on the server (the direct send needs its id)
 *  onSend      (apiConfigured) => Promise<share result>
 *  pdfLabel    what the PDF is, for the hint ("Invoice Receipt PDF")
 *  apiStatus   optional pre-fetched fetchWhatsAppApiStatus() result
 *  lastResult  optional result of a send made outside the button (auto-send), shown the same way
 */
export default function WhatsAppPdfButton({
  phone, serverSaved, onSend, pdfLabel = 'PDF', label = 'Send to WhatsApp', size = 'large',
  autoFocus = false, apiStatus = null, lastResult = null, sx,
}) {
  const navigate = useNavigate();
  const [api, setApi] = useState(apiStatus ? { ...apiStatus, checked: true }
    : { configured: false, provider: '', source: '', reason: '', checked: false });
  const [last, setLast] = useState(lastResult);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (apiStatus) { setApi({ ...apiStatus, checked: true }); return undefined; }
    let alive = true;
    fetchWhatsAppApiStatus().then((s) => { if (alive) setApi({ ...s, checked: true }); });
    return () => { alive = false; };
  }, [apiStatus]);

  useEffect(() => { if (lastResult) setLast(lastResult); }, [lastResult]);

  const direct = api.configured && Boolean(serverSaved) && Boolean(phone);

  const handleSend = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const res = await onSend(api.configured && Boolean(phone));
      setLast(res.mode === 'cancelled' ? null : res);
      if (res.mode === 'api') notify(`PDF & Details sent directly to ${shownPhone(res.sentTo)} on WhatsApp!`, 'success');
      else if (res.apiError) notify(`${res.apiError} Opened WhatsApp to send it manually.`, 'warning');
      else if (res.mode === 'manual') notify(`WhatsApp chat opened — drag ${res.fileName} into the chat.`, 'info');
    } catch (e) {
      notify(`Could not prepare the WhatsApp PDF: ${e?.message || e}`, 'error');
    } finally {
      setBusy(false);
    }
  };

  const goToSettings = () => navigate(SETTINGS_LINK);

  let hint;
  if (!phone) hint = 'No phone number on file — pick the contact in WhatsApp';
  else if (direct) hint = <>Sends the PDF + summary directly to <b>{shownPhone(phone)}</b> — no attaching needed</>;
  else hint = <>{pdfLabel} + summary to <b>{shownPhone(phone)}</b></>;

  return (
    <Box sx={{ minWidth: 0, ...sx }}>
      <Button
        fullWidth variant="contained" size={size} disabled={busy || !api.checked} onClick={handleSend} autoFocus={autoFocus}
        startIcon={busy ? <CircularProgress size={18} sx={{ color: '#fff' }} /> : <WhatsAppIcon />}
        sx={{
          // `background` (not bgcolor) so the theme's contained-button gradient cannot repaint it.
          background: WA_GREEN, color: '#fff', textTransform: 'none', fontWeight: 800,
          fontSize: size === 'large' ? '1rem' : '0.9rem', py: size === 'large' ? 1.1 : 0.75,
          '&:hover': { background: WA_DARK },
          '&.Mui-disabled': { background: WA_GREEN, color: '#fff', opacity: 0.75 },
        }}
      >
        {busy ? (direct ? 'Sending PDF & Details to WhatsApp…' : 'Preparing PDF…') : label}
      </Button>
      <Typography variant="caption" color="text.secondary" sx={{ display: 'block', textAlign: 'center', mt: 0.5, overflowWrap: 'anywhere' }}>
        {hint}
      </Typography>

      {last?.mode === 'api' && (
        <Alert severity="success" sx={{ mt: 1, py: 0.25 }}>
          <Typography variant="body2" fontWeight={700}>PDF & Details sent directly to {shownPhone(last.sentTo)} on WhatsApp!</Typography>
          {last.downloaded && (
            <Typography variant="caption" component="div" sx={{ overflowWrap: 'anywhere' }}>A copy ({last.fileName}) was downloaded.</Typography>
          )}
        </Alert>
      )}

      {last?.mode === 'failed' && (
        <Alert severity="warning" sx={{ mt: 1, py: 0.25 }}>
          <Typography variant="body2" sx={{ overflowWrap: 'anywhere' }}>
            Automatic send failed{last.apiError ? `: ${last.apiError}` : '.'} Use <b>{label}</b> to send it by hand.
          </Typography>
        </Alert>
      )}

      {last?.mode === 'share' && (
        <Alert severity="success" icon={<PdfIcon fontSize="inherit" />} sx={{ mt: 1, py: 0.25 }}>
          <Typography variant="body2" fontWeight={700}>Shared the PDF with the summary.</Typography>
          <Typography variant="caption" component="div">
            {last.copied ? 'The summary text is also copied — paste it under the PDF if WhatsApp left it out.' : ''}
          </Typography>
        </Alert>
      )}

      {last?.mode === 'manual' && (
        <Alert
          severity={last.apiError ? 'warning' : 'info'} icon={<PdfIcon fontSize="inherit" />}
          sx={{ mt: 1, py: 0.5, '& .MuiAlert-message': { width: '100%', minWidth: 0 } }}
        >
          {last.apiError && (
            <Typography variant="caption" component="div" sx={{ mb: 0.5, overflowWrap: 'anywhere' }}>
              Automatic send failed: {last.apiError}
            </Typography>
          )}
          <Typography variant="body2" sx={{ overflowWrap: 'anywhere' }}>
            <b>WhatsApp chat opened with summary text!</b> Your PDF (<b>{last.fileName}</b>) has been downloaded — simply
            drag &amp; drop it into the WhatsApp chat
            {!api.configured && (
              <> (or <Link component="button" type="button" variant="body2" onClick={goToSettings} sx={INLINE_LINK_SX}>
                configure UltraMsg in Settings → WhatsApp Integration</Link> for 1-click automatic PDF sending)</>
            )}.
          </Typography>
          <Stack direction="row" useFlexGap sx={{ mt: 0.75, flexWrap: 'wrap', columnGap: 2, rowGap: 0.5 }}>
            <Link component="button" type="button" variant="caption" fontWeight={700} onClick={() => openWhatsAppChat(last.waUrl)}>
              Open chat again
            </Link>
            <Link component="button" type="button" variant="caption" fontWeight={700} onClick={() => downloadFile(last.file, last.fileName)}>
              Download PDF again
            </Link>
          </Stack>
        </Alert>
      )}

      {!last && api.checked && api.reason === 'disabled' && (
        <Typography variant="caption" color="text.secondary" sx={{ display: 'block', textAlign: 'center' }}>
          WhatsApp auto-send is switched off in <Link component="button" type="button" variant="caption" onClick={goToSettings}>Settings</Link>.
        </Typography>
      )}
    </Box>
  );
}
