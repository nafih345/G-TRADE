# Mini Chart of Accounts: group (heading) accounts. Additive, default False — no existing row,
# journal or ledger line changes.
from django.db import migrations, models


class Migration(migrations.Migration):

    dependencies = [
        ('financial', '0016_opening_entries'),
    ]

    operations = [
        migrations.AddField(
            model_name='chartofaccount',
            name='is_group',
            field=models.BooleanField(default=False),
        ),
    ]
