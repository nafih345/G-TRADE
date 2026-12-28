import React, { useState, useEffect, useRef } from 'react';
import axios from 'axios';
import useBarcodeScanner from '../../hooks/useBarcodeScanner';
import { barcodeMatchesProduct } from '../../utils/barcodeMatch';
import { notify } from '../../utils/notify';
import { isRealCustomerName, summarizeLines } from '../../utils/salesDocStatus';
import { apiErrorMessage } from '../../utils/apiError';
import { isLensHoldError } from '../../utils/customerOrderStage';
import { CASH_PAID, CASH_UNPAID } from '../../utils/paymentModes';
import { offerForBarcode, offerForProduct, offerBadgeText } from '../../utils/pricingRules';
import useLiveOffers from '../../hooks/useLiveOffers';
import PaymentModeDetails from '../common/PaymentModeDetails';
import { 
  Box, Grid, Card, CardContent, Typography, TextField, InputBase,
  Button, MenuItem, Table, TableBody, TableCell, 
  TableContainer, TableHead, TableRow, Paper, IconButton, 
  Stack, Divider, Dialog, DialogTitle, DialogContent, DialogActions,
  Chip, InputAdornment, Avatar, Tooltip, Alert, Badge,
  FormControlLabel, Checkbox, Switch
} from '@mui/material';
import {
  PointOfSale as POSIcon,
  Search as SearchIcon,
  QrCodeScanner as ScannerIcon,
  Add as AddIcon,
  Remove as RemoveIcon,
  Delete as DeleteIcon,
  Print as PrintIcon,
  WhatsApp as WhatsAppIcon,
  Payment as PaymentIcon,
  Person as PersonIcon,
  ShoppingCart as CartIcon,
  QrCode2 as QrCodeIcon,
  CheckCircle as SuccessIcon,
  Receipt as ReceiptIcon,
  LocalShipping as DeliveryIcon,
  LocalOffer as DiscountIcon,
  Star as StarIcon,
  MedicalServices as DoctorIcon,
  AddShoppingCart as AddCartIcon,
  CameraAlt as CameraIcon,
  Inbox as EmptyIcon
} from '@mui/icons-material';
import { formatCurrency, currencyPrefix, getCurrencySymbol } from '../../utils/localeFormat.js';
import { useTaxSettings } from '../../context/SettingsContext';
import { taxRateList } from '../../utils/taxRates';

