import os
import sys
from pathlib import Path
from datetime import timedelta

# Build paths inside the project like this: BASE_DIR / 'subdir'.
# Under PyInstaller's onefile mode, __file__ resolves inside the ephemeral per-launch
# extraction temp dir (sys._MEIPASS), not the installed app folder — any config lookup or
# SQLite fallback anchored to that would silently reset on every restart. Anchor to the
# actual executable's directory instead, matching launcher.py's own frozen-aware BASE_DIR.
if getattr(sys, 'frozen', False):
    BASE_DIR = Path(sys.executable).resolve().parent
else:
    BASE_DIR = Path(__file__).resolve().parent.parent

# SECURITY WARNING: keep the secret key used in production secret!
SECRET_KEY = os.environ.get('SECRET_KEY', 'django-insecure-nova-erp-super-secret-key-for-development')

# True inside a Vercel / AWS Lambda serverless function: the code directory is read-only and
# every invocation is isolated, so logs must go to stdout and the database must be external
# (a bundled SQLite file would reset on every cold start). Vercel always sets $VERCEL.
IS_SERVERLESS = bool(os.environ.get('VERCEL') or os.environ.get('AWS_LAMBDA_FUNCTION_NAME'))

# True on Render (see render.yaml), which sets $RENDER on every service. Render gives a
# persistent process and a writable — but ephemeral — filesystem: unlike serverless it can
# hold DB connections open, but a bundled SQLite file still resets on each deploy/restart,
# so the database must be external here too.
IS_RENDER = bool(os.environ.get('RENDER'))

# Any managed cloud host. Used below for anything that differs from a local/desktop run
# regardless of which platform it is: safe DEBUG default, stdout logging, hashed static.
IS_CLOUD = IS_SERVERLESS or IS_RENDER

# A self-hosted production server (e.g. the Hostinger VPS: nginx terminates TLS and proxies
# /api/ to gunicorn on 127.0.0.1). Declared explicitly with DEPLOYMENT_ENVIRONMENT=production
# in the server's environment file rather than guessed from a hosting provider, so the same
# code is correct on any VPS. It is NOT IS_CLOUD: the disk is persistent, logs stay in files and
# backups stay on the filesystem exactly as before. It only turns on production safety
# (DEBUG off by default, TLS-aware cookies/redirects, no SQLite fallback, AUTO_MIGRATE off).
DEPLOYMENT_ENVIRONMENT = (os.environ.get('DEPLOYMENT_ENVIRONMENT') or '').strip().lower()
IS_SELF_HOSTED_PRODUCTION = DEPLOYMENT_ENVIRONMENT == 'production' and not IS_CLOUD

# Any production deployment, managed or self-hosted.
IS_PRODUCTION_HOST = IS_CLOUD or IS_SELF_HOSTED_PRODUCTION


def _env_bool(name, default):
    value = os.environ.get(name)
    if value is None or not value.strip():
        return default
    return value.strip().lower() in ('1', 'true', 'yes', 'on')


def _env_list(name):
    return [v.strip() for v in (os.environ.get(name) or '').split(',') if v.strip()]


# SECURITY WARNING: don't run with debug turned on in production!
# The default must be driven by IS_CLOUD, not IS_SERVERLESS — Render does not set $VERCEL,
# so keying off the latter alone silently served the production backend with DEBUG=True
# (full tracebacks and the entire URL map exposed on any 404).
DEBUG = os.environ.get('DEBUG', 'False' if IS_PRODUCTION_HOST else 'True') == 'True'

# The backend is reached through the Vercel rewrite and/or directly by hostname, and Render
# health checks hit it by internal address, so the host list stays permissive there; CSRF is
# what actually needs pinning down (below). A server with a fixed domain lists its hosts in
# ALLOWED_HOSTS (comma-separated), e.g. "greensolerp.com,www.greensolerp.com,localhost,127.0.0.1".
ALLOWED_HOSTS = _env_list('ALLOWED_HOSTS') or ['*']

# Comma-separated https origins of the frontend, e.g.
# "https://g-opticals.vercel.app,https://www.gopticals.com". Once DEBUG=False, Django
# rejects any POST whose Origin is not listed here — which is what breaks the admin login
# and any cookie-authenticated write on a fresh production deploy.
FRONTEND_ORIGINS = [
    o.strip().rstrip('/')
    for o in os.environ.get('FRONTEND_ORIGINS', '').split(',')
    if o.strip()
]
CSRF_TRUSTED_ORIGINS = list(FRONTEND_ORIGINS)

