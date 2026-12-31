"""Files uploaded in the bill designer (BillAsset): validation, storage limits and the API.

  GET    /api/billing/assets/                 the tenant's uploads (no bytes); ?kind=logo,image
  POST   /api/billing/assets/                 multipart {file, kind}; designer roles only
  GET    /api/billing/assets/<id>/content/    the bytes; any signed-in user of the same client
                                              (their bills print it); originals: designer roles only
  DELETE /api/billing/assets/<id>/            refused while any template (or a kept version) uses it

What a file is comes from its bytes, not from its name or the browser's type: a picture must open in
Pillow as PNG / JPEG / WebP / GIF, a PDF must start with %PDF-. SVG is refused because it can carry
scripts. The stored content type is ours, and downloads carry nosniff + a sandbox policy.
"""
import hashlib
import io
import os
import re
import warnings

from django.http import HttpResponse
from django.utils.http import content_disposition_header
from rest_framework import permissions, serializers, status, viewsets
from rest_framework.decorators import action
from rest_framework.parsers import FormParser, MultiPartParser
from rest_framework.response import Response

from .bill_fields import asset_ids
from .models import BillAsset, BillTemplate, BillTemplateVersion

MB = 1024 * 1024
MAX_BYTES = {'logo': 8 * MB, 'image': 8 * MB, 'background': 12 * MB, 'original': 15 * MB}
MAX_PIXELS = 40_000_000          # one picture; stops decompression bombs
MAX_TENANT_BYTES = 150 * MB      # all of one client's uploads (they are part of its backups)
IMAGE_TYPES = {'PNG': 'image/png', 'JPEG': 'image/jpeg', 'WEBP': 'image/webp', 'GIF': 'image/gif'}
EXTENSIONS = {'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'image/gif': '.gif',
              'application/pdf': '.pdf'}


def clean_name(raw, content_type):
    """The file name for display and download: no folders, control characters or odd symbols, and
    the extension of what the file really is."""
    base = os.path.basename(str(raw or '').replace('\\', '/'))
    stem = os.path.splitext(base)[0]
    stem = re.sub(r'[^\w \-.()]+', '_', stem, flags=re.UNICODE).strip(' ._')
    return (stem[:120] or 'file') + EXTENSIONS[content_type]


def inspect(data, kind):
    """(content type, width, height) of an upload, or a ValidationError in plain words."""
    if data[:5] == b'%PDF-':
        if kind != 'original':
            raise serializers.ValidationError('Use Import existing invoice for a PDF. Here, upload a PNG, JPG, WebP or GIF picture.')
        return 'application/pdf', 0, 0
    from PIL import Image
    try:
        with warnings.catch_warnings():
            warnings.simplefilter('error', Image.DecompressionBombWarning)
            with Image.open(io.BytesIO(data), formats=list(IMAGE_TYPES)) as im:
                fmt, (w, h) = im.format, im.size
                if w * h > MAX_PIXELS:
                    raise serializers.ValidationError(f'The picture is too large ({w} × {h} pixels). Use one under 40 megapixels.')
                im.verify()
    except serializers.ValidationError:
        raise
    except Exception:
        raise serializers.ValidationError('This file is not a readable PNG, JPG, WebP or GIF picture'
                                          + (' or a PDF.' if kind == 'original' else '.'))
    return IMAGE_TYPES[fmt], w, h


def missing_assets(config):
    """Ids a config refers to that this client does not have (another client's id is 'missing')."""
    want = asset_ids(config)
    if not want:
        return set()
    return want - {str(pk) for pk in BillAsset.objects.filter(pk__in=want).values_list('pk', flat=True)}


def templates_using(asset_id):
    """Names of the templates that use an asset. Deleted templates and kept versions count: both
    can be restored, and must then still find their pictures."""
    ref = str(asset_id)
    names = [t.name + (' (deleted)' if t.is_deleted else '')
             for t in BillTemplate.all_objects.only('name', 'config', 'is_deleted') if ref in asset_ids(t.config)]
    if names:
        return names
    return [f'{v.name} (version {v.version})'
            for v in BillTemplateVersion.objects.only('name', 'version', 'config') if ref in asset_ids(v.config)]


class BillAssetSerializer(serializers.ModelSerializer):
    ref = serializers.SerializerMethodField()

    class Meta:
        model = BillAsset
        fields = ('id', 'ref', 'kind', 'name', 'content_type', 'size', 'width', 'height', 'uploaded_by_name', 'created_at')

    def get_ref(self, obj):
        return f'asset:{obj.pk}'


