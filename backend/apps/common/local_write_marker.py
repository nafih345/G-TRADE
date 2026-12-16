"""Windows local edition: remember when business data was last changed through the API.

The automatic daily backup (gtrade_ctl/daily_backup.py) refreshes the day's file when data changed
after it was taken. PostgreSQL's change counters reach its statistics view up to ~10 s late, so a sale
saved just before the user closes the app could look "already backed up"; this marker closes that gap.
It only records a timestamp (in memory, and run\\last-write.json at most every 5 s) after a
successful write request; it never blocks or alters a response.
"""

WRITE_METHODS = frozenset({'POST', 'PUT', 'PATCH', 'DELETE'})
# Requests that change no business data (sessions, sign-in, the backup controls themselves).
IGNORED_PREFIXES = (
    '/api/security/session/', '/api/auth/login', '/api/auth/logout', '/api/auth/token/',
    '/api/auth/switch-company', '/api/local/daily-backup/', '/api/local/backups/', '/api/health',
)


class LocalWriteMarkerMiddleware:
    def __init__(self, get_response):
        self.get_response = get_response
        self._layout = None

    def __call__(self, request):
        response = self.get_response(request)
        try:
            if (request.method in WRITE_METHODS and request.path.startswith('/api/')
                    and 200 <= response.status_code < 300 and not request.path.startswith(IGNORED_PREFIXES)):
                self._note()
        except Exception:  # never let bookkeeping break a request
            pass
        return response

    def _note(self):
        from gtrade_ctl import daily_backup
        if self._layout is None:
            from gtrade_ctl.paths import layout
            self._layout = layout()
        daily_backup.note_write(self._layout)