# Render publishes the service's own external hostname; trust it so the Django admin served
# straight off onrender.com works without extra configuration.
_render_host = os.environ.get('RENDER_EXTERNAL_HOSTNAME')
if _render_host:
    CSRF_TRUSTED_ORIGINS.append(f'https://{_render_host}')

# Vercel preview deployments get a new subdomain per build, so they cannot be enumerated. A
# self-hosted server has no Vercel frontend, and anyone can publish a page on vercel.app.
if not IS_SELF_HOSTED_PRODUCTION:
    CSRF_TRUSTED_ORIGINS.append('https://*.vercel.app')

if IS_PRODUCTION_HOST and not DEBUG:
    # Render, Vercel and the VPS's nginx all terminate TLS at a proxy and forward the original
    # scheme here; without this Django considers the request plain HTTP and redirect/cookie
    # logic misfires. (nginx must set X-Forwarded-Proto — it must never pass a client's own.)
    SECURE_PROXY_SSL_HEADER = ('HTTP_X_FORWARDED_PROTO', 'https')
    SESSION_COOKIE_SECURE = True
    CSRF_COOKIE_SECURE = True

if IS_SELF_HOSTED_PRODUCTION and not DEBUG:
    # The managed hosts redirect to https and send HSTS themselves; a self-hosted server does
    # it here. Both are overridable from the environment file without a code change.
    SECURE_SSL_REDIRECT = _env_bool('SECURE_SSL_REDIRECT', True)
    SECURE_HSTS_SECONDS = int(os.environ.get('SECURE_HSTS_SECONDS', '86400'))
    SECURE_HSTS_INCLUDE_SUBDOMAINS = _env_bool('SECURE_HSTS_INCLUDE_SUBDOMAINS', False)
    SECURE_HSTS_PRELOAD = _env_bool('SECURE_HSTS_PRELOAD', False)
    # The deploy's own liveness probe talks to gunicorn on 127.0.0.1 over plain HTTP.
    SECURE_REDIRECT_EXEMPT = [r'^api/health/live/$']

# Application definition
INSTALLED_APPS = [
    'django.contrib.admin',
    'django.contrib.auth',
    'django.contrib.contenttypes',
    'django.contrib.sessions',
    'django.contrib.messages',
    'django.contrib.staticfiles',
    
    # Third party packages
    'rest_framework',
    'rest_framework_simplejwt',
    'corsheaders',
    
    # Internal apps
    'apps.common',
    'apps.authentication',
    'apps.company',
    'apps.billing',
    'apps.masters',
    'apps.products',
    'apps.inventory',
    'apps.purchasing',
    'apps.sales',
    'apps.accounts',
    'apps.financial',
    'apps.security',
    # Delete Management: delete / void / reverse policies, permissions, audit, saved reports.
    'apps.deletions',
    # Vendor licence authority (plans, client licences, signed keys). Cloud console only:
    # config.settings_local removes it, so a customer's Windows installation can never sign.
    'apps.vendor_licensing',
    # Central software-update service (signed release manifests for Windows installations,
    # installation check-ins, Super Admin "Software Updates"). Cloud only: settings_local drops it.
    'apps.releases',
]

# Application version of this deployment (shown in Software Updates next to the Windows releases).
GTRADE_VERSION = os.environ.get('GTRADE_VERSION', '1.0.6')

MIDDLEWARE = [
    'corsheaders.middleware.CorsMiddleware',
    # Server-Timing on /api/ responses: DB time + query count + total (apps/common/server_timing.py).
    'apps.common.server_timing.ServerTimingMiddleware',
    'django.middleware.security.SecurityMiddleware',
    # Serves STATIC_ROOT directly from the app process. Required on Render/Vercel: with
    # DEBUG=False Django refuses to serve /static/ itself and there is no nginx in front,
    # so without this the Django admin loads with no CSS or JS.
    'whitenoise.middleware.WhiteNoiseMiddleware',
    'django.contrib.sessions.middleware.SessionMiddleware',
    'django.middleware.common.CommonMiddleware',
    'django.middleware.csrf.CsrfViewMiddleware',
    'django.contrib.auth.middleware.AuthenticationMiddleware',
    # Sets the request's tenant from the JWT; must run before anything that queries tenant data.
    'apps.common.tenant_context.TenantContextMiddleware',
    'apps.common.branch_context.BranchContextMiddleware',
    # Replays the stored response for a re-sent write (same Idempotency-Key) instead of saving
    # it twice (apps/common/idempotency.py).
    'apps.common.idempotency.IdempotencyMiddleware',
    # Pauses writes while a database restore runs (apps/security/middleware.py).
    'apps.security.middleware.RestoreMaintenanceMiddleware',
    'django.contrib.messages.middleware.MessageMiddleware',
    'django.middleware.clickjacking.XFrameOptionsMiddleware',
]

