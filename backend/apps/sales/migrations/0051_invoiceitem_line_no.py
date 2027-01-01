"""Sales bill lines remember their position. Existing lines are numbered once, in the order they were
saved; lines saved in the same instant (usual on Windows) keep the order they are stored in, which is
the order bills have been showing. Only the new column is written."""
from django.db import migrations, models


def number_existing_lines(apps, schema_editor):
    table = schema_editor.quote_name(apps.get_model('sales', 'InvoiceItem')._meta.db_table)
    stored = {'postgresql': 'ctid', 'sqlite': 'rowid'}[schema_editor.connection.vendor]
    with schema_editor.connection.cursor() as cursor:
        cursor.execute(
            f'UPDATE {table} AS line SET line_no = numbered.position FROM ('
            f'SELECT id, ROW_NUMBER() OVER (PARTITION BY invoice_id ORDER BY created_at, {stored}) AS position '
            f'FROM {table}) AS numbered WHERE numbered.id = line.id AND line.line_no = 0')


class Migration(migrations.Migration):

    dependencies = [
        ('sales', '0050_invoice_order_reversal'),
    ]

    operations = [
        migrations.AddField(
            model_name='invoiceitem',
            name='line_no',
            field=models.PositiveIntegerField(db_default=0, default=0),
        ),
        migrations.RunPython(number_existing_lines, migrations.RunPython.noop),
        migrations.AlterModelOptions(
            name='invoiceitem',
            options={'ordering': ['line_no', 'created_at', 'id']},
        ),
    ]
