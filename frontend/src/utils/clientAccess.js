// Who may do what in Client Management, for the menu, route guard and buttons. The server decides
// (user.client_management from /api/auth/profile/, apps/common/client_access.py) and refuses every
// request that goes beyond it; this only avoids showing what would be refused.
export const NO_ACCESS = Object.freeze({
  operations: [], owner: false, mainPc: false, manageSubscription: false, openWorkspace: false, licenceConsole: false,
});
const ALL = ['view', 'clients', 'users', 'data'];

export const MAIN_PC_NOTICE = 'Subscriptions are managed only on the Main Owner PC (the computer where the G OPTICALS '
  + 'server is installed). This PC shares the active subscription but cannot change it.';

export function clientAccess(user) {
  if (!user) return NO_ACCESS;
  const cm = user.client_management;
  if (!cm || !Array.isArray(cm.operations)) {
    // A profile cached before this field existed: the platform owner keeps the console until the
    // profile refreshes a moment later; nobody else gets anything.
    return user.is_platform_admin
      ? { operations: ALL, owner: true, mainPc: true, manageSubscription: true, openWorkspace: true, licenceConsole: true } : NO_ACCESS;
  }
  return {
    operations: cm.operations, owner: Boolean(cm.owner), mainPc: Boolean(cm.main_pc),
    manageSubscription: Boolean(cm.manage_subscription), openWorkspace: Boolean(cm.open_workspace),
    licenceConsole: Boolean(cm.licence_console), // issuing licences to customers: the Local Super Admin only
  };
}

export const canOpenClientManagement = (user) => clientAccess(user).operations.length > 0;
export const canClientOp = (user, op) => clientAccess(user).operations.includes(op);

// Add / remove one operation in the user form: 'view' comes with every other one and goes last.
export function toggleOperation(current, op, on) {
  const next = new Set(current || []);
  if (on) { next.add(op); next.add('view'); } else if (op === 'view') next.clear(); else next.delete(op);
  return ALL.filter((k) => next.has(k));
}

/** Another person signed in on this window since the last sign-in? (id differs, or it was never known) */
export const isDifferentUser = (previousId, profile) => Boolean(previousId) && String(previousId) !== String(profile?.id || '');