ROOT_URLCONF = 'config.urls'

TEMPLATES = [
    {
        'BACKEND': 'django.template.backends.django.DjangoTemplates',
        'DIRS': [],
        'APP_DIRS': True,
        'OPTIONS': {
            'context_processors': [
                'django.template.context_processors.debug',
                'django.template.context_processors.request',
                'django.contrib.auth.context_processors.auth',
                'django.contrib.messages.context_processors.messages',
            ],
        },
    },
]

WSGI_APPLICATION = 'config.wsgi.application'

import json

# Check for external config files in root or BASE_DIR
ROOT_DIR = BASE_DIR.parent
CONFIG_DIR = ROOT_DIR / 'config' if (ROOT_DIR / 'config').exists() else BASE_DIR / 'config'
LOGS_DIR = ROOT_DIR / 'logs' if (ROOT_DIR / 'logs').exists() else BASE_DIR / 'logs'

# Ensure logs directory exists. On a read-only serverless filesystem fall back to /tmp,
# the only writable location (LOGGING is switched to stdout below anyway).
if IS_CLOUD:
    LOGS_DIR = Path('/tmp/optical-erp-logs')
# A server deploying immutable release directories keeps logs outside the release (the release
# is read-only to the app user and is replaced on every deploy). Same for MEDIA_ROOT and
# BACKUP_DIR below.
if (os.environ.get('LOG_DIR') or '').strip():
    LOGS_DIR = Path(os.environ['LOG_DIR'].strip())
try:
    os.makedirs(LOGS_DIR, exist_ok=True)
except OSError:
    LOGS_DIR = Path('/tmp/optical-erp-logs')
    os.makedirs(LOGS_DIR, exist_ok=True)

# Load external database.json config if available
db_config_file = CONFIG_DIR / 'database.json'
db_json_data = {}
if db_config_file.exists():
    try:
        with open(db_config_file, 'r', encoding='utf-8') as f:
            db_json_data = json.load(f)
    except Exception as e:
        print(f"Warning loading database.json: {e}")

# Base Database Configuration
db_engine = db_json_data.get('ENGINE', 'django.db.backends.sqlite3')
if db_engine == 'django.db.backends.sqlite3':
    db_path = BASE_DIR / db_json_data.get('NAME', 'db.sqlite3')
    db_path.parent.mkdir(parents=True, exist_ok=True)
    DATABASES = {
        'default': {
            'ENGINE': db_engine,
            'NAME': db_path,
        }
    }
else:
    DATABASES = {
        'default': {
            'ENGINE': db_engine,
            'NAME': db_json_data.get('NAME', 'optical_erp_db'),
        }
    }

if db_json_data.get('ENGINE') == 'django.db.backends.postgresql':
    DATABASES['default'].update({
        'USER': db_json_data.get('USER', 'postgres'),
        'PASSWORD': db_json_data.get('PASSWORD', 'postgres'),
        'HOST': db_json_data.get('HOST', 'localhost'),
        'PORT': db_json_data.get('PORT', '5432'),
    })

# Fallback: Environment Variables for PostgreSQL
DB_NAME = os.environ.get('DB_NAME')
DB_USER = os.environ.get('DB_USER')
DB_PASSWORD = os.environ.get('DB_PASSWORD')
DB_HOST = os.environ.get('DB_HOST')
DB_PORT = os.environ.get('DB_PORT', '5432')
# Vercel Postgres / Neon inject POSTGRES_URL(+ _NON_POOLING); other hosts (Render) use
# DATABASE_URL. Prefer the non-pooling URL so `migrate` on boot runs on a direct connection.
#
# DATABASE_SOURCE records *which* variable answered - the name only, never the value - so
# /api/health/ can report where the connection came from without printing a password.
DATABASE_URL = None
DATABASE_SOURCE = None
for _db_env_var in ('DATABASE_URL', 'POSTGRES_URL_NON_POOLING', 'POSTGRES_URL'):
    _db_env_val = os.environ.get(_db_env_var)
    if _db_env_val and _db_env_val.strip():
        DATABASE_URL = _db_env_val.strip()
        DATABASE_SOURCE = _db_env_var
        break


