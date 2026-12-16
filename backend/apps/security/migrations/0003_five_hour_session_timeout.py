"""Session inactivity timeout: 5 hours (300 minutes) becomes the default, and longer choices exist.

Additive only: the choice constraint is widened (every old value stays valid) and the stored policy
is raised to 300 minutes when it is shorter, because the owner set 5 hours as the product policy for
the Local and the Cloud edition. A policy an administrator already set LONGER than 5 hours is kept.
Reversing restores the old constraint; a stored value outside the old choices goes back to 30.
"""
from django.db import migrations, models

OLD = (5, 15, 30, 60, 120)
NEW = (5, 15, 30, 60, 120, 180, 240, 300, 480)


def raise_to_five_hours(apps, schema_editor):
    SecuritySettings = apps.get_model('security', 'SecuritySettings')
    SecuritySettings.objects.filter(inactivity_timeout_minutes__lt=300).update(inactivity_timeout_minutes=300)


def back_to_old_choices(apps, schema_editor):
    SecuritySettings = apps.get_model('security', 'SecuritySettings')
    SecuritySettings.objects.exclude(inactivity_timeout_minutes__in=OLD).update(inactivity_timeout_minutes=30)


class Migration(migrations.Migration):

    dependencies = [
        ('security', '0002_tenant_backups'),
    ]

    operations = [
        migrations.RemoveConstraint(model_name='securitysettings', name='security_timeout_choice'),
        migrations.AlterField(
            model_name='securitysettings',
            name='inactivity_timeout_minutes',
            field=models.PositiveSmallIntegerField(default=300),
        ),
        migrations.RunPython(raise_to_five_hours, back_to_old_choices),
        migrations.AddConstraint(
            model_name='securitysettings',
            constraint=models.CheckConstraint(condition=models.Q(inactivity_timeout_minutes__in=NEW),
                                              name='security_timeout_choice'),
        ),
    ]
