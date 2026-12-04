// Route membership is shared by the session projection and the request dispatcher.
// Retain disabled routes in the matcher so old handlers cannot re-admit them.
const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const accountOperations = ['accounts.create', 'accounts.reset', 'accounts.enable', 'accounts.disable', 'accounts.guest-access'];
export function accountSections(accounts) {
  const handle = (req, res) => accounts.handle(req, res, req.url.split('?')[0]);
  return [
    {id: 'accounts', routes: [
      {method:'GET', pattern:/^\/api\/admin\/accounts$/, handle},
      {method:'GET', pattern:/^\/api\/admin\/guest-access$/, operation:'accounts.guest-access', handle},
      {method:'PATCH', pattern:/^\/api\/admin\/guest-access$/, operation:'accounts.guest-access', handle},
      {method:'GET', pattern:new RegExp('^/api/admin/account-operations/' + uuid + '$','i'), handle},
      {method:'POST', pattern:/^\/api\/admin\/accounts$/, operation:'accounts.create', handle},
      {method:'DELETE', pattern:new RegExp('^/api/admin/accounts/' + uuid + '$','i'), operation:'accounts.delete', handle},
      {method:'POST', pattern:new RegExp('^/api/admin/accounts/' + uuid + '/welcome-email$','i'), operation:'accounts.welcome-email', handle},
      {method:'POST', pattern:new RegExp('^/api/admin/accounts/' + uuid + '/reset-password$','i'), operation:'accounts.reset', handle},
      {method:'PATCH', pattern:new RegExp('^/api/admin/accounts/' + uuid + '/status$','i'), anyOperation:['accounts.enable','accounts.disable'], handle},
    ]},
    {id:'account-activity', routes:[{method:'GET',pattern:/^\/api\/admin\/account-activity$/,handle}]},
  ];
}

export function adminConfig(env) {
  const list = (value, defaults) => value === undefined ? defaults : value.split(',').map(s => s.trim()).filter(Boolean);
  return {
    sections: list(env.VIBES_ADMIN_SECTIONS, ['accounts','account-activity']),
    operations: list(env.VIBES_ADMIN_OPERATIONS, accountOperations),
  };
}

export function createAdminRegistry(descriptors, config) {
  const sections = new Set();
  const operations = new Set();
  const entries = [];
  for (const section of descriptors) {
    const enabled = config.sections.includes(section.id);
    if (enabled) sections.add(section.id);
    for (const route of section.routes) {
      const allowed = route.anyOperation ?? (route.operation ? [route.operation] : []);
      const available = allowed.filter(op => enabled && config.operations.includes(op));
      for (const op of available) operations.add(op);
      entries.push({...route, section: section.id, enabled: enabled && (!allowed.length || available.length > 0)});
    }
  }
  return {
    capabilities: () => ({adminSections: [...sections], adminOperations: [...operations]}),
    operationEnabled: op => operations.has(op),
    lookup: (method, path) => entries.find(route => route.method === method && route.pattern.test(path)),
  };
}