def _database_hostname(url):
    """Hostname out of a connection URL, without tripping over the password.

    urlparse handles what a naive `url.split('@')[-1]` does not: a password containing '@'
    or ':', and - the case that actually bit - a URL carrying no credentials at all, where
    the split returns the whole string, so the "is this host public?" test below answered
    "no" and the connection was made in the clear.
    """
    from urllib.parse import urlparse
    try:
        return (urlparse(url).hostname or '').lower()
    except ValueError:
        return ''


if DATABASE_URL:
    # Render's *internal* URL (host like `dpg-xxxx-a`, no dots) stays inside their private
    # network and offers no verifiable certificate, so forcing sslmode=require on it fails to
    # connect. Any host with a dot in it is being reached across the public internet —
    # Render external, Neon, Supabase — and must be encrypted. Deciding from the URL rather
    # than from the platform flag means the same code is correct for every combination.
    _db_host = _database_hostname(DATABASE_URL)
    _db_needs_ssl = '.' in _db_host and _db_host not in ('localhost', '127.0.0.1')
    # `sslmode` already spelled out in the URL wins — never override an explicit choice.
    if 'sslmode=' in DATABASE_URL:
        _db_needs_ssl = False
    # Serverless isolates every invocation, so a pooled connection cannot be reused and only
    # leaks server-side slots. Render runs a long-lived process, so reusing connections
    # avoids a TCP+TLS handshake on each request.
    _db_conn_max_age = 0 if IS_SERVERLESS else 600
    # ...but a managed Postgres on a free plan (Neon, Supabase) suspends itself when idle and
    # drops its sockets. Holding a connection open for 600s then means handing a request a
    # connection the server has already closed — "server closed the connection unexpectedly"
    # on the first call after any quiet spell. CONN_HEALTH_CHECKS revalidates a pooled
    # connection before reuse and reconnects instead of raising. Pointless where nothing is
    # pooled, so it tracks the same condition as CONN_MAX_AGE.
    _db_conn_health_checks = not IS_SERVERLESS
    try:
        import importlib
        dj_database_url = importlib.import_module('dj_database_url')
        DATABASES['default'] = dj_database_url.config(
            default=DATABASE_URL,
            conn_max_age=_db_conn_max_age,
            conn_health_checks=_db_conn_health_checks,
            ssl_require=_db_needs_ssl,
        )
    except ImportError:
        # Hand-rolled equivalent for the case where dj-database-url did not install. It must
        # apply the SAME connection lifetime and TLS decision as the branch above, or a
        # dependency-resolution hiccup would quietly cost the deployed app its connection
        # reuse and, worse, its encryption — with no error to show for it.
        from urllib.parse import urlparse, unquote
        url = urlparse(DATABASE_URL)
        DATABASES['default'] = {
            'ENGINE': 'django.db.backends.postgresql',
            'NAME': (url.path or '/').lstrip('/'),
            # Managed providers hand out generated passwords containing URL-escaped
            # characters; leaving them escaped fails authentication.
            'USER': unquote(url.username or ''),
            'PASSWORD': unquote(url.password or ''),
            'HOST': url.hostname or '',
            'PORT': str(url.port or '5432'),
            'CONN_MAX_AGE': _db_conn_max_age,
            'CONN_HEALTH_CHECKS': _db_conn_health_checks,
            'OPTIONS': {'sslmode': 'require'} if _db_needs_ssl else {},
        }
elif DB_NAME and DB_USER:
    DATABASES['default'] = {
        'ENGINE': 'django.db.backends.postgresql',
        'NAME': DB_NAME,
        'USER': DB_USER,
        'PASSWORD': DB_PASSWORD,
        'HOST': DB_HOST,
        'PORT': DB_PORT,
    }
    DATABASE_SOURCE = 'DB_NAME/DB_USER'