export default function PosBillingView({
  products = [],
  customers = [],
  onCheckoutComplete,
  onOpenRecordPayment
}) {
  const barcodeInputRef = useRef(null);
  const machineInputRef = useRef(null);

  // Search & Filters
  const [barcodeInput, setBarcodeInput] = useState('');
  // No category pre-selected — the catalog grid starts blank (see filteredCatalog below) until
  // the user actively picks a category or types a search/barcode query, rather than dumping
  // every product across every category onto the screen by default.
  const [selectedCategory, setSelectedCategory] = useState(null);
  const [selectedBrand, setSelectedBrand] = useState('All');

  // Customer Selection
  const [selectedCustomerId, setSelectedCustomerId] = useState('');
  const [customerSearchQuery, setCustomerSearchQuery] = useState('');
  const [customerDialogOpen, setCustomerDialogOpen] = useState(false);
  // Name of a walk-in billed without a patient record (used when no patient is selected).
  const [walkInName, setWalkInName] = useState('');
  const [allCustomersList, setAllCustomersList] = useState([]);

  useEffect(() => {
    let pool = Array.isArray(customers) ? [...customers] : [];

    try {
      const localCust = JSON.parse(localStorage.getItem('optical_sales_customers') || '[]');
      const localExams = JSON.parse(localStorage.getItem('optical_eye_tests') || '[]');
      const localPats = JSON.parse(localStorage.getItem('optical_patients') || '[]');
      pool = [...pool, ...localCust, ...localExams, ...localPats];
    } catch (e) {}

    const buildCustomerMap = (inputPool) => {
      const uniqueMap = new Map();
      inputPool.forEach((c, idx) => {
        if (!c) return;
        const name = c.name || c.patient_name || c.patientName;
        if (!name) return;
        const id = c.id || c.patient_id || c.patientId || `P-${1001 + idx}`;
        const phone = c.phone || c.mobile || '';
        const key = String(id || phone || name).toLowerCase().trim();

        if (!uniqueMap.has(key)) {
          uniqueMap.set(key, {
            ...c,
            id: id,
            name: name,
            phone: phone || 'No Phone',
            age: c.age || '22',
            gender: c.gender || 'MALE',
            address: c.address || ''
          });
        }
      });
      return Array.from(uniqueMap.values());
    };

    const initialCustList = buildCustomerMap(pool);
    setAllCustomersList(initialCustList);

    // Fetch API records asynchronously in background without blocking UI render
    if (!customers || customers.length === 0) {
      Promise.all([
        axios.get('/api/sales/customers/').catch(() => null),
        axios.get('/api/sales/eye-examinations/').catch(() => null)
      ]).then(([resCust, resEx]) => {
        const data = resCust?.data?.results || resCust?.data || [];
        const exData = resEx?.data?.results || resEx?.data || [];
        if (Array.isArray(data) || Array.isArray(exData)) {
          const updatedPool = [...pool, ...(Array.isArray(data) ? data : []), ...(Array.isArray(exData) ? exData : [])];
          setAllCustomersList(buildCustomerMap(updatedPool));
        }
      });
    }
  }, [customers]);

  // Cart State — one line per product, plus a separate line for units sold on its running offer
  // (scanned offer tag / "Offer price" button): {key, product, qty, offer?}. An offer line's
  // product.price is the offer price and the line is saved with `pricing_offer`.
  const [cart, setCart] = useState([]);
  const liveOffers = useLiveOffers();
  const lineKey = (product, offer) => (offer ? `${product.id}#offer:${offer.id}` : String(product.id));
  const offerUnitsInCart = (offerId, rows = cart) => rows.reduce((n, i) => (i.offer?.id === offerId ? n + i.qty : n), 0);
  const offerLeft = (offer, rows = cart) => (offer && offer.apply_to_all === false
    ? Math.max(0, (Number(offer.remaining) || 0) - offerUnitsInCart(offer.id, rows)) : Infinity);
  const [discountAmount, setDiscountAmount] = useState(0);
  const [useLoyaltyPoints, setUseLoyaltyPoints] = useState(false);
  // Selectable per standard Indian GST slabs — applied to the whole cart's subtotal rather than
  // trusting each product's own (often missing/inconsistent) taxRate, so what's shown always
  // matches what's actually charged.
  const { isTaxEnabled, taxLabel, taxSlabs } = useTaxSettings();
  const [chosenTaxRate, setTaxRatePercent] = useState(18);
  // Tax switched off in Tax Configuration → nothing is charged, whatever was picked.
  const taxRatePercent = isTaxEnabled ? chosenTaxRate : 0;
  // Split payment — how much of the total is actually being paid via each mode, mirroring the
  // same "Multi Paymode" pattern used on the New Sale billing screen.
  const [multiPay, setMultiPay] = useState({ cash: '', upi: '', card: '', credit: '' });
  // Bank linked to the UPI amount, and whether the Cash amount was actually handed over.
  const [upiBank, setUpiBank] = useState('');
  const [cardBank, setCardBank] = useState('');
  // Optional Reference / UTR typed with the UPI / Card amount.
  const [payRefs, setPayRefs] = useState({ upi: '', card: '' });
  const [cashStatus, setCashStatus] = useState(CASH_PAID);
  const cashUnpaid = cashStatus === CASH_UNPAID;

  // Barcode Scanner Machine Connection States
  const [barcodeMachineOpen, setBarcodeMachineOpen] = useState(false);
  const [isHardwareConnected, setIsHardwareConnected] = useState(true);
  const [deviceName, setDeviceName] = useState('USB / Wireless Barcode Machine (HID Mode)');
  const [lastScannedNotice, setLastScannedNotice] = useState(null);
  const [scanHistory, setScanHistory] = useState([]);

  // Custom Item Modal (Ad-hoc POS billing)
  const [customItemOpen, setCustomItemOpen] = useState(false);
  const [customItem, setCustomItem] = useState({ name: '', price: '', type: 'Accessory', taxRate: 18 });

  // Camera QR Scanner Modal
  const [qrModalOpen, setQrModalOpen] = useState(false);

  // The real inventory only (no sample catalogue: its made-up ids could never link a sold line
  // to a product or move stock).
  const [catalogList, setCatalogList] = useState(products);

  useEffect(() => {
    setCatalogList(products);
  }, [products]);

  const announceScan = (product, rawCode, offer = null) => {
    const onOffer = addToCart(product, offer);
    const live = !offer && liveOffers.enabled ? offerForProduct(liveOffers.index, product) : null;
    setLastScannedNotice(onOffer
      ? `✅ Scanned offer tag "${rawCode}" — "${product.name}" added at the ${offer.tag} price ${formatCurrency(Number(offer.offer_price ?? product.price))}!`
      : live
        ? `✅ Scanned "${product.name}" (${currencyPrefix()}${product.price}) -> Added to Bill! It is ${offerBadgeText(live, { left: offerLeft(live) === Infinity ? undefined : offerLeft(live) })} — use the "Offer price" button to sell it on the offer.`
        : `✅ Scanned "${product.name}" (${currencyPrefix()}${product.price}) -> Added to Bill!`);
    setScanHistory(prev => [{ code: rawCode, item: product.name, time: new Date().toLocaleTimeString() }, ...prev]);
    setTimeout(() => setLastScannedNotice(null), 4000);
  };

  const processBarcodeCode = async (codeStr) => {
    if (!codeStr) return;
    const rawCode = String(codeStr).trim();
    const code = rawCode.toLowerCase();
    // A promotional offer tag ("1001-0001"): its product at the offer price.
    const scannedOffer = liveOffers.enabled ? offerForBarcode(liveOffers.index, code) : null;
    const offerProduct = scannedOffer && catalogList.find(p => String(p.id) === String(scannedOffer.product));
    if (offerProduct) {
      announceScan(offerProduct, rawCode, scannedOffer);
      return;
    }
    const matched = !scannedOffer && catalogList.find(p =>
      barcodeMatchesProduct(p, code) ||
      String(p.id || '').toLowerCase() === code ||
      String(p.name || '').toLowerCase().includes(code)
    );

    if (matched) {
      announceScan(matched, rawCode);
      return;
    }

    // Not in the in-memory catalog — which can be stale right after a label is printed, or
    // capped by pagination. Ask the backend to resolve the scanned code against primary
    // barcodes AND the printed per-label EAN-13 series (ProductBarcode) before giving up.
    try {
      const res = await axios.get('/api/products/items/resolve_barcode/', { params: { code: rawCode } });
      const p = res.data && res.data.found ? res.data.product : null;
      if (p) {
        const catType = String(p.category || p.type || '').toLowerCase();
        const normalized = {
          id: String(p.id),
          name: p.name,
          brand: p.brand || 'Generic',
          type: p.category || p.type || 'Frame',
          price: parseFloat(p.price ?? p.selling_price ?? p.retail_price ?? 0),
          taxRate: p.tax_rate ?? 18,
          stock: p.stock || 0,
          barcode: p.barcode || '',
          extra_barcodes: p.extra_barcodes || [],
          image: catType.includes('lens') ? '🔍' : '👓'
        };
        setCatalogList(prev => (prev.some(x => String(x.id) === normalized.id) ? prev : [...prev, normalized]));
        announceScan(normalized, rawCode, res.data.offer || null);
        if (res.data.offer_ended) {
          setLastScannedNotice(`⚠️ "${rawCode}" is an old offer tag — that offer has ended. "${p.name}" added at the regular price.`);
        }
        return;
      }
    } catch (e) {
      // network/endpoint failure — fall through to the not-found notice below
    }

    // Previously fell back to a made-up ₹1500 placeholder and added it to the bill anyway —
    // silently charging the wrong price for an unrecognized barcode. Now it just reports the
    // miss instead of guessing.
    setLastScannedNotice(`❌ No product found for barcode "${rawCode}"`);
    setScanHistory(prev => [{ code: rawCode, item: 'Not found', time: new Date().toLocaleTimeString() }, ...prev]);
    setTimeout(() => setLastScannedNotice(null), 4000);
  };

  // Global Hardware Barcode Listener for physical USB / Bluetooth barcode machines
  useBarcodeScanner(processBarcodeCode, { exemptRefs: [barcodeInputRef, machineInputRef] });

  // Handle Barcode auto-scan from form input
  const handleBarcodeSubmit = (e) => {
    e.preventDefault();
    if (!barcodeInput.trim()) return;
    processBarcodeCode(barcodeInput.trim());
    setBarcodeInput('');
  };

  // → true when the unit went on the offer line. A partial offer with no units left adds the
  // unit at the regular price instead (and says so).
  const addToCart = (product, offer = null) => {
    let useOffer = offer;
    if (offer && offerLeft(offer) < 1) {
      notify(`The "${offer.tag}" offer quantity for ${product.name} is sold out — added at the regular price.`, 'warning');
      useOffer = null;
    }
    const key = lineKey(product, useOffer);
    const existing = cart.find(item => item.key === key);
    if (existing) {
      setCart(cart.map(item => item.key === key ? { ...item, qty: item.qty + 1 } : item));
    } else {
      const lineProduct = useOffer && useOffer.offer_price != null ? { ...product, price: Number(useOffer.offer_price) } : product;
      setCart([...cart, { key, product: lineProduct, qty: 1, offer: useOffer || null }]);
    }
    return Boolean(useOffer);
  };

  const updateQty = (key, newQty) => {
    if (newQty <= 0) {
      removeFromCart(key);
      return;
    }
    const line = cart.find(item => item.key === key);
    if (line?.offer && newQty > line.qty && offerLeft(line.offer) < newQty - line.qty) {
      notify(`Only ${line.offer.remaining} unit(s) are on the "${line.offer.tag}" offer — add more at the regular price.`, 'warning');
      return;
    }
    setCart(cart.map(item => item.key === key ? { ...item, qty: newQty } : item));
  };

  const removeFromCart = (key) => {
    setCart(cart.filter(item => item.key !== key));
  };

  const handleAddCustomItem = (e) => {
    e.preventDefault();
    if (!customItem.name || !customItem.price) return;
    const newItem = {
      id: `CUST-${Date.now().toString().slice(-4)}`,
      name: customItem.name,
      type: customItem.type,
      price: parseFloat(customItem.price),
      taxRate: parseFloat(customItem.taxRate || 18),
      image: '✨'
    };
    addToCart(newItem);
    setCustomItemOpen(false);
    setCustomItem({ name: '', price: '', type: 'Accessory', taxRate: 18 });
  };

  const selectedCust = allCustomersList.find(c => String(c.id) === String(selectedCustomerId) || (c.phone && String(c.phone) === String(selectedCustomerId)));
  const loyaltyPointsDiscount = (useLoyaltyPoints && selectedCust?.points) ? Math.min(selectedCust.points, 200) : 0;

  // Cart Calculations
  const subtotal = cart.reduce((sum, item) => sum + (parseFloat(item.product.price || 0) * item.qty), 0);
  const taxAmount = subtotal * (taxRatePercent / 100);
  const totalDiscount = parseFloat(discountAmount || 0) + loyaltyPointsDiscount;
  const grandTotal = Math.max(0, subtotal + taxAmount - totalDiscount);

  // Money actually taken: Cash (unless marked Unpaid) + UPI + Card. A Credit amount is sold on
  // credit — owed, not paid — so it stays in Balance Due.
  const cashTaken = cashUnpaid ? 0 : (parseFloat(multiPay.cash) || 0);
  const totalPaid = cashTaken + (parseFloat(multiPay.upi) || 0) + (parseFloat(multiPay.card) || 0);
  const balanceDue = Math.max(0, grandTotal - totalPaid);
  const changeDue = Math.max(0, totalPaid - grandTotal);
  // Derived label for records/receipts — lists whichever modes actually have an amount entered.
  const paymentMethod = [
    cashTaken > 0 && 'Cash',
    parseFloat(multiPay.upi) > 0 && 'UPI',
    parseFloat(multiPay.card) > 0 && 'Card',
    parseFloat(multiPay.credit) > 0 && 'Credit'
  ].filter(Boolean).join(' + ') || 'Not Specified';

  // Filter Catalog List — a typed search/barcode takes priority over the category chips (and
  // searches the whole catalog regardless of category); with no search text, only an explicitly
  // selected category shows anything; with neither, the grid stays blank rather than dumping
  // the entire inventory on screen.
  const searchQuery = barcodeInput.trim().toLowerCase();
  const filteredCatalog = searchQuery
    ? catalogList.filter(p => {
        const haystack = [p.name, p.barcode, p.id, p.code, p.brand, ...(p.extra_barcodes || [])].filter(Boolean).join(' ').toLowerCase();
        return haystack.includes(searchQuery);
      })
    : selectedCategory
      ? catalogList.filter(p => {
          const matchesCategory = selectedCategory === 'All' ||
            (p.type || p.category || '').toLowerCase().includes(selectedCategory.toLowerCase());
          const matchesBrand = selectedBrand === 'All' || p.brand === selectedBrand;
          return matchesCategory && matchesBrand;
        })
      : [];

  return (
    <Box>
      {/* POS Billing Title & Customer Selector Header */}
      <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', mb: 3.5, flexWrap: 'wrap', gap: 2 }}>
        <Box>
          <Typography variant="h4" sx={{ fontWeight: 800, color: 'primary.main', display: 'flex', alignItems: 'center', gap: 1.5 }}>
            <POSIcon sx={{ fontSize: 36 }} /> Optical POS Express Billing Terminal
          </Typography>
          <Typography variant="body2" color="text.secondary">
            High-speed barcode scanner checkout, spectacle invoice generation & instant receipt printing.
          </Typography>
        </Box>

        <Stack direction="row" spacing={1.5} flexWrap="wrap">
          <Button
            variant={selectedCust || walkInName.trim() ? "contained" : "outlined"}
            color={selectedCust || walkInName.trim() ? "success" : "primary"}
            startIcon={<PersonIcon />}
            onClick={() => setCustomerDialogOpen(true)}
            sx={{ borderRadius: 2.5, textTransform: 'none', fontWeight: 700 }}
          >
            {selectedCust
              ? `Patient: ${selectedCust.name}`
              : walkInName.trim() ? `Customer: ${walkInName.trim()}` : "+ Select Patient / Enter Name"}
          </Button>

          <Button
            variant="outlined"
            color="secondary"
            startIcon={<AddIcon />}
            onClick={() => setCustomItemOpen(true)}
            sx={{ borderRadius: 2.5, textTransform: 'none', fontWeight: 600 }}
          >
            + Quick Custom Charge
          </Button>
        </Stack>
      </Box>

      {/* Selected Customer Prescription Quick Banner */}
      {selectedCust && (
        <Box sx={{ mb: 3, p: 2, bgcolor: '#f0fdf4', border: '1px solid #86efac', borderRadius: 2.5, display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 1 }}>
          <Box>
            <Typography variant="subtitle2" fontWeight={800} color="success.dark">
              Connected Patient: {selectedCust.name} ({selectedCust.phone}) • ID: {selectedCust.id}
            </Typography>
            <Typography variant="caption" color="text.secondary" display="block" sx={{ mt: 0.5 }}>
              OD: SPH {selectedCust.sphRight || selectedCust.sub_sph_od || '0.00'} / CYL {selectedCust.cylRight || selectedCust.sub_cyl_od || '0.00'} | OS: SPH {selectedCust.sphLeft || selectedCust.sub_sph_os || '0.00'} / CYL {selectedCust.cylLeft || selectedCust.sub_cyl_os || '0.00'}
            </Typography>
          </Box>
          <Button size="small" color="error" onClick={() => setSelectedCustomerId('')} sx={{ fontSize: '0.75rem', textTransform: 'none', fontWeight: 700 }}>
            Remove Patient
          </Button>
        </Box>
      )}

      {/* Scan confirmation / "barcode not found" feedback — was being set on every scan but
          never actually rendered anywhere, so neither success nor failure was ever visible. */}
      {lastScannedNotice && (
        <Alert severity={lastScannedNotice.startsWith('❌') ? 'error' : 'success'} sx={{ mb: 2 }} onClose={() => setLastScannedNotice(null)}>
          {lastScannedNotice}
        </Alert>
      )}

      <Grid container spacing={3}>
        {/* Left 65% Column: Barcode Scanner & Product Catalog */}
        <Grid item xs={12} lg={7.5}>
          {/* Barcode & Search Input Unified Pill Bar */}
          <Paper 
            elevation={0} 
            component="form"
            onSubmit={handleBarcodeSubmit}
            sx={{ 
              p: '5px 8px 5px 20px', 
              mb: 2.5, 
              display: 'flex', 
              alignItems: 'center', 
              gap: 1.5,
              border: '1px solid', 
              borderColor: '#cbd5e1', 
              borderRadius: '32px',
              bgcolor: '#ffffff',
              boxShadow: '0 2px 8px rgba(0,0,0,0.02)'
            }}
          >
            <ScannerIcon color="primary" sx={{ mr: 0.5, fontSize: 24 }} />
            <InputBase
              fullWidth
              autoFocus
              inputRef={barcodeInputRef}
              placeholder="Scan Frame/Lens Barcode or Search Products..."
              value={barcodeInput}
              onChange={(e) => setBarcodeInput(e.target.value)}
              sx={{ fontSize: '0.92rem', fontWeight: 500 }}
            />

            <Stack direction="row" spacing={1} alignItems="center">
              <Button
                type="submit"
                variant="contained"
                color="primary"
                startIcon={<ScannerIcon />}
                onClick={() => {
                  barcodeInputRef.current?.focus();
                  if (barcodeInputRef.current) barcodeInputRef.current.select();
                }}
                sx={{ 
                  borderRadius: '24px', 
                  px: 3, 
                  height: 42, 
                  fontWeight: 800, 
                  fontSize: '0.85rem',
                  textTransform: 'none', 
                  whiteSpace: 'nowrap',
                  boxShadow: 'none'
                }}
              >
                Scan Barcode
              </Button>

              <Button
                variant="outlined"
                color="secondary"
                startIcon={<CameraIcon />}
                onClick={() => setQrModalOpen(true)}
                sx={{ 
                  borderRadius: '24px', 
                  px: 2.5, 
                  height: 42, 
                  fontWeight: 800, 
                  fontSize: '0.85rem',
                  textTransform: 'none', 
                  whiteSpace: 'nowrap',
                  borderColor: '#cbd5e1'
                }}
              >
                Camera QR
              </Button>
            </Stack>
          </Paper>

          {/* Catalog Categories Bar */}
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, mb: 2.5, overflowX: 'auto', pb: 0.5 }}>
            {[
              { id: 'All', label: 'All Catalog' },
              { id: 'Frame', label: 'Frames' },
              { id: 'Lens', label: 'Lenses' },
              { id: 'Contact Lens', label: 'Contact Lenses' },
              { id: 'Accessory', label: 'Accessories' }
            ].map(cat => (
              <Chip
                key={cat.id}
                label={cat.label}
                clickable
                color={selectedCategory === cat.id ? 'primary' : 'default'}
                variant={selectedCategory === cat.id ? 'filled' : 'outlined'}
                onClick={() => setSelectedCategory(cat.id)}
                sx={{ borderRadius: 2, fontWeight: selectedCategory === cat.id ? 800 : 500 }}
              />
            ))}
          </Box>

          {/* Product Catalog Cards Grid */}
          {catalogList.length === 0 ? (
            <Box sx={{ p: 4, textAlign: 'center', bgcolor: 'action.hover', border: '2px dashed', borderColor: 'divider', borderRadius: 3 }}>
              <Avatar sx={{ mx: 'auto', bgcolor: 'primary.main', width: 52, height: 52, mb: 1.5 }}>
                <EmptyIcon />
              </Avatar>
              <Typography variant="subtitle1" fontWeight={800} gutterBottom>
                No Products Found in Inventory Database
              </Typography>
              <Typography variant="body2" color="text.secondary" sx={{ maxWidth: 460, mx: 'auto', mb: 2.5 }}>
                No products in inventory yet. Add stock under Inventory → Products, or bill a custom charge.
              </Typography>
              <Stack direction="row" spacing={2} justifyContent="center">
                <Button
                  variant="outlined"
                  color="secondary"
                  onClick={() => setCustomItemOpen(true)}
                  sx={{ borderRadius: 2.5, textTransform: 'none', fontWeight: 600 }}
                >
                  + Add Custom Item
                </Button>
              </Stack>
            </Box>
          ) : !searchQuery && !selectedCategory ? (
            <Box sx={{ p: 4, textAlign: 'center', bgcolor: 'action.hover', border: '2px dashed', borderColor: 'divider', borderRadius: 3 }}>
              <Avatar sx={{ mx: 'auto', bgcolor: 'primary.main', width: 52, height: 52, mb: 1.5 }}>
                <SearchIcon />
              </Avatar>
              <Typography variant="subtitle1" fontWeight={800} gutterBottom>
                Pick a Category or Search to View Products
              </Typography>
              <Typography variant="body2" color="text.secondary" sx={{ maxWidth: 460, mx: 'auto' }}>
                Select Frames, Lenses, Contact Lenses, or Accessories above, or scan/type a barcode or product name in the search bar.
              </Typography>
            </Box>
          ) : filteredCatalog.length === 0 ? (
            <Box sx={{ p: 4, textAlign: 'center', bgcolor: 'action.hover', border: '2px dashed', borderColor: 'divider', borderRadius: 3 }}>
              <Avatar sx={{ mx: 'auto', bgcolor: 'primary.main', width: 52, height: 52, mb: 1.5 }}>
                <EmptyIcon />
              </Avatar>
              <Typography variant="subtitle1" fontWeight={800} gutterBottom>
                No Matching Products
              </Typography>
              <Typography variant="body2" color="text.secondary" sx={{ maxWidth: 460, mx: 'auto', mb: 2.5 }}>
                {searchQuery ? `No products match "${barcodeInput}".` : 'No products found in this category.'}
              </Typography>
              <Button
                variant="outlined"
                color="secondary"
                onClick={() => setCustomItemOpen(true)}
                sx={{ borderRadius: 2.5, textTransform: 'none', fontWeight: 600 }}
              >
                + Add Custom Item
              </Button>
            </Box>
          ) : (
            <Grid container spacing={2}>
              {filteredCatalog.map(item => (
                <Grid item xs={12} sm={6} md={4} key={item.id}>
                  <Card
                    elevation={0}
                    onClick={() => addToCart(item)}
                    sx={{
                      p: 2,
                      border: '1px solid',
                      borderColor: 'divider',
                      borderRadius: 3,
                      cursor: 'pointer',
                      bgcolor: 'background.paper',
                      transition: 'all 0.2s ease',
                      '&:hover': {
                        borderColor: 'primary.main',
                        boxShadow: '0 4px 16px rgba(37, 99, 235, 0.12)',
                        transform: 'translateY(-2px)'
                      }
                    }}
                  >
                    <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', mb: 1 }}>
                      <Typography variant="h5">{item.image || '👓'}</Typography>
                      <Chip label={item.type || 'Frame'} size="small" color="primary" variant="outlined" sx={{ height: 20, fontSize: '0.65rem', fontWeight: 700 }} />
                    </Box>

                    <Typography variant="subtitle2" fontWeight={800} noWrap>{item.name}</Typography>
                    <Typography variant="caption" color="text.secondary" display="block">
                      {item.brand || 'Generic'} • Stock: {item.stock || 10} Units
                    </Typography>
                    {(() => {
                      const offer = liveOffers.enabled ? offerForProduct(liveOffers.index, item) : null;
                      if (!offer) return null;
                      const left = offerLeft(offer);
                      return (
                        <Stack direction="row" spacing={0.5} alignItems="center" sx={{ mt: 0.75, flexWrap: 'wrap', gap: 0.5 }}>
                          <Chip size="small" color={left > 0 ? 'success' : 'default'} data-offer-badge="pos"
                            label={offerBadgeText(offer, { left: left === Infinity ? undefined : left })}
                            sx={{ height: 20, fontSize: '0.65rem', fontWeight: 900 }} />
                          {left > 0 && (
                            <Button size="small" variant="outlined" color="success"
                              onClick={(e) => { e.stopPropagation(); addToCart(item, offer); }}
                              sx={{ py: 0, px: 1, minWidth: 0, fontSize: '0.65rem', fontWeight: 800 }}>
                              Offer price
                            </Button>
                          )}
                        </Stack>
                      );
                    })()}

                    <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', mt: 1.5 }}>
                      <Typography variant="subtitle1" fontWeight={900} color="primary.main">
                        {formatCurrency(parseFloat(item.price || 0))}
                      </Typography>
                      <IconButton size="small" color="primary" sx={{ bgcolor: 'rgba(37, 99, 235, 0.08)' }}>
                        <AddCartIcon fontSize="small" />
                      </IconButton>
                    </Box>
                  </Card>
                </Grid>
              ))}
            </Grid>
          )}
        </Grid>

        {/* Right 35% Column: Live POS Shopping Cart & Billing */}
        <Grid item xs={12} lg={4.5}>
          <Card elevation={0} sx={{ p: 2.5, border: '1px solid', borderColor: 'divider', borderRadius: 3, position: 'sticky', top: 20, bgcolor: 'background.paper' }}>
            <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', mb: 2 }}>
              <Typography variant="subtitle1" fontWeight={800} sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                <CartIcon color="primary" fontSize="small" /> Live POS Shopping Cart ({cart.length})
              </Typography>
              {cart.length > 0 && (
                <Button size="small" color="error" onClick={() => setCart([])} sx={{ fontSize: '0.75rem', py: 0 }}>
                  Clear Cart
                </Button>
              )}
            </Box>

            <Divider sx={{ mb: 2 }} />

            {/* Cart Items Table */}
            {cart.length === 0 ? (
              <Box sx={{ py: 5, textTransform: 'center', bgcolor: 'action.hover', borderRadius: 2, border: '1px dashed', borderColor: 'divider', mb: 2 }}>
                <Typography variant="body2" color="text.secondary" fontStyle="italic">
                  Cart is currently empty.
                </Typography>
                <Typography variant="caption" color="text.secondary" display="block" sx={{ mt: 0.5 }}>
                  Scan barcode or click items to add to checkout bill.
                </Typography>
              </Box>
            ) : (
              <Stack spacing={1.5} sx={{ maxH: 260, overflowY: 'auto', mb: 2, pr: 0.5 }}>
                {cart.map(item => (
                  <Box 
                    key={item.key} 
                    sx={{ p: 1.5, borderRadius: 2, border: '1px solid', borderColor: 'divider', bgcolor: 'action.hover', display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}
                  >
                    <Box sx={{ minWidth: 0, flexGrow: 1, mr: 1 }}>
                      <Typography variant="subtitle2" fontWeight={800} noWrap>{item.product.name}</Typography>
                      {item.offer && (
                        <Chip size="small" color="success" data-offer-status="on"
                          label={`On Offer: ${item.offer.tag}${item.offer.apply_to_all === false ? ` · ${offerLeft(item.offer)} more left` : ''}`}
                          sx={{ height: 18, fontSize: '0.6rem', fontWeight: 900, mb: 0.3 }} />
                      )}
                      <Typography variant="caption" color="text.secondary" display="block">
                        {currencyPrefix()}{parseFloat(item.product.price || 0)} x {item.qty} = <strong>{currencyPrefix()}{parseFloat(item.product.price || 0) * item.qty}</strong>
                      </Typography>
                    </Box>

                    <Stack direction="row" spacing={0.5} alignItems="center">
                      <IconButton size="small" onClick={() => updateQty(item.key, item.qty - 1)}>
                        <RemoveIcon fontSize="small" />
                      </IconButton>
                      <Typography variant="subtitle2" fontWeight={800} sx={{ px: 0.5 }}>{item.qty}</Typography>
                      <IconButton size="small" onClick={() => updateQty(item.key, item.qty + 1)}>
                        <AddIcon fontSize="small" />
                      </IconButton>
                      <IconButton size="small" color="error" onClick={() => removeFromCart(item.key)}>
                        <DeleteIcon fontSize="small" />
                      </IconButton>
                    </Stack>
                  </Box>
                ))}
              </Stack>
            )}

            {/* Loyalty Points Redemption */}
            {selectedCust && selectedCust.points > 0 && (
              <Box sx={{ mb: 2, p: 1.5, bgcolor: 'rgba(245, 158, 11, 0.08)', borderRadius: 2, border: '1px solid rgba(245, 158, 11, 0.2)' }}>
                <FormControlLabel
                  control={
                    <Switch
                      checked={useLoyaltyPoints}
                      onChange={(e) => setUseLoyaltyPoints(e.target.checked)}
                      color="warning"
                      size="small"
                    />
                  }
                  label={
                    <Typography variant="caption" fontWeight={700}>
                      Redeem Rewards: {selectedCust.points} Points ({currencyPrefix()}{Math.min(selectedCust.points, 200)} Off)
                    </Typography>
                  }
                />
              </Box>
            )}

            {/* Calculations Breakdown */}
            <Box sx={{ p: 2, bgcolor: '#f8fafc', borderRadius: 2.5, border: '1px solid', borderColor: 'divider', mb: 2 }}>
              <Box sx={{ display: 'flex', justifyContent: 'space-between', mb: 1 }}>
                <Typography variant="body2" color="text.secondary">Subtotal:</Typography>
                <Typography variant="body2" fontWeight={700}>{formatCurrency(subtotal)}</Typography>
              </Box>

              {isTaxEnabled && (
              <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', mb: 1 }}>
                <Typography variant="body2" color="text.secondary">{taxLabel}:</Typography>
                <Stack direction="row" spacing={1} alignItems="center">
                  <TextField
                    select
                    size="small"
                    value={taxRatePercent}
                    onChange={(e) => setTaxRatePercent(parseFloat(e.target.value))}
                    sx={{ width: 90, '& .MuiSelect-select': { py: 0.5, fontSize: '0.85rem', fontWeight: 700 } }}
                  >
                    {[...new Set([...taxRateList(taxSlabs), chosenTaxRate])].sort((a, b) => a - b).map((r) => (
                      <MenuItem key={r} value={r}>{r}%</MenuItem>
                    ))}
                  </TextField>
                  <Typography variant="body2" fontWeight={700}>{formatCurrency(taxAmount)}</Typography>
                </Stack>
              </Box>
              )}

              <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', mb: 1 }}>
                <Typography variant="body2" color="text.secondary">Discount ({getCurrencySymbol()}):</Typography>
                <TextField
                  size="small"
                  type="number"
                  value={discountAmount}
                  onChange={(e) => setDiscountAmount(e.target.value)}
                  sx={{ width: 90, '& input': { py: 0.5, px: 1, fontSize: '0.85rem' } }}
                />
              </Box>

              <Divider sx={{ my: 1 }} />

              <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline' }}>
                <Typography variant="subtitle1" fontWeight={800}>Total Payable:</Typography>
                <Typography variant="h4" fontWeight={900} color="primary.main">
                  {formatCurrency(grandTotal)}
                </Typography>
              </Box>
            </Box>

            {/* Split Payment — how the total is actually being paid, across as many modes as
                needed (e.g. part Cash, part UPI). Total Paid / Balance / Change update live. */}
            <Box sx={{ p: 1.5, bgcolor: '#f8fafc', borderRadius: 2.5, border: '1px solid', borderColor: 'divider', mb: 2 }}>
              <Typography variant="caption" fontWeight={800} color="text.secondary" display="block" sx={{ mb: 1 }}>
                PAYMENT METHOD
              </Typography>
              <Grid container spacing={1}>
                <Grid item xs={6}>
                  <TextField
                    fullWidth size="small" label={`Cash (${getCurrencySymbol()})`} type="number" disabled={cashUnpaid}
                    value={cashUnpaid ? '' : multiPay.cash} onChange={(e) => setMultiPay({ ...multiPay, cash: e.target.value })}
                  />
                  <PaymentModeDetails compact method="Cash" cashStatus={cashStatus} onCashStatusChange={setCashStatus} sx={{ mt: 0.5 }} />
                </Grid>
                <Grid item xs={6}>
                  <TextField
                    fullWidth size="small" label={`UPI / GPay (${getCurrencySymbol()})`} type="number"
                    value={multiPay.upi} onChange={(e) => setMultiPay({ ...multiPay, upi: e.target.value })}
                  />
                  {parseFloat(multiPay.upi) > 0 && (
                    <PaymentModeDetails
                      compact method="UPI" required bankAccount={upiBank} onBankAccountChange={(id) => setUpiBank(id || '')}
                      reference={payRefs.upi} onReferenceChange={(v) => setPayRefs(prev => ({ ...prev, upi: v }))} sx={{ mt: 0.5 }}
                    />
                  )}
                </Grid>
                <Grid item xs={6}>
                  <TextField
                    fullWidth size="small" label={`Card (${getCurrencySymbol()})`} type="number"
                    value={multiPay.card} onChange={(e) => setMultiPay({ ...multiPay, card: e.target.value })}
                  />
                  {parseFloat(multiPay.card) > 0 && (
                    <PaymentModeDetails
                      compact method="Card" required bankAccount={cardBank} onBankAccountChange={(id) => setCardBank(id || '')}
                      reference={payRefs.card} onReferenceChange={(v) => setPayRefs(prev => ({ ...prev, card: v }))} sx={{ mt: 0.5 }}
                    />
                  )}
                </Grid>
                <Grid item xs={6}>
                  <TextField
                    fullWidth size="small" label={`Credit (${getCurrencySymbol()})`} type="number"
                    value={multiPay.credit} onChange={(e) => setMultiPay({ ...multiPay, credit: e.target.value })}
                  />
                </Grid>
              </Grid>
              <Button
                size="small"
                disabled={cashUnpaid}
                onClick={() => setMultiPay(prev => ({ ...prev, cash: (balanceDue + cashTaken).toFixed(2) }))}
                sx={{ mt: 1, textTransform: 'none', fontWeight: 700, fontSize: '0.72rem' }}
              >
                Fill remaining balance into Cash
              </Button>
              <Divider sx={{ my: 1 }} />
              <Box sx={{ display: 'flex', justifyContent: 'space-between' }}>
                <Typography variant="caption" fontWeight={800}>Total Paid:</Typography>
                <Typography variant="body2" fontWeight={800} color="success.main">{formatCurrency(totalPaid)}</Typography>
              </Box>
              {changeDue > 0 ? (
                <Box sx={{ display: 'flex', justifyContent: 'space-between' }}>
                  <Typography variant="caption" fontWeight={800} color="success.main">Change Due:</Typography>
                  <Typography variant="body2" fontWeight={800} color="success.main">{formatCurrency(changeDue)}</Typography>
                </Box>
              ) : balanceDue > 0 ? (
                <Box sx={{ display: 'flex', justifyContent: 'space-between' }}>
                  <Typography variant="caption" fontWeight={800} color="error.main">Balance Due:</Typography>
                  <Typography variant="body2" fontWeight={800} color="error.main">{formatCurrency(balanceDue)}</Typography>
                </Box>
              ) : null}
            </Box>

            {/* Primary Action Button */}
            <Button
              disabled={cart.length === 0}
              variant="contained"
              color="primary"
              fullWidth
              size="large"
              startIcon={<PrintIcon />}
              onClick={async () => {
                // Every bill needs a customer name: the selected patient's, or a walk-in's typed in
                // the patient dialog. (The backend refuses a bill without one.)
                const billName = (selectedCust ? String(selectedCust.name || '') : walkInName).trim();
                if (!isRealCustomerName(billName)) {
                  notify("Customer name is required — select the patient or enter the walk-in customer's name before billing.");
                  setCustomerDialogOpen(true);
                  return;
                }
                // Nothing typed in the pay boxes = paid in full in cash at the counter (Quick Pay),
                // unless Cash is marked Unpaid. Change handed back isn't money the shop keeps: it
                // comes out of Cash first, then UPI, then Card, so the split never exceeds the bill.
                const nothingTyped = ['cash', 'upi', 'card', 'credit'].every(k => !(parseFloat(multiPay[k]) > 0));
                const splits = nothingTyped
                  ? { cash: cashUnpaid ? 0 : grandTotal, upi: 0, card: 0 }
                  : { cash: cashTaken, upi: parseFloat(multiPay.upi) || 0, card: parseFloat(multiPay.card) || 0 };
                let excess = Math.max(0, splits.cash + splits.upi + splits.card - grandTotal);
                ['cash', 'upi', 'card'].forEach(k => {
                  const back = Math.min(excess, splits[k]);
                  splits[k] = Math.round((splits[k] - back) * 100) / 100;
                  excess -= back;
                });
                const paidNow = Math.round((splits.cash + splits.upi + splits.card) * 100) / 100;
                // UPI / Card money must say which bank account it was deposited into.
                const unbanked = [['upi', upiBank, 'UPI / GPay'], ['card', cardBank, 'Card']]
                  .find(([k, bank]) => splits[k] > 0 && !bank);
                if (unbanked) {
                  notify(`Select the bank account for the ${unbanked[2]} payment before billing.`, 'error');
                  return;
                }

                // A real UUID from /api/sales/customers/ can be used as the Invoice.customer FK
                // directly; a legacy localStorage-only id (e.g. "P-1003") can't, so such a sale is
                // made out by name only (customer_name) — Invoice.customer is nullable for this.
                const isBackendId = (id) => typeof id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
                const customerId = selectedCust && isBackendId(selectedCust.id) ? selectedCust.id : null;

                let backendInvoiceId = null;
                let invNo = `INV-${Math.floor(100000 + Math.random() * 900000)}`;
                try {
                  const res = await axios.post('/api/sales/invoices/', {
                    customer: customerId,
                    customer_name: billName,
                    invoice_date: new Date().toISOString().split('T')[0],
                    // The backend re-derives this from paid_amount vs net_amount.
                    status: paidNow >= grandTotal ? 'PAID' : 'PARTIAL',
                    total_amount: subtotal,
                    tax_amount: taxAmount,
                    discount_amount: totalDiscount,
                    net_amount: grandTotal,
                    paid_amount: paidNow,
                    payment_method: nothingTyped && !cashUnpaid ? 'Cash' : paymentMethod,
                    // One BILLING receipt per mode (server-side), each posted to its own account —
                    // UPI / Card to the bank picked above.
                    payment_splits: splits,
                    payment_banks: {
                      upi: splits.upi > 0 ? (upiBank || null) : null,
                      card: splits.card > 0 ? (cardBank || null) : null,
                    },
                    payment_references: {
                      upi: splits.upi > 0 ? payRefs.upi.trim() : '',
                      card: splits.card > 0 ? payRefs.card.trim() : '',
                    },
                    items: cart.map(i => ({
                      product: i.product.id,
                      // Re-link codes if the id is from an out-of-date picker copy (server side).
                      barcode: i.product.barcode || '',
                      sku: i.product.sku || '',
                      description: i.product.name,
                      quantity: i.qty,
                      unit_price: i.product.price,
                      tax_rate: taxRatePercent,
                      tax_amount: parseFloat(i.product.price || 0) * i.qty * (taxRatePercent / 100),
                      subtotal: parseFloat(i.product.price || 0) * i.qty,
                      // Units sold on a running offer take from its offer quantity.
                      pricing_offer: i.offer?.id || null,
                    }))
                  });
                  backendInvoiceId = res.data.id;
                  invNo = res.data.invoice_number || invNo;

                  // Stock deduction + the accounting journal entry both happen server-side
                  // (InvoiceViewSet.perform_create) — no separate calls needed here.
                  window.dispatchEvent(new Event('optical_stock_updated'));
                  window.dispatchEvent(new Event('optical_accounts_updated'));
                } catch (e) {
                  // Not saved — keep the cart so it can be retried, rather than printing a receipt
                  // for a sale that would only exist in this browser.
                  console.warn('POS sale did not save to the database:', e);
                  notify(`Sale NOT saved — ${apiErrorMessage(e)}${isLensHoldError(e?.response?.data?.code)
                    ? ' Make it in Sales → New Sale as a Customer Order.' : ''}`);
                  // Out-of-date product in the cart: reload the list so it can be re-picked.
                  if (e?.response?.data?.code === 'unknown_product') window.dispatchEvent(new Event('optical_stock_updated'));
                  return;
                }

                // Local cache mirror — lets the Dashboard/Orders tabs show the sale immediately.
                try {
                  const salesInvoices = JSON.parse(localStorage.getItem('optical_sales_invoices') || '[]');
                  const newInv = {
                    id: backendInvoiceId || invNo,
                    invoiceNumber: invNo,
                    customerName: billName,
                    phone: selectedCust ? selectedCust.phone : '',
                    date: new Date().toISOString().split('T')[0],
                    subtotal,
                    taxRatePercent,
                    totalTax: taxAmount,
                    discount: totalDiscount,
                    total: grandTotal,
                    paidAmount: paidNow,
                    balanceDue: Math.max(0, grandTotal - paidNow),
                    changeDue,
                    paymentMethod: paymentMethod,
                    multiPay,
                    status: paidNow >= grandTotal ? 'Paid' : 'Partial',
                    items: cart.map(i => ({ name: i.product.name, brand: i.product.brand, qty: i.qty, price: i.product.price, taxPercent: taxRatePercent }))
                  };
                  localStorage.setItem('optical_sales_invoices', JSON.stringify([newInv, ...salesInvoices]));

                  const payments = JSON.parse(localStorage.getItem('optical_payments') || '[]');
                  const newPay = {
                    id: `PAY-${invNo}`,
                    receiptId: `REC-${invNo}`,
                    customerName: billName,
                    date: new Date().toISOString().split('T')[0],
                    method: paymentMethod,
                    amount: paidNow,
                    status: 'Completed'
                  };
                  localStorage.setItem('optical_payments', JSON.stringify([newPay, ...payments]));
                } catch (e) {}

                const lines = summarizeLines(cart.map(i => ({ name: i.product.name, category: i.product.type || i.product.category })));
                onCheckoutComplete?.({
                  id: backendInvoiceId || invNo,
                  invoiceNumber: invNo,
                  date: new Date().toISOString().split('T')[0],
                  customer: billName,
                  customerName: billName,
                  phone: selectedCust ? selectedCust.phone : '',
                  customerAge: selectedCust?.age,
                  customerGender: selectedCust?.gender,
                  customerAddress: selectedCust?.address,
                  items: cart.map(i => ({ name: i.product.name, brand: i.product.brand, qty: i.qty, price: i.product.price, taxPercent: taxRatePercent, total: parseFloat(i.product.price || 0) * i.qty })),
                  subtotal,
                  taxRatePercent,
                  totalTax: taxAmount,
                  discount: totalDiscount,
                  total: grandTotal,
                  netTotal: grandTotal,
                  multiPay,
                  paymentMode: paymentMethod,
                  paidAmount: paidNow,
                  frame: lines.frame,
                  lens: lines.lens
                });
                setCart([]);
                setWalkInName('');
                setMultiPay({ cash: '', upi: '', card: '', credit: '' });
                setUpiBank('');
                setCardBank('');
                setPayRefs({ upi: '', card: '' });
                setCashStatus(CASH_PAID);
                setDiscountAmount(0);
              }}
              sx={{ borderRadius: 2.5, py: 1.5, fontWeight: 800, textTransform: 'none', fontSize: '1rem' }}
            >
              Quick Pay & Print Receipt
            </Button>
          </Card>
        </Grid>
      </Grid>

      {/* Customer Selection Modal */}
      <Dialog open={customerDialogOpen} onClose={() => setCustomerDialogOpen(false)} maxWidth="xs" fullWidth PaperProps={{ sx: { borderRadius: 3 } }}>
        <DialogTitle sx={{ fontWeight: 800 }}>Select Patient for POS Billing</DialogTitle>
        <DialogContent>
          <TextField
            fullWidth
            placeholder="Search patient name, phone, or ID..."
            value={customerSearchQuery}
            onChange={(e) => setCustomerSearchQuery(e.target.value)}
            size="small"
            sx={{ my: 1 }}
            autoFocus
          />
          <Stack spacing={1} sx={{ maxHeight: 300, overflowY: 'auto', mt: 1 }}>
            {allCustomersList
              .filter(c => {
                if (!c) return false;
                const q = (customerSearchQuery || '').toLowerCase().trim();
                if (!q) return true;

                const cName = String(c.name || c.patient_name || '').toLowerCase();
                const cPhone = String(c.phone || c.mobile || '').toLowerCase();
                const cId = String(c.id || c.patient_id || '').toLowerCase();

                return cName.includes(q) || cPhone.includes(q) || cId.includes(q);
              })
              .map(cust => (
                <Card 
                  key={cust.id || cust.phone}
                  onClick={() => { setSelectedCustomerId(cust.id); setWalkInName(''); setCustomerDialogOpen(false); }}
                  sx={{ 
                    p: 1.5, 
                    cursor: 'pointer', 
                    border: '1px solid', 
                    borderColor: selectedCustomerId === cust.id ? 'primary.main' : 'divider',
                    bgcolor: selectedCustomerId === cust.id ? '#eff6ff' : '#ffffff',
                    transition: 'all 0.2s ease',
                    '&:hover': { bgcolor: '#f1f5f9', transform: 'translateY(-1px)' } 
                  }}
                >
                  <Typography variant="subtitle2" fontWeight={800} color="primary.main">{cust.name}</Typography>
                  <Typography variant="caption" display="block" color="text.secondary">
                    📞 {cust.phone || 'No Phone'} • 🆔 {cust.id}
                  </Typography>
                </Card>
              ))}
            {allCustomersList.filter(c => {
              if (!c) return false;
              const q = (customerSearchQuery || '').toLowerCase().trim();
              if (!q) return true;
              return String(c.name || '').toLowerCase().includes(q) || String(c.phone || '').toLowerCase().includes(q) || String(c.id || '').toLowerCase().includes(q);
            }).length === 0 && (
              <Box sx={{ p: 2, textAlign: 'center' }}>
                <Typography variant="body2" color="text.secondary">No matching patient found for "{customerSearchQuery}"</Typography>
              </Box>
            )}
          </Stack>
          <Divider sx={{ my: 2 }}>or</Divider>
          <TextField
            fullWidth size="small" label="Walk-in customer name"
            placeholder="Bill a customer without a patient record"
            value={walkInName}
            onChange={(e) => {
              setWalkInName(e.target.value);
              if (e.target.value.trim()) setSelectedCustomerId('');
            }}
            onKeyDown={(e) => { if (e.key === 'Enter' && walkInName.trim()) setCustomerDialogOpen(false); }}
          />
        </DialogContent>
        <DialogActions sx={{ p: 2 }}>
          <Button onClick={() => setCustomerDialogOpen(false)} variant="outlined">Done</Button>
        </DialogActions>
      </Dialog>

      {/* Custom Item Entry Dialog */}
      <Dialog open={customItemOpen} onClose={() => setCustomItemOpen(false)} maxWidth="xs" fullWidth PaperProps={{ sx: { borderRadius: 3 } }}>
        <DialogTitle sx={{ fontWeight: 800 }}>Add Quick Custom Charge</DialogTitle>
        <DialogContent>
          <Box component="form" onSubmit={handleAddCustomItem} sx={{ mt: 1 }}>
            <Stack spacing={2}>
              <TextField required label="Item / Service Name" placeholder="e.g. Frame Repair, Lens Tinting" value={customItem.name} onChange={(e) => setCustomItem({ ...customItem, name: e.target.value })} size="small" />
              <TextField required label={`Price (${getCurrencySymbol()})`} type="number" value={customItem.price} onChange={(e) => setCustomItem({ ...customItem, price: e.target.value })} size="small" />
              <TextField select label="Category" value={customItem.type} onChange={(e) => setCustomItem({ ...customItem, type: e.target.value })} size="small">
                <MenuItem value="Frame">Frame</MenuItem>
                <MenuItem value="Lens">Lens</MenuItem>
                <MenuItem value="Accessory">Accessory</MenuItem>
                <MenuItem value="Repair Service">Repair Service</MenuItem>
              </TextField>
            </Stack>
            <Box sx={{ mt: 3, display: 'flex', justifyContent: 'flex-end', gap: 1 }}>
              <Button onClick={() => setCustomItemOpen(false)}>Cancel</Button>
              <Button type="submit" variant="contained" color="primary">Add to Bill</Button>
            </Box>
          </Box>
        </DialogContent>
      </Dialog>

      {/* QR Camera Scanner Dialog */}
      <Dialog open={qrModalOpen} onClose={() => setQrModalOpen(false)} maxWidth="xs" fullWidth PaperProps={{ sx: { borderRadius: 3 } }}>
        <DialogTitle sx={{ fontWeight: 800 }}>Camera QR / Barcode Scanner</DialogTitle>
        <DialogContent sx={{ textAlign: 'center', py: 4 }}>
          <Avatar sx={{ mx: 'auto', bgcolor: 'primary.main', width: 64, height: 64, mb: 2 }}>
            <CameraIcon fontSize="large" />
          </Avatar>
          <Typography variant="subtitle2" fontWeight={800}>Camera Scanner Initialized</Typography>
          <Typography variant="caption" color="text.secondary" display="block" sx={{ mt: 0.5 }}>
            Align optical frame barcode tag or lens QR code within view.
          </Typography>
        </DialogContent>
        <DialogActions sx={{ p: 2 }}>
          <Button onClick={() => setQrModalOpen(false)} variant="contained">Close</Button>
        </DialogActions>
      </Dialog>
    </Box>
  );
}
