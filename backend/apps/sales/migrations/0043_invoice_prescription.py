from django.db import migrations, models


class Migration(migrations.Migration):

    dependencies = [
        ('sales', '0042_healthcare_professional'),
    ]

    operations = [
        migrations.AddField(
            model_name='invoice',
            name='prescription',
            field=models.JSONField(blank=True, default=dict),
        ),
    ]