# A managed host with no external database configured must never quietly fall through to the
# SQLite default set further up. That file lives on the container's ephemeral disk: every
# write appears to succeed, and every deploy or restart discards the lot — while
# `bootstrap_admin` obligingly recreates a working login, so the app looks perfectly healthy
# sitting on an empty database. That is indistinguishable from, and was mistaken for, the
# dead-database outage this deployment already suffered once.
#
# Refuse to start instead. A failed release leaves the previous one serving and names the
# missing variable in Render's build log, which is strictly better than losing another week
# of data in silence. Local and desktop runs are untouched — they are not IS_CLOUD.
#
# A self-hosted production server is held to the same rule: its data lives in PostgreSQL, and
# an environment file that failed to load must not bring the ERP up on an empty SQLite file.
if IS_PRODUCTION_HOST and str(DATABASES['default'].get('ENGINE', '')).endswith('sqlite3'):
    from django.core.exceptions import ImproperlyConfigured

    raise ImproperlyConfigured(
        "Refusing to start: no external database is configured, but this process is running "
        "as a production deployment (Render/Vercel, or DEPLOYMENT_ENVIRONMENT=production), "
        "where the SQLite fallback would silently serve an empty database. "
        "Set DATABASE_URL (or DB_NAME/DB_USER/DB_PASSWORD/DB_HOST) in the service environment."
    )

# The database name this deployment is meant to use (e.g. `neondb`). Optional. On 2026-10-30
# the service's DATABASE_URL was repointed from `neondb` to a fresh `Uae client` database on
# the same Neon host; every screen came up empty and nothing said why. When this is set and the
# connected database has another name, /api/health/ reports degraded with the reason, which the
# app's red status banner shows to every user. It never stops the service.
EXPECTED_DATABASE_NAME = (os.environ.get('EXPECTED_DATABASE_NAME') or '').strip() or None

if DATABASE_URL and str(DATABASES['default'].get('ENGINE', '')).startswith('django.db.backends.postgresql'):
    _db_options = DATABASES['default'].setdefault('OPTIONS', {})
    # Never wait forever for a connection. libpq's default is "no timeout", so while Neon was
    # waking up — or a packet path stalled — a worker thread sat in connect() until gunicorn's
    # request timeout killed the whole worker (every request on it failing with a 502 / "Cannot
    # reach the server"). A failed connect now raises in seconds and the request answers 5xx
    # cleanly; the next request reconnects. Neon's own cold start is well under this.
    _db_options.setdefault('connect_timeout', int(os.environ.get('DB_CONNECT_TIMEOUT', '10')))
    # A pooled (CONN_MAX_AGE) connection whose peer silently vanished — NAT idle expiry, a Neon
    # compute restart — otherwise hangs the next query until the OS gives up (~15 min on Linux).
    # TCP keepalives detect the dead socket in about a minute and the query fails fast instead.
    _db_options.setdefault('keepalives', 1)
    _db_options.setdefault('keepalives_idle', 30)
    _db_options.setdefault('keepalives_interval', 10)
    _db_options.setdefault('keepalives_count', 3)
    # Neon's `-pooler` host is PgBouncer in *transaction* mode. Django's QuerySet.iterator() uses
    # a server-side cursor (DECLARE … then FETCH), and under transaction pooling the FETCH can
    # land on a different server connection than the DECLARE: "cursor … does not exist", at
    # random. Django's documented setting for transaction poolers turns those cursors off
    # (iterator() then reads in client-side chunks). Exports, Excel imports and variant screens
    # use iterator().
    if '-pooler' in (_database_hostname(DATABASE_URL) or '') or os.environ.get('DB_TRANSACTION_POOLER', '').lower() in ('1', 'true', 'yes'):
        DATABASES['default']['DISABLE_SERVER_SIDE_CURSORS'] = True

# Pooled connections with health checks: use the backend that skips the per-request `SELECT 1`
# on a connection that was used moments ago (one round trip saved on every request — see
# apps/common/db_backends/postgresql/base.py).
if (DATABASES['default'].get('ENGINE') in ('django.db.backends.postgresql', 'django.db.backends.postgresql_psycopg2')
        and DATABASES['default'].get('CONN_HEALTH_CHECKS')):
    DATABASES['default']['ENGINE'] = 'apps.common.db_backends.postgresql'

