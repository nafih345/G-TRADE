from django.urls import path, include
from rest_framework.routers import DefaultRouter, SimpleRouter
from .views import (
    ProductCategoryViewSet, BrandViewSet, UnitViewSet,
    TaxViewSet, StorageRackViewSet, HSNMasterViewSet, BrandHSNMappingViewSet
)

router = DefaultRouter()
router.register('categories', ProductCategoryViewSet)
router.register('brands', BrandViewSet)
router.register('units', UnitViewSet)
router.register('taxes', TaxViewSet)
router.register('racks', StorageRackViewSet)
router.register('hsn', HSNMasterViewSet, basename='hsn')
router.register('brand-hsn-mappings', BrandHSNMappingViewSet, basename='brand-hsn-mapping')

urlpatterns = [
    path('', include(router.urls)),
]

# Short aliases mounted at /api/ by config/urls.py: /api/hsn-master/… and /api/brand-hsn-mappings/…
# (same viewsets as /api/masters/hsn/ and /api/masters/brand-hsn-mappings/).
alias_router = SimpleRouter()
alias_router.register('hsn-master', HSNMasterViewSet, basename='hsn-master')
alias_router.register('brand-hsn-mappings', BrandHSNMappingViewSet, basename='brand-hsn-mapping-alias')
alias_urlpatterns = alias_router.urls
