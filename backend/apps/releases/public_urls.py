from django.urls import path

from . import views

urlpatterns = [
    path('v1/latest', views.LatestView.as_view()),
    path('v1/report', views.ReportView.as_view()),
    path('v1/health', views.HealthView.as_view()),
]