class AssetPermission(permissions.BasePermission):
    message = 'Sign in as a Super Admin, Administrator or Manager to change bill templates.'

    def has_permission(self, request, view):
        from .views import can_design
        if not (request.user and request.user.is_authenticated):
            return False
        return view.action == 'content' or can_design(request.user)


class BillAssetViewSet(viewsets.GenericViewSet):
    permission_classes = [AssetPermission]
    parser_classes = [MultiPartParser, FormParser]
    serializer_class = BillAssetSerializer
    pagination_class = None

    def get_queryset(self):
        return BillAsset.objects.defer('data')

    def list(self, request):
        qs = self.get_queryset()
        kinds = [k for k in (request.query_params.get('kind') or '').split(',') if k in BillAsset.KINDS]
        if kinds:
            qs = qs.filter(kind__in=kinds)
        return Response(self.get_serializer(qs[:300], many=True).data)

    def create(self, request):
        kind = request.data.get('kind') or 'image'
        upload = request.FILES.get('file')
        if kind not in BillAsset.KINDS:
            return Response({'detail': 'Unknown kind of upload.'}, status=status.HTTP_400_BAD_REQUEST)
        if upload is None:
            return Response({'detail': 'Choose a file to upload.'}, status=status.HTTP_400_BAD_REQUEST)
        limit = MAX_BYTES[kind]
        if upload.size > limit:
            return Response({'detail': f'The file is larger than {limit // MB} MB.'}, status=status.HTTP_400_BAD_REQUEST)
        data = upload.read(limit + 1)
        if not data or len(data) > limit:
            return Response({'detail': 'The file is empty.' if not data else f'The file is larger than {limit // MB} MB.'},
                            status=status.HTTP_400_BAD_REQUEST)
        try:
            content_type, w, h = inspect(data, kind)
        except serializers.ValidationError as e:
            return Response({'detail': str(e.detail[0])}, status=status.HTTP_400_BAD_REQUEST)
        digest = hashlib.sha256(data).hexdigest()
        # The same file again: the stored copy is reused.
        row = self.get_queryset().filter(sha256=digest, kind=kind).first()
        created = row is None
        if created:
            used = sum(BillAsset.objects.values_list('size', flat=True))
            if used + len(data) > MAX_TENANT_BYTES:
                return Response({'detail': f'The upload space for bill designs ({MAX_TENANT_BYTES // MB} MB) is full. '
                                           'Delete uploads you no longer use, then try again.'},
                                status=status.HTTP_400_BAD_REQUEST)
            row = BillAsset.objects.create(
                kind=kind, name=clean_name(upload.name, content_type), content_type=content_type, size=len(data),
                width=w, height=h, sha256=digest, data=data, uploaded_by_name=(request.user.username or '')[:150])
        return Response(self.get_serializer(row).data, status=status.HTTP_201_CREATED if created else status.HTTP_200_OK)

    @action(detail=True, methods=['get'])
    def content(self, request, pk=None):
        from .views import can_design
        row = BillAsset.objects.filter(pk=pk).first()
        if row is None or (row.kind == 'original' and not can_design(request.user)):
            return Response({'detail': 'Not found.'}, status=status.HTTP_404_NOT_FOUND)
        response = HttpResponse(bytes(row.data), content_type=row.content_type)
        response['Content-Disposition'] = content_disposition_header(row.kind == 'original', row.name)
        response['X-Content-Type-Options'] = 'nosniff'
        response['Content-Security-Policy'] = "sandbox; default-src 'none'"
        response['Cache-Control'] = 'private, max-age=3600'
        return response

    def destroy(self, request, pk=None):
        row = self.get_queryset().filter(pk=pk).first()
        if row is None:
            return Response({'detail': 'Not found.'}, status=status.HTTP_404_NOT_FOUND)
        names = templates_using(row.pk)
        if names:
            return Response({'detail': f'“{row.name}” is used by the template {names[0]}'
                                       + (f' and {len(names) - 1} more' if len(names) > 1 else '')
                                       + '. Remove it from the design first.'}, status=status.HTTP_400_BAD_REQUEST)
        # Nothing refers to it: really remove the bytes (a soft delete would keep filling backups).
        row.hard_delete()
        return Response(status=status.HTTP_204_NO_CONTENT)
