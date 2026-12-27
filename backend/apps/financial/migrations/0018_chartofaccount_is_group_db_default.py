# Gives is_group a default in the database itself. 0017 left the column NOT NULL without one, so a
# release from before 0017 (a code rollback keeps the schema) could not insert any account.
# Changes the column default only; no row is touched.
from django.db import migrations, models


class Migration(migrations.Migration):

    dependencies = [
        ('financial', '0017_chartofaccount_is_group'),
    ]

    operations = [
        migrations.AlterField(
            model_name='chartofaccount',
            name='is_group',
            field=models.BooleanField(db_default=False, default=False),
        ),
    ]