# File Logging Configuration with Rotation
LOGGING = {
    'version': 1,
    'disable_existing_loggers': False,
    'formatters': {
        'verbose': {
            'format': '{levelname} {asctime} {module} {process:d} {thread:d} {message}',
            'style': '{',
        },
    },
    'handlers': {
        'backend_file': {
            'level': 'INFO',
            'class': 'logging.handlers.RotatingFileHandler',
            'filename': str(LOGS_DIR / 'backend.log'),
            'maxBytes': 1024 * 1024 * 5,  # 5 MB
            'backupCount': 5,
            'formatter': 'verbose',
        },
        'error_file': {
            'level': 'ERROR',
            'class': 'logging.handlers.RotatingFileHandler',
            'filename': str(LOGS_DIR / 'error.log'),
            'maxBytes': 1024 * 1024 * 5,  # 5 MB
            'backupCount': 5,
            'formatter': 'verbose',
        },
    },
    'loggers': {
        'django': {
            'handlers': ['backend_file', 'error_file'],
            'level': 'INFO',
            'propagate': True,
        },
    },
}

# Cloud: rotating file handlers are pointless on an ephemeral filesystem — log to stdout so
# the platform captures it (Render "Logs", Vercel "Runtime Logs", CloudWatch, etc.).
if IS_CLOUD:
    LOGGING['handlers'] = {
        'console': {'level': 'INFO', 'class': 'logging.StreamHandler', 'formatter': 'verbose'},
    }
    LOGGING['loggers']['django']['handlers'] = ['console']


# Password validation
AUTH_PASSWORD_VALIDATORS = [
    {
        'NAME': 'django.contrib.auth.password_validation.UserAttributeSimilarityValidator',
    },
    {
        'NAME': 'django.contrib.auth.password_validation.MinimumLengthValidator',
    },
    {
        'NAME': 'django.contrib.auth.password_validation.CommonPasswordValidator',
    },
    {
        'NAME': 'django.contrib.auth.password_validation.NumericPasswordValidator',
    },
]

# Internationalization
LANGUAGE_CODE = 'en-us'
TIME_ZONE = 'UTC'
USE_I18N = True
USE_TZ = True

# Static files (CSS, JavaScript, Images)
STATIC_URL = '/static/'
# Collected per release (it is built from the release's own code), so it stays inside it
# unless the server says otherwise.
STATIC_ROOT = Path(os.environ['STATIC_ROOT'].strip()) if (os.environ.get('STATIC_ROOT') or '').strip() else BASE_DIR / 'static'

# WhiteNoise (middleware above) serves STATIC_ROOT. The compressed+manifest backend
# fingerprints filenames so they can be cached forever; it requires `collectstatic` to have
# run, which build.sh does, so it is only enabled in the cloud — a local dev run that has
# never collected static would otherwise raise on every admin page.
if IS_CLOUD:
    STORAGES = {
        'default': {'BACKEND': 'django.core.files.storage.FileSystemStorage'},
        'staticfiles': {
            'BACKEND': 'whitenoise.storage.CompressedManifestStaticFilesStorage',
        },
    }

DEFAULT_AUTO_FIELD = 'django.db.models.BigAutoField'

# Seconds the per-request rows (branch settings, branch access, the signed-in user) are held
# in-process — see apps/common/hot_cache.py. Off under the test runner: test transactions roll
# back silently, so a cached row could outlive the test that created it.
RUNNING_TESTS = len(sys.argv) > 1 and sys.argv[1] == 'test'
HOT_CACHE_SECONDS = 0 if RUNNING_TESTS else int(os.environ.get('HOT_CACHE_SECONDS', '30'))

# Tenant an /api/ request without a valid token is scoped to (apps/common/tenant_context.py).
# Always None in real use: tokenless requests see no tenant data. The test runner uses the
# default tenant because most API tests predate tenancy and call AllowAny views anonymously;
# apps/common/tests_tenancy.py checks the real (None) behaviour.
TENANCY_ANONYMOUS_TENANT_ID = 1 if RUNNING_TESTS else None

# Custom User Model
AUTH_USER_MODEL = 'authentication.User'
AUTHENTICATION_BACKENDS = ['apps.authentication.backends.UsernameOrEmailBackend']

