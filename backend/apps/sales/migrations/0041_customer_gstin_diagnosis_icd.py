from django.db import migrations, models


class Migration(migrations.Migration):
    """New Sale inline customer Save: GSTIN, diagnosis and ICD code on Customer.

    Nullable additions only — existing rows read NULL and older code keeps working."""

    dependencies = [
        ('sales', '0040_wholesale_invoice_delivery'),
    ]

    operations = [
        migrations.AddField(
            model_name='customer',
            name='gstin',
            field=models.CharField(blank=True, max_length=30, null=True),
        ),
        migrations.AddField(
            model_name='customer',
            name='diagnosis',
            field=models.TextField(blank=True, null=True),
        ),
        migrations.AddField(
            model_name='customer',
            name='icd_code',
            field=models.CharField(blank=True, max_length=30, null=True),
        ),
    ]
