from django.apps import AppConfig


class ReleasesConfig(AppConfig):
    """Central software-update service: signed release manifests for Windows installations,
    installation check-ins and update results, and the Super Admin "Software Updates" dashboard.
    Cloud only (config.settings); config.settings_local leaves it out."""
    name = 'apps.releases'
    label = 'releases'
    verbose_name = 'Software releases'
    default_auto_field = 'django.db.models.BigAutoField'