# REST Framework Configuration
REST_FRAMEWORK = {
    'DEFAULT_AUTHENTICATION_CLASSES': (
        'apps.common.authentication.LenientJWTAuthentication',
    ),
    'DEFAULT_PERMISSION_CLASSES': (
        'rest_framework.permissions.IsAuthenticated',
    ),
    'DEFAULT_PAGINATION_CLASS': 'apps.common.pagination.PageSizePagination',
    'PAGE_SIZE': 20,
    # Scoped throttles (per client address) on the sign-in and password re-confirmation views —
    # a coarse rate limit in front of the per-account lockout in apps/security/login_protection.py.
    'DEFAULT_THROTTLE_RATES': {
        'login': os.environ.get('LOGIN_RATE_LIMIT', '20/min'),
        'reauth': os.environ.get('REAUTH_RATE_LIMIT', '10/min'),
        # Public licence activation / check-in endpoints (apps/vendor_licensing/authority_views.py).
        'licence_authority': os.environ.get('LICENCE_AUTHORITY_RATE_LIMIT', '30/min'),
        # Public installation requests from customers (vendor_licensing InstallationRequestView).
        'installation_request': os.environ.get('INSTALLATION_REQUEST_RATE_LIMIT', '10/hour'),
        # Public update-check / report endpoints (apps/releases/public_views.py).
        'release_service': os.environ.get('RELEASE_SERVICE_RATE_LIMIT', '30/min'),
    },
}

# ---- Vendor licence authority (apps/vendor_licensing/signing.py) ---------------------------------
# The Ed25519 PRIVATE signing key comes only from the host's secret store, never from this
# repository. Unset = licences cannot be issued (the console says so); nothing is generated.
GTRADE_LICENSE_SIGNING_KEY_ID = os.environ.get('GTRADE_LICENSE_SIGNING_KEY_ID', '')
GTRADE_LICENSE_SIGNING_KEY = os.environ.get('GTRADE_LICENSE_SIGNING_KEY', '')
GTRADE_LICENSE_SIGNING_KEY_FILE = os.environ.get('GTRADE_LICENSE_SIGNING_KEY_FILE', '')
GTRADE_LICENSE_VERIFY_KEYS = os.environ.get('GTRADE_LICENSE_VERIFY_KEYS', '')

# ---- System Security & Backup (apps/security) ----------------------------------------------
# Where backup archives are kept: 'filesystem' (BACKUP_DIR on this machine's disk) or 'database'
# (chunked rows in the database itself). Cloud hosts default to 'database' because their disk is
# wiped on every deploy / restart; the desktop build keeps files next to the application.
BACKUP_STORAGE = os.environ.get('BACKUP_STORAGE', 'database' if IS_CLOUD else 'filesystem').strip().lower()
BACKUP_DIR = Path(os.environ.get('BACKUP_DIR') or (BASE_DIR / 'backups'))
BACKUP_TEMP_DIR = os.environ.get('BACKUP_TEMP_DIR') or None  # scratch space while writing / validating
# The capacity the Backup Health card measures usage against (MB).
BACKUP_STORAGE_CAPACITY_MB = int(os.environ.get(
    'BACKUP_STORAGE_CAPACITY_MB', '400' if BACKUP_STORAGE == 'database' else '5120'))
BACKUP_MAX_UPLOAD_MB = int(os.environ.get('BACKUP_MAX_UPLOAD_MB', '1024'))
BACKUP_MAX_UNCOMPRESSED_MB = int(os.environ.get('BACKUP_MAX_UNCOMPRESSED_MB', '8192'))
# The in-process scheduler thread (started from config/wsgi.py). Turn off where an external cron
# runs `manage.py run_scheduled_backups` instead. Never on under the test runner.
BACKUP_SCHEDULER_ENABLED = (not RUNNING_TESTS) and os.environ.get('BACKUP_SCHEDULER', 'True').lower() not in ('0', 'false', 'no')
# Tests run backup / restore jobs synchronously instead of on a background thread.
BACKUP_RUN_INLINE = RUNNING_TESTS

# Simple JWT Configuration
SIMPLE_JWT = {
    'ACCESS_TOKEN_LIFETIME': timedelta(days=1),
    'REFRESH_TOKEN_LIFETIME': timedelta(days=7),
    'ROTATE_REFRESH_TOKENS': True,
    'BLACKLIST_AFTER_ROTATION': False,
    'ALGORITHM': 'HS256',
    'SIGNING_KEY': SECRET_KEY,
    'AUTH_HEADER_TYPES': ('Bearer',),
    'USER_ID_FIELD': 'id',
    'USER_ID_CLAIM': 'user_id',
}

