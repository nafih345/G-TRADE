import React, { useState, useEffect, useMemo, startTransition } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useDebounce } from '../hooks/useDebounce';
import {
  Box, Card, CardContent, Typography, Button, Tab, Tabs,
  Table, TableBody, TableCell, TableContainer, TablePagination,
  TableHead, TableRow, Paper, Chip, TextField,
  MenuItem, Stack, IconButton, Checkbox
} from '@mui/material';
import {
  Add as AddIcon,
  QrCode as BarcodeIcon,
  Search as SearchIcon,
  SwapHoriz as TransferIcon,
  Tune as AdjustIcon,
  Delete as DeleteIcon,
  Edit as EditIcon,
  AutoAwesome as SparkleIcon,
  LibraryAdd as MultiItemsIcon,
  AccountTree as VariantsIcon,
  UploadFile as ImportIcon
} from '@mui/icons-material';
import axios from 'axios';
import { getMasterSnapshot, loadMaster } from '../utils/masterDataCache';
import CategoryManagementView from '../components/inventory/CategoryManagementView';
import BrandManagementView from '../components/inventory/BrandManagementView';
import HSNMasterManager from '../components/inventory/hsn/HSNMasterManager';
import LensManagementView from '../components/inventory/LensManagementView';
import ConfirmActionDialog from '../components/common/ConfirmActionDialog';
import BarcodePrintDialog from '../components/inventory/BarcodePrintDialog';
import BarcodeManageDialog from '../components/inventory/BarcodeManageDialog';
import ProductMasterDialog from '../components/inventory/ProductMasterDialog';
import { ensureEditAccess } from '../utils/editPermissions';
import ProductVariantMaster from '../components/inventory/variants/ProductVariantMaster';
import VariantImportDialog from '../components/inventory/variants/VariantImportDialog';
import { reconcileLocalInventory } from '../utils/inventoryCache';
import { useCanViewCost } from '../utils/costVisibility';
import { formatCurrency } from '../utils/localeFormat.js';
import { useTaxSettings } from '../context/SettingsContext';

const isBackendId = (v) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(v || ''));

const initialProducts = [];

const opticalCategories = [
  'Frames', 'Prescription Lenses', 'Sunglasses', 'Contact Lenses',
  'Reading Glasses', 'Accessories', 'Lens Solutions', 'Cleaning Kits',
  'Cases', 'Eye Drops'
];

const opticalBrands = [
  'RayBan', 'Oakley', 'Essilor', 'Zeiss', 'Hoya', 'Crizal',
  'Kodak', 'Bausch + Lomb', 'Johnson & Johnson'
];

