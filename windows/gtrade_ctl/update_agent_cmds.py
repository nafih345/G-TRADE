"""gtrade-ctl update-agent register|unregister|run|status (see update_agent.py)."""

from __future__ import annotations

from .cli import EXIT, _layout, command, out


@command('update-agent', 'Unattended signed updates (SYSTEM scheduled task): register | unregister | run | status')
def cmd_update_agent(args, sub=None):
    if sub:
        sub.add_argument('action', choices=['register', 'unregister', 'run', 'status'])
        return None
    from . import update_agent as ua
    lay = _layout(args)
    if args.action == 'register':
        rep = ua.register(lay)
        return out(rep, 0 if rep['registered'] else EXIT['services'])
    if args.action == 'unregister':
        return out(ua.unregister())
    if args.action == 'status':
        return out(ua.status(lay))
    try:
        return out(ua.Agent(lay).run())
    except ua.AgentError as exc:
        ua.log_event(lay, 'error', code=exc.code, message=str(exc))
        return out({'phase': 'error', 'code': exc.code, 'message': str(exc)}, EXIT['update'])
