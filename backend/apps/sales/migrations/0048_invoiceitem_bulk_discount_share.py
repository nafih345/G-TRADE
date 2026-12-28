from django.db import migrations, models


class Migration(migrations.Migration):
    """New Sale "Apply Discount to All Products": record which part of a line's discount_amount
    came from the bulk discount. Additive and nullable — existing lines stay NULL (all own
    discount), nothing is recomputed or re-posted."""

    dependencies = [
        ('sales', '0047_service_tax_applicable_bill_discounts'),
    ]

    operations = [
        migrations.AddField(
            model_name='invoiceitem',
            name='bulk_discount_share',
            field=models.DecimalField(blank=True, decimal_places=2, max_digits=12, null=True),
        ),
    ]