export default function Products() {
  const { isTaxEnabled, taxLabel } = useTaxSettings();
  const viewCost = useCanViewCost();
  const [products, setProducts] = useState(initialProducts);
  const [currentTab, setCurrentTab] = useState(0);
  const location = useLocation();
  const navigate = useNavigate();

  useEffect(() => {
    const path = (location.pathname || '').toLowerCase();
    if (path.includes('categories')) {
      setCurrentTab(1);
    } else if (path.includes('brands')) {
      setCurrentTab(2);
    } else if (path.includes('lenses') || path.includes('lens')) {
      setCurrentTab(3);
    } else if (path.includes('hsn')) {
      setCurrentTab(4);
    } else {
      setCurrentTab(0);
    }
  }, [location.pathname]);

  const handleTabChange = (event, newValue) => {
    setCurrentTab(newValue);
    if (newValue === 1) navigate('/inventory/categories');
    else if (newValue === 2) navigate('/inventory/brands');
    else if (newValue === 3) navigate('/inventory/lenses');
    else if (newValue === 4) navigate('/inventory/hsn');
    else navigate('/inventory/products');
  };
  const [open, setOpen] = useState(false);
  const [adjustOpen, setAdjustOpen] = useState(false);
  const [barcodePrintOpen, setBarcodePrintOpen] = useState(false);
  const [barcodePrintTargets, setBarcodePrintTargets] = useState([]);
  const [selectedProductIds, setSelectedProductIds] = useState(new Set());
  const [manageBarcodeOpen, setManageBarcodeOpen] = useState(false);
  const [manageBarcodeProduct, setManageBarcodeProduct] = useState(null);
  const [bulkGenerating, setBulkGenerating] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [categoryFilter, setCategoryFilter] = useState('All');
  
  const [addProductCategory, setAddProductCategory] = useState('Frames');
  const [editProduct, setEditProduct] = useState(null);
  // Add Multiple Items / Manage Variants (shared Product Variant Master)
  const [variantMaster, setVariantMaster] = useState({ open: false, productId: null, importGroup: null });
  const [importOpen, setImportOpen] = useState(false);

  const [adjustStock, setAdjustStock] = useState({ id: '', name: '', current: 0, change: 0, reason: 'Manual audit' });
  const [dbSuppliers, setDbSuppliers] = useState([]);
  const [confirmDialog, setConfirmDialog] = useState({
    open: false, title: '', message: '', type: 'danger', confirmText: 'Confirm', onConfirm: null
  });

  // Sync Registered Suppliers from Purchases Module / API
  useEffect(() => {
    const readLocalSuppliers = () => {
      let suppList = [];
      try {
        const local = JSON.parse(localStorage.getItem('optical_suppliers') || '[]');
        const localDB = JSON.parse(localStorage.getItem('optical_suppliers_db') || '[]');
        const localNames = localDB.map(s => s.name || s.company_name || s.company).filter(Boolean);
        suppList = [...local, ...localNames];
      } catch (e) {}
      return suppList;
    };

    // Paint instantly from whatever supplier names are already cached locally.
    const cachedNames = (getMasterSnapshot('suppliers') || []).map(s => s.name).filter(Boolean);
    const localSuppList = [...readLocalSuppliers(), ...cachedNames];
    if (localSuppList.length) setDbSuppliers(Array.from(new Set(localSuppList)).filter(Boolean));

    const fetchRegisteredSuppliers = async () => {
      let suppList = readLocalSuppliers();

      try {
        const raw = await loadMaster('suppliers');
        if (Array.isArray(raw)) {
          const apiNames = raw.map(s => s.name || s.company_name || s.company).filter(Boolean);
          suppList = [...suppList, ...apiNames];
        }
      } catch (e) {}

      setDbSuppliers(Array.from(new Set(suppList)).filter(Boolean));
    };
    fetchRegisteredSuppliers();
    window.addEventListener('optical_suppliers_updated', fetchRegisteredSuppliers);
    return () => window.removeEventListener('optical_suppliers_updated', fetchRegisteredSuppliers);
  }, [open]);

  // Fetch Inventory Products from Sales/Products Database & Local Storage
  useEffect(() => {
    const dedupeProducts = (list) => Array.from(new Map(list.map(item => [item.code || item.barcode || item.name, item])).values());

    // Paint instantly from whatever is already cached locally before waiting on the backend.
    try {
      const localSeed = JSON.parse(localStorage.getItem('optical_inventory_items') || '[]');
      if (localSeed.length) setProducts(dedupeProducts(localSeed));
    } catch (e) {}

    const fetchInventoryProducts = async () => {
      let itemsList = [];
      try {
        const local = JSON.parse(localStorage.getItem('optical_inventory_items') || '[]');
        itemsList = [...local];
      } catch (e) {}

      try {
        const res = await axios.get('/api/products/items/');
        if (res.data && Array.isArray(res.data)) {
          // The server answered: its list is the truth. Cached rows it doesn't have go (from the
          // table and the cache), and cached stock takes the server's figure.
          itemsList = reconcileLocalInventory(res.data) || [];
          const formatted = res.data.map(p => ({
            id: String(p.id),
            code: p.sku || p.code || `PROD-${p.id}`,
            barcode: p.barcode || '',
            secondaryBarcode: p.secondary_barcode || '',
            name: p.name || 'Unnamed Item',
            brand: p.brand || 'Generic',
            supplier: p.supplier || '',
            category: p.category || 'Frames',
            frameType: p.frameType || 'Full Rim',
            lensType: p.lensType || 'N/A',
            color: p.colour || p.color || '',
            colour: p.colour || p.color || '',
            material: p.material || 'Metal',
            gender: p.gender || 'Unisex',
            size: p.size || '',
            product_code: p.product_code || p.sku || p.code || '',
            purchasePrice: parseFloat(p.cost_price || p.purchasePrice || 0),
            sellingPrice: parseFloat(p.price || p.sellingPrice || 0),
            mrp: p.mrp ?? null,
            wholesaleRate: p.wholesale_sale_price ?? null,
            gst: p.gst || '18%',
            stock: parseInt(p.stock || p.quantity || 0),
            rack: p.rack || 'A1',
            shelf: p.shelf || 'S1',
            warehouse: p.warehouse || 'Main',
            status: p.is_active === false ? 'Inactive' : 'Active',
            variantGroup: p.variant_group || null,
            minimumStock: p.minimum_stock ?? null,
            // Lens selling-unit settings etc. — the edit dialog reads and keeps them.
            extra_data: p.extra_data || {}
          }));
          itemsList = [...itemsList, ...formatted];
        }
      } catch (err) {}

      // Deduplicate by SKU or Name
      setProducts(dedupeProducts(itemsList));
    };

    fetchInventoryProducts();

    window.addEventListener('optical_stock_updated', fetchInventoryProducts);
    return () => window.removeEventListener('optical_stock_updated', fetchInventoryProducts);
  }, []);

  const handleOpen = () => {
    setEditProduct(null);
    setAddProductCategory('Frames');
    setOpen(true);
  };
  const handleOpenEdit = async (product) => {
    // Direct Edit 'inventory' OFF: the product opens for editing only once an admin approved an
    // edit request for it (utils/editPermissions.js).
    const ok = await ensureEditAccess({
      module: 'inventory', recordId: String(product?.id || ''),
      recordRef: [product?.name, product?.sku].filter(Boolean).join(' · '),
    });
    if (!ok) return;
    setEditProduct(product);
    setAddProductCategory(product.category || 'Frames');
    setOpen(true);
  };
  const handleClose = () => {
    setOpen(false);
    setEditProduct(null);
  };

  const handleProductCreated = (record) => {
    if (record) {
      setProducts(prev => {
        const withoutDupe = prev.filter(p =>
          String(p.id) !== String(record.id) &&
          (!record.code || String(p.code) !== String(record.code))
        );
        return [record, ...withoutDupe];
      });
    }
    window.dispatchEvent(new Event('optical_stock_updated'));
  };

  const handleOpenBarcode = (product) => {
    setManageBarcodeProduct(product);
    setManageBarcodeOpen(true);
  };

  const handleBulkPrintBarcodes = () => {
    const targets = filteredProducts.filter(p => selectedProductIds.has(p.id));
    setBarcodePrintTargets(targets);
    setBarcodePrintOpen(true);
  };

  const handleBulkGenerateBarcodes = async () => {
    const targetIds = filteredProducts.filter(p => selectedProductIds.has(p.id) && !p.barcode).map(p => p.id);
    if (targetIds.length === 0) {
      alert('All selected products already have a barcode.');
      return;
    }
    setBulkGenerating(true);
    try {
      const res = await axios.post('/api/products/items/generate_missing_barcodes/', { product_ids: targetIds });
      const byId = new Map((res.data.products || []).map(p => [String(p.id), p.barcode]));
      setProducts(prev => prev.map(p => byId.has(p.id) ? { ...p, barcode: byId.get(p.id) } : p));
      alert(`Generated barcodes for ${res.data.generated} product(s).`);
    } catch (e) {
      alert('Could not generate barcodes. Please try again.');
    } finally {
      setBulkGenerating(false);
    }
  };

  const handleProductBarcodeUpdated = (productId, newBarcode) => {
    setProducts(prev => prev.map(p => p.id === productId ? { ...p, barcode: newBarcode } : p));
    try {
      const local = JSON.parse(localStorage.getItem('optical_inventory_items') || '[]');
      const localUpdated = local.map(p => p.id === productId ? { ...p, barcode: newBarcode } : p);
      localStorage.setItem('optical_inventory_items', JSON.stringify(localUpdated));
    } catch (e) {}
  };

  const toggleSelectProduct = (id) => {
    setSelectedProductIds(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  };

  const toggleSelectAllVisible = (checked) => {
    setSelectedProductIds(checked ? new Set(filteredProducts.map(p => p.id)) : new Set());
  };

  const handleOpenAdjustment = (product) => {
    setAdjustStock({ id: product.id, name: product.name, current: product.stock, change: 0, reason: 'Manual audit' });
    setAdjustOpen(true);
  };

  const handleSaveAdjustment = () => {
    setProducts(products.map(p => {
      if (p.id === adjustStock.id) {
        return { ...p, stock: Math.max(0, p.stock + parseInt(adjustStock.change || 0)) };
      }
      return p;
    }));
    setAdjustOpen(false);
  };

  const handleDeleteProduct = (product) => {
    setConfirmDialog({
      open: true,
      title: "Delete Inventory Product",
      message: `Are you sure you want to permanently delete product '${product.name}' (${product.code}) from database?`,
      type: 'danger',
      confirmText: "Delete Product",
      onConfirm: async () => {
        try {
          if (product.id) {
            await axios.delete(`/api/products/items/${product.id}/`);
          }
        } catch (e) {
          console.warn("API product delete notice:", e);
        }

        const local = JSON.parse(localStorage.getItem('optical_inventory_items') || '[]');
        const cleaned = local.filter(p => String(p.id) !== String(product.id) && String(p.code) !== String(product.code));
        localStorage.setItem('optical_inventory_items', JSON.stringify(cleaned));
        setProducts(prev => prev.filter(p => String(p.id) !== String(product.id) && String(p.code) !== String(product.code)));
        window.dispatchEvent(new Event('optical_stock_updated'));
      }
    });
  };

  const handleOpenFastLens = () => {
    setEditProduct(null);
    setAddProductCategory('Prescription Lenses');
    setOpen(true);
  };

  const handleClearEntireDatabase = () => {
    setConfirmDialog({
      open: true,
      title: "Clear Entire Project Database",
      message: "⚠️ ARE YOU SURE? This will permanently wipe ALL products, sales invoices, eye tests, purchase orders, suppliers, accounts, chart of accounts, and stock records across the entire project!",
      type: 'danger',
      confirmText: "Wipe Entire Database",
      onConfirm: async () => {
        try {
          await axios.delete('/api/products/items/clear-all/');
        } catch (e) {
          try {
            await axios.post('/api/products/items/clear-all/');
          } catch (err) {
            console.warn("Clear database API notice:", err);
          }
        }
        try {
          localStorage.removeItem('optical_inventory_items');
          localStorage.removeItem('optical_sales_invoices');
          localStorage.removeItem('optical_purchase_orders');
          localStorage.removeItem('optical_suppliers');
          localStorage.removeItem('optical_suppliers_db');
          localStorage.removeItem('optical_eye_tests');
          localStorage.removeItem('optical_customers');
        } catch (e) {}
        setProducts([]);
        window.dispatchEvent(new Event('optical_stock_updated'));
        window.dispatchEvent(new Event('optical_suppliers_updated'));
        alert("Entire project database cleared successfully!");
      }
    });
  };

  const debouncedSearchQuery = useDebounce(searchQuery, 150);

  const filteredProducts = useMemo(() => {
    const searchLower = (debouncedSearchQuery || '').toLowerCase().trim();
    return products.filter(product => {
      const matchesSearch = !searchLower ||
                            (product.name && product.name.toLowerCase().includes(searchLower)) ||
                            (product.code && product.code.toLowerCase().includes(searchLower)) ||
                            (product.barcode && product.barcode.toLowerCase().includes(searchLower)) ||
                            (product.brand && product.brand.toLowerCase().includes(searchLower));
      if (!matchesSearch) return false;
      if (categoryFilter === 'All') return true;

      const pCat = String(product.category || product.category_name || '').trim().toLowerCase();
      const filterCat = String(categoryFilter).trim().toLowerCase();

      if (pCat === filterCat) return true;

      // Category alias matching
      if (filterCat === 'frames' && (pCat.includes('frame') || pCat.includes('spectacle'))) return true;
      if (filterCat === 'prescription lenses' && (pCat.includes('lens') || pCat.includes('lenses') || pCat.includes('ophthalmic'))) return true;
      if (filterCat === 'sunglasses' && pCat.includes('sunglass')) return true;
      if (filterCat === 'contact lenses' && pCat.includes('contact')) return true;
      if (filterCat === 'reading glasses' && (pCat.includes('reading') || pCat.includes('reader'))) return true;
      if (filterCat === 'accessories' && pCat.includes('accessori')) return true;
      if (filterCat === 'lens solutions' && pCat.includes('solution')) return true;
      if (filterCat === 'cleaning kits' && (pCat.includes('clean') || pCat.includes('kit'))) return true;
      if (filterCat === 'cases' && pCat.includes('case')) return true;
      if (filterCat === 'eye drops' && pCat.includes('drop')) return true;

      // Name fallback matching if product category was not explicitly assigned
      const pName = String(product.name || '').toLowerCase();
      if (filterCat === 'sunglasses' && pName.includes('sunglass')) return true;
      if (filterCat === 'prescription lenses' && (pName.includes('lens') || pName.includes('crizal') || pName.includes('essilor') || pName.includes('hoya') || pName.includes('zeiss') || pName.includes('kodak') || pName.includes('progressive') || pName.includes('bifocal') || pName.includes('single vision'))) return true;
      if (filterCat === 'contact lenses' && pName.includes('contact')) return true;
      if (filterCat === 'cases' && pName.includes('case')) return true;
      if (filterCat === 'eye drops' && pName.includes('drop')) return true;
      if (filterCat === 'cleaning kits' && (pName.includes('clean') || pName.includes('kit'))) return true;
      if (filterCat === 'lens solutions' && pName.includes('solution')) return true;
      if (filterCat === 'reading glasses' && (pName.includes('reading') || pName.includes('reader'))) return true;

      return false;
    });
  }, [products, debouncedSearchQuery, categoryFilter]);

  // Search and filters run over the whole catalogue, but only one page of rows is rendered. Every
  // row mounts ~40 MUI components (checkbox, chips, five icon buttons), so a 3,000-product catalogue
  // meant ~120k components in one render — the tab froze for many seconds or hung outright.
  const [page, setPage] = useState(0);
  const [rowsPerPage, setRowsPerPage] = useState(100);
  useEffect(() => { setPage(0); }, [debouncedSearchQuery, categoryFilter]);
  const lastPage = Math.max(0, Math.ceil(filteredProducts.length / rowsPerPage) - 1);
  const currentPage = Math.min(page, lastPage);
  const pagedProducts = useMemo(
    () => filteredProducts.slice(currentPage * rowsPerPage, (currentPage + 1) * rowsPerPage),
    [filteredProducts, currentPage, rowsPerPage],
  );

  return (
    <Box sx={{ p: 4 }}>
      {/* Header section */}
      <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', mb: 3 }}>
        <Box>
          <Typography variant="h4" sx={{ fontWeight: 800 }}>Optical Inventory Catalog</Typography>
          <Typography variant="body2" color="text.secondary">Manage frames, ophthalmic lenses, sunglasses, contact lenses, and diagnostics</Typography>
        </Box>
        
        <Box sx={{ display: 'flex', gap: 1 }}>
          {selectedProductIds.size > 0 && (
            <>
              <Button
                variant="outlined"
                startIcon={<SparkleIcon />}
                onClick={handleBulkGenerateBarcodes}
                disabled={bulkGenerating}
                sx={{ fontWeight: 800 }}
              >
                {bulkGenerating ? 'Generating...' : 'Generate Missing Barcodes'}
              </Button>
              <Button
                variant="contained"
                startIcon={<BarcodeIcon />}
                onClick={handleBulkPrintBarcodes}
                sx={{ backgroundColor: '#7c3aed', '&:hover': { backgroundColor: '#6d28d9' }, fontWeight: 800 }}
              >
                Bulk Print Barcodes ({selectedProductIds.size})
              </Button>
            </>
          )}
          <Button variant="outlined" color="error" startIcon={<DeleteIcon />} onClick={handleClearEntireDatabase} sx={{ fontWeight: 800 }}>
            Clear Database
          </Button>
          <Button variant="outlined" startIcon={<AdjustIcon />} onClick={() => setAdjustOpen(true)}>
            Stock Adjust
          </Button>
          <Button 
            variant="contained" startIcon={<AddIcon />}
            onClick={handleOpenFastLens} 
            sx={{ backgroundColor: '#059669', '&:hover': { backgroundColor: '#047857' }, fontWeight: 800 }}
          >
            🔬 + Fast Lens Creator
          </Button>
          <Button variant="outlined" startIcon={<ImportIcon />} onClick={() => setImportOpen(true)} sx={{ fontWeight: 800 }}>
            Import from Excel
          </Button>
          <Button variant="outlined" startIcon={<MultiItemsIcon />} onClick={() => startTransition(() => setVariantMaster({ open: true, productId: null, importGroup: null }))} sx={{ fontWeight: 800 }}>
            Add Multiple Items
          </Button>
          <Button variant="contained" startIcon={<AddIcon />} onClick={handleOpen} sx={{ backgroundColor: '#2563EB', fontWeight: 800 }}>
            Add New Product
          </Button>
        </Box>
      </Box>

      {/* Tabs */}
      <Tabs value={currentTab} onChange={handleTabChange} variant="scrollable" scrollButtons="auto" allowScrollButtonsMobile sx={{ mb: 3 }}>
        <Tab label="Products List" sx={{ fontWeight: 600 }} />
        <Tab label="Categories" sx={{ fontWeight: 600 }} />
        <Tab label="Brands Management" sx={{ fontWeight: 600 }} />
        <Tab label="🔬 Lens Options & Catalog Matrix" sx={{ fontWeight: 800, color: '#2563eb' }} />
        <Tab label="HSN Master" sx={{ fontWeight: 600 }} data-testid="products-hsn-tab" />
      </Tabs>

      {currentTab === 0 && (
          <Stack spacing={2}>
            {/* Search & Category Filter */}
            <Card variant="outlined" sx={{ p: 2, borderRadius: 3 }}>
              <Stack direction={{ xs: 'column', sm: 'row' }} spacing={2} alignItems="center">
                <TextField 
                  fullWidth 
                  size="small" 
                  placeholder="Search Product Name, SKU Code, Barcode, or Brand..."
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  InputProps={{
                    startAdornment: <SearchIcon color="action" sx={{ mr: 1, fontSize: 20 }} />
                  }}
                />
                <TextField 
                  select 
                  size="small" 
                  label="Category" 
                  value={categoryFilter} 
                  onChange={(e) => setCategoryFilter(e.target.value)}
                  sx={{ minWidth: 180 }}
                >
                  <MenuItem value="All">All Categories</MenuItem>
                  {opticalCategories.map(cat => (
                    <MenuItem key={cat} value={cat}>{cat}</MenuItem>
                  ))}
                </TextField>
                {(searchQuery || categoryFilter !== 'All') && (
                  <Button variant="text" size="small" onClick={() => { setSearchQuery(''); setCategoryFilter('All'); }}>
                    Reset
                  </Button>
                )}
              </Stack>
            </Card>

            <Card sx={{ borderRadius: 4, border: '1px solid', borderColor: 'divider' }}>
              <CardContent sx={{ p: 0 }}>
                <TableContainer component={Paper} elevation={0} sx={{ backgroundColor: 'transparent' }}>
                  <Table size="small">
                    <TableHead sx={{ backgroundColor: 'rgba(0,0,0,0.02)' }}>
                      <TableRow>
                        <TableCell padding="checkbox">
                          <Checkbox
                            size="small"
                            indeterminate={selectedProductIds.size > 0 && selectedProductIds.size < filteredProducts.length}
                            checked={filteredProducts.length > 0 && selectedProductIds.size === filteredProducts.length}
                            onChange={(e) => toggleSelectAllVisible(e.target.checked)}
                          />
                        </TableCell>
                        <TableCell sx={{ fontWeight: 700 }}>Code / Barcode</TableCell>
                        <TableCell sx={{ fontWeight: 700 }}>Name & Brand</TableCell>
                        <TableCell sx={{ fontWeight: 700 }}>Category</TableCell>
                        <TableCell sx={{ fontWeight: 700 }}>Specs (Type/Size/Gender)</TableCell>
                        <TableCell sx={{ fontWeight: 700 }}>Prices</TableCell>
                        <TableCell sx={{ fontWeight: 700 }}>Stock Location</TableCell>
                        <TableCell sx={{ fontWeight: 700 }}>Status</TableCell>
                        <TableCell sx={{ fontWeight: 700 }} align="center">Actions</TableCell>
                      </TableRow>
                    </TableHead>
                    <TableBody>
                      {filteredProducts.length === 0 ? (
                        <TableRow>
                          <TableCell colSpan={9} align="center" sx={{ py: 8 }}>
                            <Typography variant="body2" color="text.secondary" fontWeight={500}>
                              {searchQuery ? "No matching inventory items found." : "No inventory products currently found in the database."}
                            </Typography>
                            <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 0.5 }}>
                              {searchQuery ? "Try refining your search keyword or resetting category filters." : "Click '+ Add New Product' to register frames, lenses, sunglasses, or contact lenses."}
                            </Typography>
                            {!searchQuery && (
                              <Button 
                                size="small" 
                                variant="contained" 
                                startIcon={<AddIcon />} 
                                onClick={handleOpen} 
                                sx={{ backgroundColor: '#2563EB', mt: 2 }}
                              >
                                + Add First Product
                              </Button>
                            )}
                          </TableCell>
                        </TableRow>
                      ) : (
                        pagedProducts.map((product) => {
                          const isLowStock = product.stock <= (product.minimumStock ?? 10);
                          return (
                            <TableRow key={product.id} hover selected={selectedProductIds.has(product.id)}>
                              <TableCell padding="checkbox">
                                <Checkbox
                                  size="small"
                                  checked={selectedProductIds.has(product.id)}
                                  onChange={() => toggleSelectProduct(product.id)}
                                />
                              </TableCell>
                              <TableCell>
                                <Typography variant="body2" fontWeight={600} color="primary.main">{product.code}</Typography>
                                <Typography variant="caption" color="text.secondary">{product.barcode}</Typography>
                              </TableCell>
                              <TableCell>
                                <Typography variant="body2" component="div" fontWeight={600}>
                                  {product.name}
                                  {product.variantGroup && <Chip size="small" label="Variant" variant="outlined" color="primary" sx={{ ml: 0.75, height: 18, fontSize: '0.65rem' }} />}
                                </Typography>
                                <Typography variant="caption" color="text.secondary" sx={{ display: 'block' }}>
                                  Brand: {product.brand || 'Generic'}
                                </Typography>
                                {product.supplier && (
                                  <Typography variant="caption" color="primary.main" fontWeight={500} sx={{ display: 'block' }}>
                                    Supplier: {product.supplier}
                                  </Typography>
                                )}
                              </TableCell>
                              <TableCell>{product.category}</TableCell>
                              <TableCell>
                                <Typography variant="body2">{product.frameType === 'N/A' ? product.lensType : product.frameType}</Typography>
                                <Typography variant="caption" color="text.secondary" display="block">{product.size} | {product.gender}</Typography>
                              </TableCell>
                              <TableCell>
                                {viewCost && <Typography variant="body2">Buy: {formatCurrency(parseFloat(product.purchasePrice) || 0)}</Typography>}
                                <Typography variant="body2" fontWeight={600}>Sell: {formatCurrency(parseFloat(product.sellingPrice) || 0)} {isTaxEnabled && <span style={{fontSize: '0.75rem', color: 'gray'}}>({product.gst || '18%'} {taxLabel})</span>}</Typography>
                              </TableCell>
                              <TableCell>
                                <Typography variant="body2" fontWeight={700} color={isLowStock ? 'error.main' : 'success.main'}>
                                  {product.stock} units
                                </Typography>
                                <Typography variant="caption" color="text.secondary">Rack {product.rack} / {product.warehouse}</Typography>
                              </TableCell>
                              <TableCell>
                                <Chip label={product.status} size="small" color="success" sx={{ borderRadius: 1 }} />
                              </TableCell>
                              <TableCell align="center">
                                <Stack direction="row" spacing={0.5} justifyContent="center">
                                  <IconButton color="primary" title="Edit Product" onClick={() => handleOpenEdit(product)}>
                                    <EditIcon fontSize="small" />
                                  </IconButton>
                                  <IconButton
                                    color="primary"
                                    title={isBackendId(product.id) ? 'Manage Variants / View Stock' : 'Save this product to the database first'}
                                    disabled={!isBackendId(product.id)}
                                    onClick={() => startTransition(() => setVariantMaster({ open: true, productId: product.id, importGroup: null }))}
                                  >
                                    <VariantsIcon fontSize="small" />
                                  </IconButton>
                                  <IconButton
                                    color={product.barcode ? 'primary' : 'warning'}
                                    onClick={() => handleOpenBarcode(product)}
                                    title={product.barcode ? 'Manage Barcode' : 'Generate Barcode'}
                                  >
                                    <BarcodeIcon fontSize="small" />
                                  </IconButton>
                                  <IconButton color="secondary" onClick={() => handleOpenAdjustment(product)}>
                                    <AdjustIcon fontSize="small" />
                                  </IconButton>
                                  <IconButton color="error" title="Delete Product" onClick={() => handleDeleteProduct(product)}>
                                    <DeleteIcon fontSize="small" />
                                  </IconButton>
                                </Stack>
                              </TableCell>
                            </TableRow>
                          );
                        })
                      )}
                    </TableBody>
                  </Table>
                </TableContainer>
                {filteredProducts.length > 50 && (
                  <TablePagination
                    component="div"
                    count={filteredProducts.length}
                    page={currentPage}
                    onPageChange={(e, p) => setPage(p)}
                    rowsPerPage={rowsPerPage}
                    rowsPerPageOptions={[50, 100, 250]}
                    onRowsPerPageChange={(e) => { setRowsPerPage(parseInt(e.target.value, 10)); setPage(0); }}
                  />
                )}
              </CardContent>
            </Card>
          </Stack>
        )}

      {currentTab === 1 && (
        <CategoryManagementView products={products} />
      )}

      {currentTab === 2 && (
        <BrandManagementView products={products} />
      )}

      {currentTab === 3 && (
        <LensManagementView onProductAdded={() => window.dispatchEvent(new Event('optical_stock_updated'))} />
      )}

      {currentTab === 4 && (
        <Card variant="outlined" sx={{ borderRadius: 3 }}>
          <CardContent>
            <Typography variant="h6" fontWeight={800} sx={{ mb: 1.5 }}>HSN Master &amp; Brand Patterns</Typography>
            <HSNMasterManager />
          </CardContent>
        </Card>
      )}

      {/* Add New Product / Lens Dialog — shared Product Master form */}
      <ProductMasterDialog
        open={open}
        onClose={handleClose}
        suppliers={dbSuppliers}
        defaultCategory={addProductCategory}
        editProduct={editProduct}
        onCreated={handleProductCreated}
      />

      {/* Add Multiple Items / Manage Variants — shared with Purchase Entry */}
      <ProductVariantMaster
        open={variantMaster.open}
        onClose={() => setVariantMaster({ open: false, productId: null, importGroup: null })}
        context="inventory"
        initialProductId={variantMaster.productId}
        initialImportGroup={variantMaster.importGroup}
      />

      <VariantImportDialog
        open={importOpen}
        onClose={() => setImportOpen(false)}
        context="inventory"
        onLoadIntoGrid={(group) => setVariantMaster({ open: true, productId: null, importGroup: group })}
        onImported={(r) => { if (r.imported_rows) window.dispatchEvent(new Event('optical_stock_updated')); }}
      />

      {/* Barcode Label Print Dialog */}
      <BarcodePrintDialog
        open={barcodePrintOpen}
        onClose={() => setBarcodePrintOpen(false)}
        products={barcodePrintTargets}
      />

      {/* Barcode Management Dialog — generate/regenerate/copy/print/clear for an existing product */}
      <BarcodeManageDialog
        open={manageBarcodeOpen}
        onClose={() => setManageBarcodeOpen(false)}
        product={manageBarcodeProduct}
        onProductUpdated={handleProductBarcodeUpdated}
      />

      {/* Styled MUI Confirm Dialog replacing native browser confirm */}
      <ConfirmActionDialog 
        open={confirmDialog.open}
        title={confirmDialog.title}
        message={confirmDialog.message}
        type={confirmDialog.type}
        confirmText={confirmDialog.confirmText}
        onClose={() => setConfirmDialog({ ...confirmDialog, open: false })}
        onConfirm={confirmDialog.onConfirm}
      />
    </Box>
  );
}
