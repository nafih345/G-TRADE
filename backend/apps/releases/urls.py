from django.urls import path

from . import views
from .models import Release

urlpatterns = [
    path('dashboard/', views.DashboardView.as_view()),
    path('releases/', views.ReleaseListView.as_view()),
    path('releases/<uuid:pk>/pause/', views.ReleaseStateView.as_view(target=Release.STATUS_PAUSED)),
    path('releases/<uuid:pk>/resume/', views.ReleaseStateView.as_view(target=Release.STATUS_PUBLISHED)),
    path('releases/<uuid:pk>/withdraw/', views.ReleaseStateView.as_view(target=Release.STATUS_WITHDRAWN)),
    path('installations/', views.InstallationListView.as_view()),
    path('installations/<uuid:pk>/events/', views.InstallationEventsView.as_view()),
]
