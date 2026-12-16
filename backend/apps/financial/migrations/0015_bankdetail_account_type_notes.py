"""Bank Master: Account Type and Notes on BankDetail.

Additive only. Existing banks keep every value they had; the two new columns start blank (with a
database default, so an older build that never writes them can still insert rows). Nothing is
inferred for legacy banks: one missing its account holder / account number is flagged for review
by financial/banks.py (`needs_review`), never filled in with a guess.
"""
from django.db import migrations, models


class Migration(migrations.Migration):

    dependencies = [
        ('financial', '0014_backfill_bill_settlements'),
    ]

    operations = [
        migrations.AddField(
            model_name='bankdetail',
            name='account_type',
            field=models.CharField(blank=True, db_default='', default='', max_length=20),
        ),
        migrations.AddField(
            model_name='bankdetail',
            name='notes',
            field=models.TextField(blank=True, db_default='', default=''),
        ),
    ]
