from django.db import migrations, models


class Migration(migrations.Migration):
    """Client Management operations given to single users (Windows Local edition). Nullable, no
    backfill: nobody gains access by upgrading, and older code ignores the column."""

    dependencies = [
        ('authentication', '0005_user_feature_permissions'),
    ]

    operations = [
        migrations.AddField(
            model_name='user',
            name='client_management',
            field=models.JSONField(blank=True, default=None, null=True),
        ),
    ]
