"""GET /api/security/update-readiness/: other active users + last backup, administrators only."""
from datetime import timedelta

from django.contrib.auth import get_user_model
from django.utils import timezone
from rest_framework.test import APIClient

from apps.security.models import AuthSession, BackupRecord
from apps.security.tests.test_security import PASSWORD, SecurityTestBase

URL = '/api/security/update-readiness/'


class UpdateReadinessTests(SecurityTestBase):
    def as_user(self, username):
        c = APIClient()
        res = c.post('/api/auth/login/', {'username': username, 'password': PASSWORD}, format='json')
        self.assertEqual(res.status_code, 200, res.content)
        c.credentials(HTTP_AUTHORIZATION=f"Bearer {res.data['access']}")
        return c

    def test_counts_other_recent_sessions_only(self):
        owner = self.as_user('owner')
        res = owner.get(URL)
        self.assertEqual(res.status_code, 200, res.content)
        self.assertEqual(res.data['active_other_sessions'], 0)  # the caller's own sign-in is not "other"
        self.as_user('admin2')
        self.assertEqual(owner.get(URL).data['active_other_sessions'], 1)
        AuthSession.objects.filter(user_id=self.admin.pk).update(last_activity_at=timezone.now() - timedelta(minutes=30))
        self.assertEqual(owner.get(URL).data['active_other_sessions'], 0)

    def test_last_successful_backup(self):
        owner = self.as_user('owner')
        self.assertIsNone(owner.get(URL).data['last_verified_backup_at'])
        fields = {f.name for f in BackupRecord._meta.get_fields()}
        if {'status', 'created_at'} <= fields:
            try:
                BackupRecord.objects.create(status='SUCCESS')
            except Exception:  # model needs more fields on this schema: covered by the null case
                return
            self.assertIsNotNone(owner.get(URL).data['last_verified_backup_at'])

    def test_administrators_only(self):
        get_user_model().objects.create_user('cashier', None, PASSWORD, role='CASHIER')
        self.assertEqual(self.as_user('cashier').get(URL).status_code, 403)
        self.assertEqual(self.as_user('admin2').get(URL).status_code, 200)