# Roles allowed to obtain a login token. Every staff role by default: accounts are created only
# by admin staff (Administration → Users) or the platform console, and what each role may open
# is governed by the tenant's module access (apps/common/module_access.py). Set e.g.
# LOGIN_ENABLED_ROLES=SUPER_ADMIN in the environment to lock sign-in down to owners again.
_ALL_LOGIN_ROLES = ('SUPER_ADMIN,ADMINISTRATOR,BRANCH_ADMIN,OPTOMETRIST,DOCTOR,MANAGER,ACCOUNTANT,'
                    'INVENTORY_MANAGER,SALES_EXECUTIVE,PURCHASE_EXECUTIVE,CASHIER')
LOGIN_ENABLED_ROLES = [
    r.strip().upper()
    for r in os.environ.get('LOGIN_ENABLED_ROLES', _ALL_LOGIN_ROLES).split(',')
    if r.strip()
]

# CORS Configuration
#
# A deployed backend should only answer browsers on the frontends we actually run, so the
# blanket allow-all is scoped to the cases that genuinely need it:
#
#   * local development (Vite on :5173/:3000) and the packaged desktop build, where the
#     Origin is localhost or a file:// page and cannot be enumerated in advance;
#   * a deployed instance whose FRONTEND_ORIGINS has not been set yet — falling back to
#     allow-all there is deliberate. Tightening CORS on a service that is missing that
#     variable would take the live frontend off the air on the next deploy, which is a
#     worse failure than a permissive header. /api/health/ reports the origin policy so
#     the loose state is visible rather than silent.
#
# Otherwise only FRONTEND_ORIGINS (plus this Render service's own hostname, for the admin)
# is allowed, and Vercel preview builds are matched by pattern since each build gets a new
# subdomain that cannot be listed ahead of time.
CORS_ALLOW_CREDENTIALS = True

# A self-hosted production server serves its frontend from the same origin, so it needs no CORS
# at all for itself: only what FRONTEND_ORIGINS lists is allowed, and nothing when it is not set.
if IS_SELF_HOSTED_PRODUCTION:
    CORS_ALLOW_ALL_ORIGINS = False
    CORS_ALLOWED_ORIGINS = list(FRONTEND_ORIGINS)
    CORS_ALLOWED_ORIGIN_REGEXES = []
elif IS_PRODUCTION_HOST and FRONTEND_ORIGINS:
    CORS_ALLOW_ALL_ORIGINS = False
    CORS_ALLOWED_ORIGINS = list(FRONTEND_ORIGINS)
    if _render_host:
        CORS_ALLOWED_ORIGINS.append(f'https://{_render_host}')
    CORS_ALLOWED_ORIGIN_REGEXES = [r'^https://[a-z0-9-]+\.vercel\.app$']
else:
    CORS_ALLOW_ALL_ORIGINS = True
    CORS_ALLOWED_ORIGINS = []
    CORS_ALLOWED_ORIGIN_REGEXES = []

# Echoed by /api/health/ so a deploy running with the permissive fallback can be spotted
# from outside instead of being assumed locked down.
CORS_POLICY = 'restricted' if not CORS_ALLOW_ALL_ORIGINS else 'allow-all'

# The frontend attaches Multi-Branch context headers to every API call (see
# frontend/src/utils/apiClient.js). CORS_ALLOW_ALL_ORIGINS only whitelists the Origin, not
# request headers — custom headers must be listed explicitly or the browser's preflight
# (OPTIONS) fails and silently blocks the real request.
try:
    from corsheaders.defaults import default_headers as _cors_default_headers
    CORS_ALLOW_HEADERS = (*_cors_default_headers, 'x-branch-id', 'x-user-name', 'x-user-role', 'idempotency-key')
except Exception:
    CORS_ALLOW_HEADERS = [
        'accept', 'accept-encoding', 'authorization', 'content-type', 'dnt', 'origin',
        'user-agent', 'x-csrftoken', 'x-requested-with',
        'x-branch-id', 'x-user-name', 'x-user-role', 'idempotency-key',
    ]

# Media files
# Lets the frontend tell a replayed (already saved) write from a fresh one.
CORS_EXPOSE_HEADERS = ['Idempotent-Replayed']

MEDIA_URL = '/media/'
# Uploads must survive deploys: a server running from release directories points this at a
# persistent folder outside them (MEDIA_ROOT in its environment file).
MEDIA_ROOT = Path(os.environ['MEDIA_ROOT'].strip()) if (os.environ.get('MEDIA_ROOT') or '').strip() else BASE_DIR / 'media'

