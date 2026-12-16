from django.urls import path

from . import views

urlpatterns = [
    path('preview/', views.PreviewView.as_view()),
    path('execute/', views.ExecuteView.as_view()),
    path('bulk-preview/', views.BulkPreviewView.as_view()),
    path('bulk-execute/', views.BulkExecuteView.as_view()),
    path('catalog/', views.CatalogView.as_view()),
    path('permissions/me/', views.MyPermissionsView.as_view()),
    path('permissions/', views.PermissionsAdminView.as_view()),
    path('permissions/<uuid:user_id>/', views.PermissionsUserView.as_view()),
    path('requests/', views.RequestsView.as_view()),
    path('requests/pending-count/', views.RequestsPendingCountView.as_view()),
    path('requests/<uuid:pk>/<str:verb>/', views.RequestActionView.as_view()),
    path('audit/', views.AuditView.as_view()),
]

saved_report_urlpatterns = [
    path('', views.SavedReportsView.as_view()),
    path('<uuid:pk>/', views.SavedReportDetailView.as_view()),
]
