"""Server-Timing header on API responses: how long the request spent in the database, how many
queries it ran, and the total time in Django.

Hosted, the database is a network hop away from the web service, so "why is this screen slow"
is usually "how many queries × the round trip" or "how much CPU the serializer burned". This
makes both visible per request in the browser's DevTools (Network → Timing) and to curl, with
no logging and no stored data. Cost: two perf_counter() calls per query.

Example: Server-Timing: db;dur=412.3;desc="9 queries", app;dur=655.0

Off with SERVER_TIMING=0 in the environment.
"""
import os
from time import perf_counter

from django.db import connection

ENABLED = os.environ.get('SERVER_TIMING', '1').lower() not in ('0', 'false', 'no', 'off')


class ServerTimingMiddleware:
    def __init__(self, get_response):
        self.get_response = get_response

    def __call__(self, request):
        if not ENABLED or not request.path.startswith('/api/'):
            return self.get_response(request)

        stats = {'queries': 0, 'db': 0.0}

        def timed(execute, sql, params, many, context):
            start = perf_counter()
            try:
                return execute(sql, params, many, context)
            finally:
                stats['queries'] += 1
                stats['db'] += perf_counter() - start

        started = perf_counter()
        with connection.execute_wrapper(timed):
            response = self.get_response(request)
        total_ms = (perf_counter() - started) * 1000
        response['Server-Timing'] = (
            f'db;dur={stats["db"] * 1000:.1f};desc="{stats["queries"]} queries", app;dur={total_ms:.1f}'
        )
        return response
