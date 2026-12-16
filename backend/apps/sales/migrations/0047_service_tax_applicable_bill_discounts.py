"""Service Master tax switch + recorded discounts on retail bills.

Additive only. Every existing service gets Tax Applicable = OFF (the field's default), so no
service is taxed until an administrator switches it on; the rate each one had is left in
tax_percentage (shown as the configured rate, applied only while ON) — nothing is overwritten.
Existing bills and their lines are untouched: the new discount columns stay NULL on them, which
the code reads as "saved before discounts were recorded".
"""
from django.db import migrations, models


class Migration(migrations.Migration):

    dependencies = [
        ('sales', '0046_eye_test_master'),
    ]

    operations = [
        migrations.AddField(
            model_name='service',
            name='category',
            field=models.CharField(blank=True, default='', max_length=60),
        ),
        migrations.AddField(
            model_name='service',
            name='tax_applicable',
            field=models.BooleanField(default=False),
        ),
        migrations.AddField(
            model_name='service',
            name='tax_type',
            field=models.CharField(default='EXCLUSIVE', max_length=10),
        ),
        migrations.AddField(
            model_name='invoice',
            name='bill_discount',
            field=models.DecimalField(blank=True, decimal_places=2, max_digits=12, null=True),
        ),
        migrations.AddField(
            model_name='invoiceitem',
            name='tax_inclusive',
            field=models.BooleanField(default=False),
        ),
        migrations.AddField(
            model_name='invoiceitem',
            name='discount_amount',
            field=models.DecimalField(blank=True, decimal_places=2, max_digits=12, null=True),
        ),
        migrations.AddField(
            model_name='invoiceitem',
            name='bill_discount_share',
            field=models.DecimalField(blank=True, decimal_places=2, max_digits=12, null=True),
        ),
    ]
