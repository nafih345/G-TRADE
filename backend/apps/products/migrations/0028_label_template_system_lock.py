"""Label templates get `is_system_default` + `is_locked` for the permanent "Optical Barcode"
system template (92 × 12 mm, A4 2 × 19). The template itself is created / adopted per
tenant by apps/products/label_system.ensure_system_template(), which runs on the first
template-list / label-settings read and from tenant defaults (DEFAULTS_VERSION bump), so
its layout is validated by the same code that serves it."""
from django.db import migrations, models


class Migration(migrations.Migration):

    dependencies = [
        ('products', '0027_import_merged_rows_file_hash'),
    ]

    operations = [
        migrations.AddField(
            model_name='labeltemplate',
            name='is_system_default',
            field=models.BooleanField(default=False),
        ),
        migrations.AddField(
            model_name='labeltemplate',
            name='is_locked',
            field=models.BooleanField(default=False),
        ),
        migrations.AlterModelOptions(
            name='labeltemplate',
            options={'ordering': ['-is_system_default', '-is_default', 'name']},
        ),
    ]
